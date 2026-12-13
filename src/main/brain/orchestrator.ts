import { readFile, stat } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import matter from 'gray-matter'
import {
  BRAIN_ID,
  type AgentState,
  type ChatMessage,
  type ConversationState,
  type PermissionRule,
  type ResumeMode,
  type ThoughtEvent,
  type UsageSnapshot
} from '@shared/types'
import type { AppConfig } from '../config'
import type { McpCatalog } from '../mcp'
import { brainReposText, type Repo } from '../repos'
import { isInside } from './permissions'
import { fillPlaceholders, rosterText, type AgentRecord } from './registry'
import { decide, type PermissionGate } from './permissions'
import { matchRule, resolvePermission, suggestRule } from './rules'
import type { BrainProvider, RunResult, RunSink, StartLoopArgs } from './providers/types'
import { chooseResumeMode, estimateTokens, summaryPreamble } from './resume'
import type { ConversationStore } from './sessions'
import { render, templateFor } from './bubbles'
import { firstSentence, permissionSummary, thoughtForTool, truncate } from './thoughts'
import type { UsageStore } from './usage'
import { isLongCommand, type JobManager } from '../jobs/manager'

export interface BrainEvents {
  thought(event: ThoughtEvent): void
  delta(text: string): void
  message(message: ChatMessage): void
  busy(busy: boolean): void
  usage(usage: UsageSnapshot): void
}

export interface BrainConfig {
  workspaceDir: string
  brainPromptFile: string
  memoryFile: string
  /** Folders agents may read without asking (agents folder). */
  readableDirs: string[]
  getAgents(): AgentRecord[]
  getMcp(): McpCatalog
  getConfig(): AppConfig
  getProvider(): BrainProvider
  usage: UsageStore
  /** Automations to run (and wait for) before an agent gets a job. */
  beforeDelegation?(agentId: string): Promise<void>
  /** Saves a rule from "Permitir siempre" in config.json. */
  addAllowRule?(rule: PermissionRule): Promise<void>
  /** What each chat message spent (the hand-timed task adds it up). */
  onRunUsage?(usage: { tokens: RunResult['tokens']; premium?: number; costUsd: number }): Promise<void>
  /** Background jobs (run_background); without it long commands run in the turn. */
  jobs?: Pick<JobManager, 'start' | 'statusText'>
  /** Loops started from the chat (start_loop); the user confirms each one. */
  loops?: { start(args: StartLoopArgs, conversationId: string, signal?: AbortSignal): Promise<string> }
}

export interface RunOptions {
  /** Shown under the user's message (e.g. it was sent by a finished job). */
  note?: string
  /** What the chat shows instead of the prompt (the prompt may carry instructions the user need not see). */
  display?: string
  /** Only hands over a job result: the provider may use a model that costs nothing. */
  cheap?: boolean
}

const IDLE_DELAY_MS = 3000
const COMMAND_TOOLS = new Set(['Bash', 'PowerShell'])

/** Normalised path for "does this command mention that folder" checks. */
function pathKey(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** Configured repos a command works in: its `cwd`, or the repo paths the command line mentions. */
export function reposOfCommand(command: string, cwd: string | undefined, repos: readonly Repo[]): Repo[] {
  if (cwd) {
    const repo = repos.filter((r) => isInside(cwd, r.path)).sort((a, b) => b.path.length - a.path.length)[0]
    return repo ? [repo] : []
  }
  const text = pathKey(command)
  return repos.filter((r) => text.includes(pathKey(r.path)))
}

/**
 * Agents that could run a command instead of the brain: switched on, allowed to
 * run commands, and given every repo the command works in.
 */
export function agentsForCommand(agents: readonly AgentRecord[], repos: readonly Repo[]): AgentRecord[] {
  return agents.filter((a) => {
    if (a.info.disabled) return false
    if (a.spec.tools && !a.spec.tools.includes('Bash')) return false
    return repos.every((r) => !a.spec.repos || a.spec.repos.includes(r.name))
  })
}

/** The brain runs commands itself only when no agent can: otherwise, who to delegate to. */
export function delegateInstead(
  command: string,
  cwd: string | undefined,
  agents: readonly AgentRecord[],
  repos: readonly Repo[]
): string | undefined {
  const fit = agentsForCommand(agents, reposOfCommand(command, cwd, repos))
  if (!fit.length) return undefined
  const names = fit.slice(0, 3).map((a) => `${a.info.name} (${a.info.id})`)
  return (
    `Hay agentes que pueden ejecutar esto: ${names.join(', ')}. Delega el encargo en el que corresponda; ` +
    'tú solo ejecutas comandos cuando ningún agente puede.'
  )
}

async function readOptional(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8')
  } catch {
    return ''
  }
}

