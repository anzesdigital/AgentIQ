import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  createSdkMcpServer,
  query,
  tool,
  type AgentDefinition,
  type HookCallbackMatcher,
  type McpServerConfig,
  type Options,
  type PreToolUseHookInput,
  type Query,
  type SDKMessage
} from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { BRAIN_ID, type ProviderAuth } from '@shared/types'
import { resolveModel, type AppConfig } from '../../config'
import { delegationGuide, tierModels } from './guide'
import type { McpServer } from '../../mcp'
import type { AgentRecord } from '../registry'
import { limitsFromPlan, RunMeter, type ApiUsage, type PlanUsage } from '../usage'
import { withHistory } from '../resume'
import {
  denialMessage,
  type AgentRunRequest,
  type BrainProvider,
  type RunRequest,
  type RunResult,
  type RunSink,
  START_LOOP_DESCRIPTION,
  startLoopShape
} from './types'

const DELEGATION_TOOLS = new Set(['Agent', 'Task'])
/** Values the Agent tool's `model` field accepts. */
const CLAUDE_TOOL_MODELS = new Set(['haiku', 'sonnet', 'opus', 'fable'])
const LIMITS_TIMEOUT_MS = 5000
const MAIN_STREAM = 'main'

/** In-process MCP server with the background job tools. */
export const JOBS_SERVER = 'brain-jobs'
export const RUN_BACKGROUND_TOOL = `mcp__${JOBS_SERVER}__run_background`
export const JOB_STATUS_TOOL = `mcp__${JOBS_SERVER}__job_status`
const JOB_TOOLS = [RUN_BACKGROUND_TOOL, JOB_STATUS_TOOL]
/** In-process MCP server with start_loop (the brain only). */
export const LOOPS_SERVER = 'brain-loops'
export const START_LOOP_TOOL = `mcp__${LOOPS_SERVER}__start_loop`
export const LONG_COMMAND_REASON =
  'Este comando tarda mucho y bloquearía la app. Si eres el Cerebro, no lo ejecutes: delega el encargo en el agente que corresponda. ' +
  'Si eres un agente, lánzalo con la herramienta ' + RUN_BACKGROUND_TOOL + ' (mismo comando, cwd = la carpeta donde se ejecuta, label corto) ' +
  'y termina tu respuesta diciendo qué has lanzado: el usuario recibirá el resultado al acabar.'

interface ToolUseBlock {
  type: 'tool_use'
  id: string
  name: string
  input: Record<string, unknown>
}

export function toClaudeMcp(server: McpServer): McpServerConfig {
  if (server.type === 'stdio') return { type: 'stdio', command: server.command, args: server.args, env: server.env }
  return { type: server.type, url: server.url, headers: server.headers }
}