/** Builds the brain's system prompt from brain.md. */
export function brainPrompt(
  template: string,
  values: { roster: string; memory: string; user: string; delegation: string; repos?: string }
): string {
  return fillPlaceholders(matter(template).content, {
    ROSTER: values.roster,
    MEMORY: values.memory || '(vacía)',
    USER: values.user || 'el usuario',
    DELEGATION: values.delegation,
    REPOS: values.repos ?? '(Ninguno configurado.)'
  }).trim()
}

export class BrainOrchestrator {
  private abort?: AbortController
  /** delegation call id -> agent id doing that job */
  private jobs = new Map<string, string>()
  private idleTimers = new Map<string, NodeJS.Timeout>()
  private active = new Set<string>()
  /** "Permitir en esta conversación" rules, by conversation id. */
  private sessionRules = new Map<string, PermissionRule[]>()

  constructor(
    private config: BrainConfig,
    private sessions: ConversationStore,
    private gate: PermissionGate,
    private events: BrainEvents
  ) {}

  get busy(): boolean {
    return this.abort !== undefined
  }

  stop(): void {
    this.abort?.abort()
    this.gate.denyAll()
  }

  /** The active conversation and, if it was just reopened, how it will resume. */
  conversationState(): ConversationState {
    const state: ConversationState = { id: this.sessions.id }
    if (!this.sessions.resumePending) return state
    const canFull = Boolean(this.sessions.sessionId(this.config.getProvider().id))
    const tokens = estimateTokens(this.sessions.messages)
    const auto = chooseResumeMode({ canFull, tokens, maxTokens: this.config.getConfig().resumeMaxTokens })
    const forced = this.sessions.forcedMode
    state.resume = { auto, canFull, tokens, ...(forced && forced !== auto ? { forced } : {}) }
    return state
  }

  /** How this run continues the conversation (decided before the new message is saved). */
  private resumePlan(providerId: BrainProvider['id']): { resumeId?: string; history?: string; mode?: ResumeMode } {
    const previous = this.sessions.messages
    if (!previous.length) return {}
    const sessionId = this.sessions.sessionId(providerId)
    const history = summaryPreamble(previous)
    let mode: ResumeMode = sessionId ? 'full' : 'summary'
    if (this.sessions.resumePending) {
      const resume = this.conversationState().resume
      mode = resume?.forced ?? resume?.auto ?? mode
      if (mode === 'full' && !sessionId) mode = 'summary'
    }
    // The summary also travels with a full resume, in case the session is gone.
    return mode === 'full' ? { resumeId: sessionId, history, mode } : { history, mode }
  }