/** agent.md -> Claude Agent SDK definition. */
export function toClaudeAgent(agent: AgentRecord, model: string | undefined, jobs = false): AgentDefinition {
  const { spec } = agent
  const definition: AgentDefinition = { description: spec.description, prompt: spec.prompt }
  // Agents that may run commands may also run them in the background.
  const withJobs = jobs && (!spec.tools || spec.tools.includes('Bash'))
  if (spec.tools) {
    const tools = spec.tools.flatMap((t) => (t === 'Bash' ? ['Bash', 'PowerShell'] : [t]))
    // `mcp__server` stands for every tool of that server.
    definition.tools = [...tools, ...spec.mcp.map((s) => `mcp__${s}`), ...(withJobs ? JOB_TOOLS : [])]
  }
  if (spec.mcp.length) definition.mcpServers = withJobs ? [...spec.mcp, JOBS_SERVER] : spec.mcp
  if (model) definition.model = model
  return definition
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** One run of the Claude Agent SDK; holds the per-run bookkeeping. */
class ClaudeRun {
  private jobs = new Map<string, string>()
  private toolOwners = new Map<string, string>()
  private meter = new RunMeter()
  private streamText = ''
  private current?: Query
  private sessionId?: string
  private cost?: number
  /** run_background command -> agent that asked for it (set when it is authorized). */
  private jobCallers = new Map<string, string>()

  /** Who speaks on the main stream: the brain, or the agent of a solo run. */
  private root: string

  constructor(
    private req: RunRequest,
    private sink: RunSink,
    private apiKey: string | undefined,
    /** Runs this agent alone as the main session (automations). */
    private solo?: AgentRecord
  ) {
    this.root = solo?.info.id ?? BRAIN_ID
  }

  async execute(): Promise<RunResult> {
    const abort = new AbortController()
    const onAbort = (): void => abort.abort()
    this.req.signal.addEventListener('abort', onAbort, { once: true })
    let text = ''
    let failed = false
    try {
      const running = query({ prompt: this.req.prompt, options: this.options(abort) })
      this.current = running
      for await (const message of running) {
        const result = await this.handle(message)
        if (result) {
          text = result.text
          failed = result.failed
        }
      }
    } catch (err) {
      failed = true
      text = this.req.signal.aborted ? 'Detenido.' : `Error: ${(err as Error).message}`
    } finally {
      this.req.signal.removeEventListener('abort', onAbort)
      this.current = undefined
    }
    return { text, failed, tokens: this.meter.totals(), sessionId: this.sessionId, sessionCostUsd: this.cost }
  }

  private options(abort: AbortController): Options {
    const { req } = this
    const env: Record<string, string | undefined> = { ...process.env }
    if (this.apiKey) env.ANTHROPIC_API_KEY = this.apiKey
    // Otherwise the SDK may launch agents in the background and the brain
    // answers before they finish.
    env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = '1'
    const trusted = [...[...req.mcp.trusted].map((s) => `mcp__${s}`), ...req.mcp.trustedTools]
    const jobs = Boolean(this.sink.startJob)

    const options: Options = {
      abortController: abort,
      cwd: req.workspaceDir,
      systemPrompt: req.systemPrompt,
      agents: Object.fromEntries(
        req.agents.map((a) => [a.info.id, toClaudeAgent(a, resolveModel(req.config, 'claude', a.spec.model), jobs)])
      ),
      mcpServers: {
        ...Object.fromEntries(Object.entries(req.mcp.servers).map(([name, s]) => [name, toClaudeMcp(s)])),
        ...(jobs ? { [JOBS_SERVER]: this.jobsServer() } : {}),
        ...(this.sink.startLoop && !this.solo ? { [LOOPS_SERVER]: this.loopsServer() } : {})
      },
      allowedTools: ['Agent', 'WebSearch', 'WebFetch', ...trusted],
      // Do not inherit the user's Claude Code settings, hooks or plugins.
      settingSources: [],
      // Code repos from config.json; the permission policy decides what each agent may do there.
      additionalDirectories: req.config.repos.map((r) => r.path),
      includePartialMessages: true,
      forwardSubagentText: true,
      env,
      canUseTool: async (toolName, input, ctx) => {
        const agentId = this.toolOwners.get(ctx.toolUseID) ?? this.root
        if (toolName === JOB_STATUS_TOOL) return { behavior: 'allow', updatedInput: input }
        // start_loop has its own confirmation window; only the brain may call it.
        if (toolName === START_LOOP_TOOL) {
          return agentId === BRAIN_ID
            ? { behavior: 'allow', updatedInput: input }
            : { behavior: 'deny', message: 'Solo el Cerebro puede lanzar bucles.' }
        }
        // A background command is still a command: same rules and prompts as Bash.
        const asked = toolName === RUN_BACKGROUND_TOOL ? 'Bash' : toolName
        const result = await this.sink.authorize(agentId, asked, input, ctx.signal)
        if (result === true && toolName === RUN_BACKGROUND_TOOL) this.jobCallers.set(String(input.command), agentId)
        return result === true
          ? { behavior: 'allow', updatedInput: input }
          : { behavior: 'deny', message: denialMessage(result) }
      }
    }
    const model = req.config.models.claude.brain
    if (model) options.model = model
    if (req.resumeId) options.resume = req.resumeId
    const preToolUse: HookCallbackMatcher[] = []
    if (this.solo) this.soloOptions(options, this.solo)
    else if (this.sink.beforeDelegation) {
      const before = this.sink.beforeDelegation.bind(this.sink)
      // Automations that must run before an agent gets a job (e.g. git pull).
      preToolUse.push({
        matcher: 'Agent|Task',
        timeout: 900,
        hooks: [
          async (input) => {
            const target = (input as PreToolUseHookInput).tool_input as { subagent_type?: unknown }
            const agentId = String(target?.subagent_type ?? '')
            if (req.agents.some((a) => a.info.id === agentId)) await before(agentId)
            return { continue: true }
          }
        ]
      })
    }
    const isLong = this.sink.isLongCommand?.bind(this.sink)
    if (jobs && isLong) {
      // Long builds and test suites would hold the turn (and the whole app): send them to run_background.
      preToolUse.push({
        matcher: 'Bash|PowerShell',
        hooks: [
          async (input) => {
            const command = ((input as PreToolUseHookInput).tool_input as { command?: unknown })?.command
            if (typeof command !== 'string' || !isLong(command)) return { continue: true }
            return {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse' as const,
                permissionDecision: 'deny' as const,
                permissionDecisionReason: LONG_COMMAND_REASON
              }
            }
          }
        ]
      })
    }
    if (preToolUse.length) options.hooks = { PreToolUse: preToolUse }
    return options
  }

  /** start_loop, served in-process; the user confirms each loop. */
  private loopsServer(): McpServerConfig {
    const sink = this.sink
    return createSdkMcpServer({
      name: LOOPS_SERVER,
      version: '1.0.0',
      tools: [
        tool('start_loop', START_LOOP_DESCRIPTION, startLoopShape(z), async (args) => {
          try {
            const text = await sink.startLoop!(args, this.req.signal)
            return { content: [{ type: 'text' as const, text }] }
          } catch (err) {
            return { content: [{ type: 'text' as const, text: `No se pudo lanzar: ${(err as Error).message}` }], isError: true }
          }
        })
      ]
    })
  }

  /** run_background / job_status, served in-process. */
  private jobsServer(): McpServerConfig {
    const sink = this.sink
    return createSdkMcpServer({
      name: JOBS_SERVER,
      version: '1.0.0',
      tools: [
        tool(
          'run_background',
          'Ejecuta un comando largo (builds, suites de tests: mvn test, gradle build, npm test…) en segundo plano y vuelve al instante. ' +
            'El usuario ve su estado encima del chat y recibe el resultado al terminar. Tras lanzarlo, NO esperes ni consultes en bucle: ' +
            'termina tu respuesta diciendo qué has lanzado.',
          {
            command: z.string().describe('Comando completo, igual que lo pasarías a Bash/PowerShell.'),
            cwd: z
              .string()
              .optional()
              .describe('Carpeta (ruta absoluta) donde ejecutarlo, p. ej. la raíz del repo. Por defecto, el directorio de trabajo.'),
            label: z.string().optional().describe('Nombre corto para el usuario, p. ej. "mvn test (core)".')
          },
          async (args) => {
            const agentId = this.jobCallers.get(args.command) ?? this.root
            this.jobCallers.delete(args.command)
            try {
              const text = await sink.startJob!(agentId, args)
              return { content: [{ type: 'text' as const, text }] }
            } catch (err) {
              return {
                content: [{ type: 'text' as const, text: `No se pudo lanzar: ${(err as Error).message}` }],
                isError: true
              }
            }
          }
        ),
        tool(
          'job_status',
          'Estado y últimas líneas de un trabajo lanzado con run_background. Úsalo solo si el usuario lo pide; no hagas polling.',
          { id: z.string().describe('Número del trabajo, p. ej. "3".') },
          async (args) => ({ content: [{ type: 'text' as const, text: sink.jobStatus?.(args.id) ?? 'No disponible.' }] })
        )
      ]
    })
  }

  /** One agent as the whole session: its prompt, tools, servers and model, and no sub-agents. */
  private soloOptions(options: Options, agent: AgentRecord): void {
    const definition = toClaudeAgent(agent, resolveModel(this.req.config, 'claude', agent.spec.model))
    options.systemPrompt = agent.spec.prompt
    delete options.agents
    options.mcpServers = Object.fromEntries(
      Object.entries(this.req.mcp.servers)
        .filter(([name]) => agent.spec.mcp.includes(name))
        .map(([name, s]) => [name, toClaudeMcp(s)])
    )
    if (definition.tools) options.tools = definition.tools.filter((t) => !t.startsWith('mcp__'))
    options.allowedTools = (options.allowedTools ?? []).filter((t) => t !== 'Agent')
    options.disallowedTools = ['Agent', 'Task']
    if (definition.model) options.model = definition.model
  }

  private async handle(msg: SDKMessage): Promise<{ text: string; failed: boolean } | undefined> {
    switch (msg.type) {
      case 'system':
        if (msg.subtype === 'init') {
          this.sessionId = msg.session_id
          this.sink.sessionId(msg.session_id)
          void this.refreshLimits()
        }
        return undefined

      case 'rate_limit_event':
        void this.refreshLimits()
        return undefined

      case 'stream_event': {
        const event = msg.event as {
          type: string
          delta?: { type: string; text?: string }
          message?: { id: string; usage?: ApiUsage }
          usage?: ApiUsage
        }
        const streamKey = msg.parent_tool_use_id ?? MAIN_STREAM
        if (event.type === 'message_start' && event.message) {
          this.meter.start(streamKey, this.speakerOf(msg.parent_tool_use_id), event.message.id, event.message.usage)
        } else if (event.type === 'message_delta') {
          this.meter.delta(streamKey, event.usage)
        }
        if (msg.parent_tool_use_id) return undefined
        if (event.type === 'message_start') {
          this.streamText = ''
        } else if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
          this.streamText += event.delta.text ?? ''
          this.sink.textDelta(this.streamText)
        }
        return undefined
      }

      case 'assistant': {
        const speaker = this.speakerOf(msg.parent_tool_use_id)
        this.meter.message(speaker, msg.message.id, msg.message.usage as ApiUsage)
        const blocks = msg.message.content as Array<{ type: string; text?: string }>
        for (const block of blocks) {
          if (block.type === 'text' && block.text && speaker !== BRAIN_ID) {
            this.sink.agentText(speaker, block.text)
          } else if (block.type === 'tool_use') {
            this.onToolUse(speaker, block as unknown as ToolUseBlock)
          }
        }
        return undefined
      }

      case 'user': {
        if (msg.parent_tool_use_id) return undefined
        const content = msg.message.content
        if (!Array.isArray(content)) return undefined
        for (const block of content) {
          if (block.type !== 'tool_result' || !this.jobs.has(block.tool_use_id)) continue
          this.jobs.delete(block.tool_use_id)
          this.sink.delegationEnd(block.tool_use_id, !block.is_error)
        }
        return undefined
      }

      case 'result':
        this.sessionId = msg.session_id
        this.cost = msg.total_cost_usd
        // Last chance to read the plan limits while the session is still open.
        await this.refreshLimits()
        if (msg.subtype === 'success') return { text: msg.result, failed: msg.is_error }
        return {
          text: `${this.solo ? this.solo.info.name : 'El Cerebro'} no pudo terminar (${msg.subtype}).`,
          failed: true
        }

      default:
        return undefined
    }
  }

  private speakerOf(parentToolUseId: string | null | undefined): string {
    return parentToolUseId ? (this.jobs.get(parentToolUseId) ?? this.root) : this.root
  }

  private onToolUse(speaker: string, block: ToolUseBlock): void {
    this.toolOwners.set(block.id, speaker)
    if (speaker === BRAIN_ID && DELEGATION_TOOLS.has(block.name)) {
      const target = String(block.input.subagent_type ?? '')
      if (this.req.agents.some((a) => a.info.id === target)) {
        this.jobs.set(block.id, target)
        this.sink.delegationStart(block.id, target, String(block.input.description ?? ''))
        return
      }
    }
    this.sink.toolStart(speaker, block.name, block.input)
  }

  /** Reads the plan's limit windows from the running session; never fails the run. */
  private async refreshLimits(): Promise<void> {
    const running = this.current
    if (!running) return
    let timer: NodeJS.Timeout | undefined
    try {
      const plan = await Promise.race([
        running.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), LIMITS_TIMEOUT_MS)
        })
      ])
      if (!plan) return
      const p = plan as PlanUsage
      this.sink.limits(limitsFromPlan(p), p.rate_limits_available, p.subscription_type ?? undefined)
    } catch {
      // The call is experimental; without it the panel just keeps the last values.
    } finally {
      clearTimeout(timer)
    }
  }
}

export class ClaudeProvider implements BrainProvider {
  readonly id = 'claude' as const
  delegationText(config: AppConfig): string {
    return delegationGuide('Agent', 'subagent_type', tierModels(config, 'claude', CLAUDE_TOOL_MODELS))
  }

  constructor(private getApiKey: () => string | undefined) {}

  async run(req: RunRequest, sink: RunSink): Promise<RunResult> {
    const fresh = { ...req, resumeId: undefined, prompt: withHistory(req.prompt, req.history) }
    if (!req.resumeId) return new ClaudeRun(fresh, sink, this.getApiKey()).execute()
    const first = await new ClaudeRun(req, sink, this.getApiKey()).execute()
    // The saved session may be gone (Claude Code deletes old transcripts):
    // start a new one with the summary instead.
    const lost = first.failed && !req.signal.aborted && (!first.sessionId || /no conversation found/i.test(first.text))
    if (!lost) return first
    const retry = await new ClaudeRun(fresh, sink, this.getApiKey()).execute()
    return { ...retry, resumeLost: true }
  }

  async runAgent(req: AgentRunRequest, sink: RunSink): Promise<RunResult> {
    const run: RunRequest = {
      prompt: req.prompt,
      systemPrompt: req.agent.spec.prompt,
      agents: [],
      mcp: req.mcp,
      config: req.config,
      workspaceDir: req.workspaceDir,
      signal: req.signal
    }
    return new ClaudeRun(run, sink, this.getApiKey(), req.agent).execute()
  }

  async auth(): Promise<ProviderAuth> {
    if (this.getApiKey()) return { provider: this.id, ready: true, detail: 'Usa la clave de API guardada en Ajustes.' }
    if (process.env.ANTHROPIC_API_KEY) return { provider: this.id, ready: true, detail: 'Usa ANTHROPIC_API_KEY del entorno.' }
    // On macOS the login lives in the keychain, so there is no file to check.
    if (process.platform === 'darwin' || (await exists(join(homedir(), '.claude', '.credentials.json')))) {
      return { provider: this.id, ready: true, detail: 'Usa la sesión de Claude Code de este equipo.' }
    }
    return {
      provider: this.id,
      ready: false,
      detail: 'No hay clave ni sesión. Pon una clave de API en Ajustes o inicia sesión con Claude Code (`claude` → /login).'
    }
  }
}