  async run(prompt: string, filePaths: string[], opts: RunOptions = {}): Promise<void> {
    if (this.busy) throw new Error('El Cerebro ya está trabajando')
    const abort = new AbortController()
    this.abort = abort
    this.events.busy(true)

    const provider = this.config.getProvider()
    const reopened = this.sessions.resumePending
    const plan = this.resumePlan(provider.id)

    const files =filePaths.map((p) => relative(this.config.workspaceDir, p).replace(/\\/g, '/'))
    const userMessage: ChatMessage = { role: 'user', text: opts.display ?? prompt, files, ts: Date.now() }
    if (opts.note) userMessage.note = opts.note
    await this.sessions.add(userMessage)
    this.events.message(userMessage)
    this.think(BRAIN_ID, 'thinking', 'Déjame pensar…')

    const appConfig = this.config.getConfig()
    const allAgents = this.config.getAgents()
    // Switched-off agents are not given to the provider, so they cannot be called.
    const agents = allAgents.filter((a) => !a.info.disabled)
    const { resumeId, history } = plan
    let result: RunResult
    try {
      const template = await readOptional(this.config.brainPromptFile)
      const memory = (await readOptional(this.config.memoryFile)).replace(/<!--[\s\S]*?-->/g, '').trim()
      const fullPrompt = files.length
        ? `${prompt}\n\nArchivos adjuntos (rutas relativas al directorio de trabajo):\n${files.map((f) => `- ${f}`).join('\n')}`
        : prompt
      result = await provider.run(
        {
          prompt: fullPrompt,
          systemPrompt: brainPrompt(template, {
            roster: rosterText(allAgents),
            memory,
            user: appConfig.userName,
            delegation: provider.delegationText(appConfig),
            repos: brainReposText(appConfig.repos, Object.fromEntries(agents.map((a) => [a.info.id, a.spec.repos])))
          }),
          agents,
          mcp: this.config.getMcp(),
          config: appConfig,
          workspaceDir: this.config.workspaceDir,
          resumeId,
          history,
          signal: abort.signal,
          ...(opts.cheap ? { cheap: true } : {})
        },
        this.sink(provider.id)
      )
    } catch (err) {
      result = { text: `Error: ${(err as Error).message}`, failed: true, tokens: {} }
    } finally {
      this.abort = undefined
      this.jobs.clear()
    }

    try {
      const costUsd = await this.config.usage.recordRun(
        result.tokens,
        result.sessionId,
        result.sessionCostUsd,
        Boolean(resumeId),
        result.premiumRequests,
        result.premiumByAgent
      )
      this.events.usage(this.config.usage.snapshot())
      await this.config.onRunUsage?.({ tokens: result.tokens, premium: result.premiumRequests, costUsd })
      if (result.premiumAudit) {
        await this.config.usage.addAudit({ ts: Date.now(), source: 'chat', failed: result.failed, ...result.premiumAudit })
      }
    } catch (err) {
      console.warn('[uso]', err)
    }

    for (const id of [...this.active]) {
      if (id !== BRAIN_ID) this.think(id, 'idle', '')
    }
    const failed = result.failed
    this.think(BRAIN_ID, failed ? 'error' : 'done', failed ? 'Algo salió mal' : '¡Listo!')
    this.scheduleIdle(BRAIN_ID)

    const reply: ChatMessage = {
      role: 'brain',
      text: result.text || '(sin respuesta)',
      error: failed,
      ts: Date.now()
    }
    if (result.resumeLost) reply.note = 'Retomada con resumen: la sesión original ya no existe.'
    else if (reopened && plan.mode === 'summary') reply.note = 'Retomada con resumen de los últimos mensajes.'
    else if (reopened && plan.mode === 'full') reply.note = 'Retomada con el contexto completo.'
    if (result.cheapModel) {
      const cheapNote = `Leído con ${result.cheapModel} (sin premium request).`
      reply.note = reply.note ? `${reply.note} ${cheapNote}` : cheapNote
    }
    await this.sessions.add(reply)
    this.events.message(reply)
    this.events.busy(false)
  }

  /** run_background / job_status / the long-command check, when jobs are on. */
  private jobSink(): Pick<RunSink, 'startJob' | 'jobStatus' | 'isLongCommand'> {
    const jobs = this.config.jobs
    if (!jobs) return {}
    const conversationId = this.sessions.id
    return {
      startJob: async (agentId, job) => {
        const command = job.command.trim()
        if (!command) throw new Error('Falta el comando.')
        // Delegation rule: the brain runs a command itself only when no agent can.
        if (agentId === BRAIN_ID) {
          const cwdFor = job.cwd ? resolve(this.config.workspaceDir, job.cwd) : this.config.workspaceDir
          const other = delegateInstead(command, cwdFor, this.activeAgents(), this.config.getConfig().repos)
          if (other) throw new Error(other)
        }
        const cwd = job.cwd ? resolve(this.config.workspaceDir, job.cwd) : this.config.workspaceDir
        const isDir = await stat(cwd)
          .then((s) => s.isDirectory())
          .catch(() => false)
        if (!isDir) throw new Error(`No existe la carpeta ${cwd}`)
        const info = jobs.start({ conversationId, agentId, command, cwd, label: job.label })
        this.think(agentId, 'working', truncate(`En segundo plano: ${info.label}`))
        return (
          `Trabajo #${info.id} lanzado en segundo plano (${info.label}). El usuario lo ve encima del chat y recibirá ` +
          'el resultado al terminar. No esperes ni consultes su estado: termina ya tu respuesta diciendo qué has lanzado.'
        )
      },
      jobStatus: (id) => jobs.statusText(String(id).replace(/^#/, '')),
      isLongCommand: (command) => isLongCommand(command, this.config.getConfig().jobs.patterns)
    }
  }

  /** start_loop, when loops are on. */
  private loopSink(): Pick<RunSink, 'startLoop'> {
    const loops = this.config.loops
    if (!loops) return {}
    const conversationId = this.sessions.id
    return {
      startLoop: async (args, signal) => {
        this.think(BRAIN_ID, 'asking', truncate(`¿Lanzo un bucle? ${args.objetivo}`))
        const text = await loops.start(args, conversationId, signal)
        this.think(BRAIN_ID, 'working', 'Bucle en marcha…')
        return text
      }
    }
  }

  private sink(providerId: BrainProvider['id']): RunSink {
    const before = this.config.beforeDelegation
    return {
      ...(before ? { beforeDelegation: (agentId: string) => before(agentId) } : {}),
      ...this.jobSink(),
      ...this.loopSink(),
      sessionId: (id) => void this.sessions.setSessionId(providerId, id),
      textDelta: (text) => this.events.delta(text),
      agentText: (agentId, text) => {
        const sentence = firstSentence(text)
        if (sentence) this.think(agentId, 'working', sentence)
      },
      toolStart: (agentId, tool, input) => {
        const custom = templateFor(this.bubblesOf(agentId), tool)
        const text = custom ? truncate(render(custom, input)) : ''
        this.think(agentId, 'working', text || thoughtForTool(tool, input))
      },
      delegationStart: (callId, agentId, task) => {
        const agent = this.config.getAgents().find((a) => a.info.id === agentId)
        this.jobs.set(callId, agentId)
        this.think(BRAIN_ID, 'working', truncate(`Esto es para ${agent?.info.name ?? agentId}…`))
        const custom = this.bubblesOf(agentId)?._encargo
        const text = custom ? render(custom, { tarea: task }) : task ? `Encargo: ${task}` : 'Recibí un encargo'
        this.think(agentId, 'thinking', truncate(text))
      },
      delegationEnd: (callId, ok) => {
        const agentId = this.jobs.get(callId)
        if (!agentId) return
        this.jobs.delete(callId)
        // An agent may hold several jobs at once; only finish on the last one.
        if (![...this.jobs.values()].includes(agentId)) {
          const bubbles = this.bubblesOf(agentId)
          const text = ok ? (bubbles?._listo ?? '¡Listo!') : (bubbles?._error ?? 'No pude…')
          this.think(agentId, ok ? 'done' : 'error', truncate(text))
          this.scheduleIdle(agentId)
        }
        this.think(BRAIN_ID, 'thinking', 'Reviso lo que me entregaron…')
      },
      limits: (limits, available, plan) => {
        void this.config.usage
          .setLimits(providerId, limits, available, plan)
          .then(() => this.events.usage(this.config.usage.snapshot()))
          .catch((err) => console.warn('[uso]', err))
      },
      authorize: async (agentId, tool, input, signal) => {
        if (agentId === BRAIN_ID && COMMAND_TOOLS.has(tool) && typeof input.command === 'string') {
          const cwdFor = typeof input.cwd === 'string' ? resolve(this.config.workspaceDir, input.cwd) : undefined
          const other = delegateInstead(input.command, cwdFor, this.activeAgents(), this.config.getConfig().repos)
          if (other) {
            this.think(BRAIN_ID, 'working', 'Mejor se lo paso a un agente…')
            return other
          }
        }
        const repoLimit = agentId === BRAIN_ID ? undefined : this.agentOf(agentId)?.spec.repos
        const decision = decide(tool, input, {
          workspaceDir: this.config.workspaceDir,
          readableDirs: this.config.readableDirs,
          trustedServers: this.config.getMcp().trusted,
          trustedTools: this.config.getMcp().trustedTools,
          repos: this.config.getConfig().repos,
          allowedRepos: repoLimit ? new Set(repoLimit) : undefined
        })
        const workspaceDir = this.config.workspaceDir
        const conversationId = this.sessions.id
        const final = resolvePermission(decision, {
          agentId,
          tool,
          input,
          workspaceDir,
          settings: this.config.getConfig().permissions,
          session: this.sessionRules.get(conversationId)
        })
        if (final === 'allow') return true
        if (typeof final === 'object') {
          this.think(agentId, 'working', truncate(final.deny))
          return final.deny
        }
        const custom = templateFor(this.agentOf(agentId)?.spec.permissions, tool)
        const summary = (custom && render(custom, input, '\n')) || permissionSummary(tool, input)
        const suggestion = suggestRule(agentId, tool, input, workspaceDir)
        this.think(agentId, 'asking', truncate(`¿Puedo? ${summary}`))
        const answer = await this.gate.ask(agentId, tool, summary, signal, input, suggestion)
        this.think(agentId, 'working', answer.allow ? 'Gracias, sigo…' : 'Entendido, no lo hago')
        if (answer.allow && answer.remember) await this.remember(answer.remember, suggestion, conversationId)
        return answer.allow
      }
    }
  }

  /** Keeps a "this conversation" or "always" answer and lets matching waiting prompts through. */
  private async remember(
    remember: 'conversation' | { rule: PermissionRule },
    suggestion: PermissionRule,
    conversationId: string
  ): Promise<void> {
    const rule = remember === 'conversation' ? suggestion : remember.rule
    if (remember === 'conversation') {
      this.sessionRules.set(conversationId, [...(this.sessionRules.get(conversationId) ?? []), rule])
    } else {
      try {
        await this.config.addAllowRule?.(rule)
      } catch (err) {
        console.warn('[permisos]', err)
      }
    }
    this.gate.allowWhere((p) => matchRule(rule, p.agentId, p.toolName, p.input, this.config.workspaceDir))
  }

  /** Agents the brain may hand work to right now. */
  private activeAgents(): AgentRecord[] {
    return this.config.getAgents().filter((a) => !a.info.disabled)
  }

  private agentOf(agentId: string): AgentRecord | undefined {
    return this.config.getAgents().find((a) => a.info.id === agentId)
  }

  private bubblesOf(agentId: string): Record<string, string> | undefined {
    return this.agentOf(agentId)?.spec.bubbles
  }

  private think(agentId: string, state: AgentState, text: string): void {
    const timer = this.idleTimers.get(agentId)
    if (timer) {
      clearTimeout(timer)
      this.idleTimers.delete(agentId)
    }
    if (state === 'idle') this.active.delete(agentId)
    else this.active.add(agentId)
    this.events.thought({ agentId, state, text, ts: Date.now() })
  }

  private scheduleIdle(agentId: string): void {
    this.idleTimers.set(
      agentId,
      setTimeout(() => this.think(agentId, 'idle', ''), IDLE_DELAY_MS)
    )
  }
}
