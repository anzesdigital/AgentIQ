import {
  CopilotClient,
  defineTool,
  type CopilotSession,
  type CreateSessionOptions,
  type CustomAgentConfig,
  type MCPServerConfig,
  type PermissionHandler
} from '@microsoft/copilot-sdk'
import { BRAIN_ID, type FreeModel, type ProviderAuth, type TokenCount, type UsageLimit } from '@shared/types'
import { resolveModel, type AppConfig } from '../../config'
import { delegationGuide, tierModels } from './guide'
import type { McpServer } from '../../mcp'
import type { AgentRecord } from '../registry'
import { addCount, emptyCount } from '../usage'
import { fromCopilotTool, permissionToCanonical, toCopilotTools, type CopilotPermission } from './toolmap'
import { withHistory } from '../resume'
import {
  denialMessage,
  type AgentRunRequest,
  type BrainProvider,
  type RunRequest,
  type RunResult,
  type RunSink,
  START_LOOP_DESCRIPTION,
  type StartLoopArgs
} from './types'

const QUOTA_TIMEOUT_MS = 5000
const JOB_TOOL_NAMES = new Set(['run_background', 'job_status'])
/** Copilot's built-in shell tools (the command is in `command`). */
const SHELL_TOOLS = new Set(['powershell', 'bash'])
const LONG_COMMAND_REASON =
  'Este comando tarda mucho y bloquearía la app. Si eres el Cerebro, no lo ejecutes: delega el encargo en el agente que corresponda. ' +
  'Si eres un agente, lánzalo con la herramienta run_background (mismo comando, cwd = la carpeta donde se ejecuta, label corto) ' +
  'y termina tu respuesta diciendo qué has lanzado: el usuario recibirá el resultado al acabar.'
/** How long the model list (and its prices) is trusted. */
const MODELS_TTL_MS = 10 * 60_000
/** The quota read before a run must not hold the user's message for long. */
const QUOTA_BEFORE_TIMEOUT_MS = 3000
/** Model calls that Copilot bills as a premium request (others are tool follow-ups). */
const BILLED_INITIATORS = new Set(['', 'sub-agent'])

export function toCopilotMcp(server: McpServer): MCPServerConfig {
  if (server.type !== 'stdio') return { type: server.type, url: server.url, headers: server.headers, tools: ['*'] }
  return {
    type: 'local',
    command: server.command,
    args: server.args,
    env: server.env,
    workingDirectory: server.cwd,
    tools: ['*']
  }
}

/** agent.md -> Copilot custom agent. */
export function toCopilotAgent(agent: AgentRecord, model: string | undefined, jobs = true): CustomAgentConfig {
  const { spec, info } = agent
  // Without background jobs in this session (automations), the job tools do not exist.
  const tools = toCopilotTools(spec.tools, spec.mcp)?.filter((t) => jobs || !JOB_TOOL_NAMES.has(t))
  const config: CustomAgentConfig = {
    name: info.id,
    displayName: info.name,
    description: spec.description,
    prompt: spec.prompt,
    tools: tools ?? null
  }
  if (model) config.model = model
  return config
}

/** The fields of a session event this app reads. */
export interface CopilotEvent {
  type: string
  /** Sub-agent instance; absent for the brain and session-level events. */
  agentId?: string
  data?: unknown
}

type Data = Record<string, unknown>

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

/**
 * Turns Copilot session events into the app's provider-neutral events.
 * Pure bookkeeping, no SDK calls, so it can be tested with plain objects.
 */
export class CopilotTranslator {
  /** delegation tool call id -> agent id */
  private jobs = new Map<string, string>()
  private ended = new Set<string>()
  /** delegations already matched to a sub-agent instance */
  private claimed = new Set<string>()
  /** sub-agent instance id -> agent id */
  private instances = new Map<string, string>()
  /** tool call id -> agent id that made it (for permission prompts) */
  private toolOwners = new Map<string, string>()
  private tokens: Record<string, TokenCount> = {}
  private streamId = ''
  private streamText = ''
  /** Estimated premium requests: model multiplier of each billed call. */
  premium = 0
  /** The same estimate, per agent. */
  premiumByAgent: Record<string, number> = {}
  finalText = ''
  error = ''

  constructor(
    private agentIds: ReadonlySet<string>,
    private sink: RunSink,
    /** Who speaks on the main session: the brain, or the agent of a solo run. */
    private root: string = BRAIN_ID
  ) {}

  totals(): Record<string, TokenCount> {
    return this.tokens
  }

  ownerOf(toolCallId: string | undefined): string {
    return (toolCallId && this.toolOwners.get(toolCallId)) || this.root
  }

  /**
   * Which agent sent an event. Sub-agent events carry an instance id; it is
   * matched to the delegation that started it (same id, or the oldest
   * delegation not yet matched).
   */
  private speaker(instance: string | undefined): string {
    if (!instance || this.root !== BRAIN_ID) return this.root
    const known = this.instances.get(instance)
    if (known) return known
    let callId: string | undefined = this.jobs.has(instance) ? instance : undefined
    callId ??= [...this.jobs.keys()].find((id) => !this.ended.has(id) && !this.claimed.has(id))
    if (!callId) return BRAIN_ID
    this.claimed.add(callId)
    const agentId = this.jobs.get(callId) ?? BRAIN_ID
    this.instances.set(instance, agentId)
    return agentId
  }

  private startJob(callId: string, agentId: string, task: string): void {
    if (this.jobs.has(callId)) return
    this.jobs.set(callId, agentId)
    this.sink.delegationStart(callId, agentId, task)
  }

  private endJob(callId: string, ok: boolean): void {
    if (!this.jobs.has(callId) || this.ended.has(callId)) return
    this.ended.add(callId)
    this.sink.delegationEnd(callId, ok)
  }

  handle(event: CopilotEvent): void {
    const d = (event.data ?? {}) as Data
    switch (event.type) {
      case 'assistant.message_delta': {
        if (event.agentId || this.root !== BRAIN_ID) return
        const id = str(d.messageId)
        if (id !== this.streamId) {
          this.streamId = id
          this.streamText = ''
        }
        this.streamText += str(d.deltaContent)
        this.sink.textDelta(this.streamText)
        return
      }
      case 'assistant.message': {
        const content = str(d.content).trim()
        if (!content) return
        if (event.agentId && this.root === BRAIN_ID) {
          this.sink.agentText(this.speaker(event.agentId), content)
          return
        }
        this.finalText = content
        if (this.root !== BRAIN_ID) this.sink.agentText(this.root, content)
        return
      }
      case 'tool.execution_start': {
        const speaker = this.speaker(event.agentId)
        const callId = str(d.toolCallId)
        const args = (d.arguments && typeof d.arguments === 'object' ? d.arguments : {}) as Data
        this.toolOwners.set(callId, speaker)
        if (str(d.toolName) === 'task' && speaker === BRAIN_ID && this.root === BRAIN_ID) {
          const target = str(args.agent_type)
          if (this.agentIds.has(target)) {
            this.startJob(callId, target, str(args.description))
            return
          }
        }
        const { tool, input } = fromCopilotTool(str(d.toolName), args, {
          server: str(d.mcpServerName) || undefined,
          tool: str(d.mcpToolName) || undefined
        })
        this.sink.toolStart(speaker, tool, input)
        return
      }
      case 'tool.execution_complete':
        this.endJob(str(d.toolCallId), d.success !== false)
        return
      case 'subagent.started': {
        const target = str(d.agentName)
        if (this.agentIds.has(target)) this.startJob(str(d.toolCallId), target, '')
        return
      }
      case 'subagent.completed':
        this.endJob(str(d.toolCallId), d.cancelled !== true)
        return
      case 'subagent.failed':
        this.endJob(str(d.toolCallId), false)
        return
      case 'assistant.usage': {
        const speaker = this.speaker(event.agentId)
        const count: TokenCount = {
          input: num(d.inputTokens),
          output: num(d.outputTokens),
          cacheRead: num(d.cacheReadTokens),
          cacheWrite: num(d.cacheWriteTokens)
        }
        this.tokens[speaker] = addCount(this.tokens[speaker] ?? emptyCount(), count)
        // Copilot bills the user's request (times the model multiplier), not each tool follow-up.
        const cost = num(d.cost)
        if (cost > 0 && BILLED_INITIATORS.has(str(d.initiator))) {
          this.premium += cost
          this.premiumByAgent[speaker] = (this.premiumByAgent[speaker] ?? 0) + cost
        }
        return
      }
      case 'session.error':
        this.error = str(d.message) || 'error desconocido'
        return
      default:
        return
    }
  }
}

/** Premium-request quota as the account or the session reports it. */
export interface QuotaSnapshot {
  isUnlimitedEntitlement?: boolean
  remainingPercentage?: number
  entitlementRequests?: number
  usedRequests?: number
  overage?: number
  /** Account quota: ISO date. */
  resetDate?: string
  /** Session quota: epoch ms. */
  resetDateEpochMs?: number
}

/** Copilot's monthly allowance starts again on the 1st at 00:00 UTC. */
export function nextMonthlyReset(now: number): number {
  const d = new Date(now)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)
}

/** Percent of the allowance used: from the counts when there are any, else from the remaining share. */
function usedPercent(snapshot: QuotaSnapshot): number {
  const used = num(snapshot.usedRequests)
  const total = num(snapshot.entitlementRequests)
  if (total > 0) return (used / total) * 100
  const remaining = num(snapshot.remainingPercentage)
  // Some builds report a fraction (0.7) instead of a percentage (70).
  return 100 - (remaining > 0 && remaining <= 1 ? remaining * 100 : remaining)
}

/** Monthly premium-request quota as a usage limit. */
export function quotaToLimit(
  snapshot: QuotaSnapshot,
  now: number = Date.now()
): { limits: UsageLimit[]; available: boolean } {
  if (snapshot.isUnlimitedEntitlement || num(snapshot.entitlementRequests) < 0) return { limits: [], available: false }
  const percent = Math.min(100, Math.max(0, usedPercent(snapshot)))
  const reported =
    typeof snapshot.resetDateEpochMs === 'number'
      ? snapshot.resetDateEpochMs
      : snapshot.resetDate
        ? Date.parse(snapshot.resetDate)
        : NaN
  // A missing date, or one already past (an old cycle), would hide the bar: use the next 1st instead.
  const known = Number.isFinite(reported) && reported > now
  const resetsAt = known ? reported : nextMonthlyReset(now)
  const used = num(snapshot.usedRequests)
  const total = num(snapshot.entitlementRequests)
  const extra = Math.max(num(snapshot.overage), total > 0 ? used - total : 0)
  let label = 'Premium requests del mes'
  if (total) label += ` (${Math.round(Math.min(used, total))} de ${total}${extra > 0 ? `, +${Math.round(extra)} extra` : ''})`
  return {
    available: true,
    limits: [
      {
        id: 'premium',
        label,
        percent,
        resetsAt,
        ...(known ? {} : { resetEstimated: true }),
        ...(total > 0 ? { used: Math.round(used), total } : {})
      }
    ]
  }
}

/**
 * Spreads a run's premium requests over agents in proportion to the estimate.
 * Without any estimate, everything goes to `root`.
 */
export function splitPremium(estimate: Record<string, number>, total: number, root: string): Record<string, number> {
  if (total <= 0) return {}
  const sum = Object.values(estimate).reduce((a, b) => a + b, 0)
  if (sum <= 0) return { [root]: total }
  return Object.fromEntries(Object.entries(estimate).map(([id, v]) => [id, (v / sum) * total]))
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined
  return Promise.race([
    promise,
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), ms)
    })
  ]).finally(() => clearTimeout(timer))
}

let quotaLogged = false

/** run_background / job_status as Copilot tools; they ask like a shell command does. */
function jobTools(sink: RunSink, translator: CopilotTranslator) {
  return [
    defineTool<{ command: string; cwd?: string; label?: string }>('run_background', {
      description:
        'Ejecuta un comando largo (builds, suites de tests: mvn test, gradle build, npm test…) en segundo plano y vuelve al instante. ' +
        'El usuario ve su estado encima del chat y recibe el resultado al terminar. Tras lanzarlo, NO esperes ni consultes en bucle: ' +
        'termina tu respuesta diciendo qué has lanzado.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Comando completo, igual que lo pasarías a la shell.' },
          cwd: { type: 'string', description: 'Carpeta (ruta absoluta) donde ejecutarlo, p. ej. la raíz del repo.' },
          label: { type: 'string', description: 'Nombre corto para el usuario, p. ej. "mvn test (core)".' }
        },
        required: ['command']
      },
      // The app asks itself, with the same rules as any shell command.
      skipPermission: true,
      handler: async (args, invocation) => {
        const agentId = translator.ownerOf(invocation.toolCallId)
        const command = String(args?.command ?? '')
        const allowed = await sink.authorize(agentId, 'Bash', { command, cwd: args?.cwd })
        if (allowed !== true) return denialMessage(allowed)
        try {
          return await sink.startJob!(agentId, { command, cwd: args?.cwd, label: args?.label })
        } catch (err) {
          return `No se pudo lanzar: ${(err as Error).message}`
        }
      }
    }),
    defineTool<{ id: string }>('job_status', {
      description: 'Estado de un trabajo lanzado con run_background. Úsalo solo si el usuario lo pide; no hagas polling.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Número del trabajo, p. ej. "3".' } },
        required: ['id']
      },
      skipPermission: true,
      handler: (args) => sink.jobStatus?.(String(args?.id ?? '')) ?? 'No disponible.'
    })
  ]
}

/** start_loop for the brain; the user confirms each loop in the app. */
function loopTool(sink: RunSink, translator: CopilotTranslator, signal: AbortSignal) {
  return defineTool<StartLoopArgs>('start_loop', {
    description: START_LOOP_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        objetivo: { type: 'string', description: 'Condición comprobable que debe cumplirse, p. ej. "npm test pasa en api".' },
        agente: { type: 'string', description: 'Id del agente que hace el trabajo.' },
        juez: { type: 'string', description: 'Id de otro agente que comprueba si se cumple (nunca el mismo).' },
        comando: { type: 'string', description: 'Comando de verificación: código 0 = cumplido. Pon comando, juez o los dos.' },
        repo: { type: 'string', description: 'Nombre del repo de config.json donde trabajar.' },
        carpeta: { type: 'string', description: 'Carpeta dentro del directorio de trabajo, si no es un repo.' },
        max_vueltas: { type: 'integer', description: 'Máximo de vueltas (por defecto 5).' },
        max_coste: { type: 'number', description: 'Máximo de premium requests.' }
      },
      required: ['objetivo', 'agente']
    },
    skipPermission: true,
    handler: async (args, invocation) => {
      if (translator.ownerOf(invocation.toolCallId) !== BRAIN_ID) return 'Solo el Cerebro puede lanzar bucles.'
      try {
        return await sink.startLoop!(args as StartLoopArgs, signal)
      } catch (err) {
        return `No se pudo lanzar: ${(err as Error).message}`
      }
    }
  })
}

/** The parts of a Copilot model this app reads. */
export interface ModelInfo {
  id: string
  name?: string
  billing?: { multiplier?: number }
  policy?: { state?: string }
  capabilities?: { limits?: { max_context_window_tokens?: number } }
}

/**
 * A model that costs no premium request (multiplier 0) and is enabled.
 * `preferred` wins when it is one of them; otherwise the one with the largest context.
 */
export function pickFreeModel(models: ModelInfo[], preferred?: string): FreeModel | undefined {
  const free = models.filter(
    (m) => m.billing?.multiplier === 0 && (!m.policy?.state || m.policy.state === 'enabled')
  )
  const context = (m: ModelInfo): number => m.capabilities?.limits?.max_context_window_tokens ?? 0
  const chosen = free.find((m) => m.id === preferred) ?? [...free].sort((a, b) => context(b) - context(a))[0]
  return chosen ? { id: chosen.id, name: chosen.name || chosen.id } : undefined
}

export class CopilotProvider implements BrainProvider {
  readonly id = 'copilot' as const
  delegationText(config: AppConfig): string {
    return delegationGuide('task', 'agent_type', tierModels(config, 'copilot'))
  }

  private client?: Promise<CopilotClient>
  /** Every premium count read from the quota (the usage store follows its rises). */
  onQuota?: (used: number, resetsAt?: number) => void

  private lastSeen = new Map<string, number>()

  private seen(snapshot: QuotaSnapshot | undefined | null, source: 'cuenta' | 'sesión'): void {
    if (!snapshot || typeof snapshot.usedRequests !== 'number') return
    // One line per change, to compare the two sources if the figures look wrong.
    if (this.lastSeen.get(source) !== snapshot.usedRequests) {
      this.lastSeen.set(source, snapshot.usedRequests)
      console.info(
        `[copilot cuota] ${source}: ${snapshot.usedRequests} de ${snapshot.entitlementRequests ?? '?'}` +
          ` · reset ${snapshot.resetDateEpochMs ?? snapshot.resetDate ?? '?'}`
      )
    }
    const reset =
      typeof snapshot.resetDateEpochMs === 'number'
        ? snapshot.resetDateEpochMs
        : snapshot.resetDate
          ? Date.parse(snapshot.resetDate)
          : undefined
    this.onQuota?.(snapshot.usedRequests, Number.isFinite(reset) ? reset : undefined)
  }
  private models?: { at: number; list: ModelInfo[] }
  /** Session id -> model it used before a cheap turn switched it (only when no brain model is configured). */
  private modelBeforeCheap = new Map<string, string>()

  /** The account's premium quota, read without a session or a model call (costs nothing). */
  async readLimits(): Promise<{ limits: UsageLimit[]; available: boolean; plan: string } | undefined> {
    try {
      const result = await withTimeout((await this.getClient()).rpc.account.getQuota({}), QUOTA_TIMEOUT_MS)
      const snapshot = result?.quotaSnapshots?.premium_interactions
      if (!snapshot) return undefined
      if (!quotaLogged) {
        quotaLogged = true
        console.info('[copilot cuota]', JSON.stringify(snapshot))
      }
      this.seen(snapshot, 'cuenta')
      return { ...quotaToLimit(snapshot), plan: 'Copilot' }
    } catch {
      return undefined
    }
  }

  /** The model for `cheap` runs; undefined when the plan has none at no cost. */
  async freeModel(config: AppConfig): Promise<FreeModel | undefined> {
    try {
      if (!this.models || Date.now() - this.models.at > MODELS_TTL_MS) {
        const list = (await withTimeout((await this.getClient()).listModels(), QUOTA_TIMEOUT_MS)) as ModelInfo[] | undefined
        if (!list) return undefined
        this.models = { at: Date.now(), list }
      }
      return pickFreeModel(this.models.list, config.models.copilot.jobs)
    } catch {
      return undefined
    }
  }

  private getClient(): Promise<CopilotClient> {
    if (!this.client) {
      const starting = (async () => {
        const client = new CopilotClient({ mode: 'coding-agent' })
        await client.start()
        return client
      })()
      // A failed start is retried on the next call.
      starting.catch(() => {
        if (this.client === starting) this.client = undefined
      })
      this.client = starting
    }
    return this.client
  }

  async auth(): Promise<ProviderAuth> {
    try {
      const status = await (await this.getClient()).getAuthStatus()
      if (status.isAuthenticated) {
        return { provider: this.id, ready: true, detail: status.login ? `Conectado como ${status.login}.` : 'Conectado.' }
      }
      return {
        provider: this.id,
        ready: false,
        detail:
          'No hay sesión de GitHub. Instala GitHub CLI y ejecuta `gh auth login` con la cuenta que tiene Copilot Business (o define GH_TOKEN), y vuelve a comprobar.'
      }
    } catch (err) {
      return { provider: this.id, ready: false, detail: `No pude arrancar Copilot: ${(err as Error).message}` }
    }
  }

  run(req: RunRequest, sink: RunSink): Promise<RunResult> {
    return this.execute(req, sink)
  }

  runAgent(req: AgentRunRequest, sink: RunSink): Promise<RunResult> {
    const run: RunRequest = {
      prompt: req.prompt,
      systemPrompt: '',
      agents: [],
      mcp: { ...req.mcp, servers: Object.fromEntries(Object.entries(req.mcp.servers).filter(([n]) => req.agent.spec.mcp.includes(n))) },
      config: req.config,
      workspaceDir: req.workspaceDir,
      signal: req.signal
    }
    return this.execute(run, sink, req.agent)
  }

  private async execute(req: RunRequest, sink: RunSink, solo?: AgentRecord): Promise<RunResult> {
    const translator = new CopilotTranslator(new Set(req.agents.map((a) => a.info.id)), sink, solo?.info.id)
    let session: CopilotSession | undefined
    let text = ''
    let failed = false
    let resumeLost = false
    let before: QuotaSnapshot | undefined
    let after: QuotaSnapshot | undefined
    let cheap: FreeModel | undefined
    let usedModel: string | undefined
    try {
      const client = await this.getClient()
      const onRequest: PermissionHandler = async (request) => {
        const r = request as unknown as CopilotPermission
        const { tool, input } = permissionToCanonical(r)
        const result = await sink.authorize(translator.ownerOf(r.toolCallId), tool, input, req.signal)
        return result === true ? { kind: 'approve-once' } : { kind: 'reject', feedback: denialMessage(result) }
      }
      const options: CreateSessionOptions = {
        workingDirectory: req.workspaceDir,
        // Do not pick up the user's own Copilot instructions, agents or MCP config.
        enableConfigDiscovery: false,
        // Code repos from config.json; the permission policy decides what each agent may do there.
        filesystem: { additionalDirectories: req.config.repos.map((r) => r.path) },
        agents: solo
          ? {
              // The agent itself is the session: its prompt, tools and model.
              definitions: [toCopilotAgent(solo, resolveModel(req.config, 'copilot', solo.spec.model), Boolean(sink.startJob))],
              selected: solo.info.id,
              includedBuiltinAgents: []
            }
          : {
              definitions: req.agents.map((a) =>
                toCopilotAgent(a, resolveModel(req.config, 'copilot', a.spec.model), Boolean(sink.startJob))
              ),
              includedBuiltinAgents: []
            },
        mcp: { servers: Object.fromEntries(Object.entries(req.mcp.servers).map(([n, s]) => [n, toCopilotMcp(s)])) },
        permissions: { onRequest },
        events: { streaming: true, onEvent: (event) => translator.handle(event as CopilotEvent) }
      }
      if (!solo) options.systemMessage = { mode: 'append', content: req.systemPrompt }
      const handlers: NonNullable<CreateSessionOptions['hooks']>['handlers'] = {}
      if (!solo && sink.beforeDelegation) {
        const before = sink.beforeDelegation.bind(sink)
        const ids = new Set(req.agents.map((a) => a.info.id))
        // Automations that must run before an agent gets a job (e.g. git pull).
        handlers.onSubagentStart = async (input) => {
          if (ids.has(input.agentName)) await before(input.agentName)
        }
      }
      const definitions = [
        ...(sink.startJob ? jobTools(sink, translator) : []),
        ...(sink.startLoop && !solo ? [loopTool(sink, translator, req.signal)] : [])
      ]
      if (definitions.length) options.tools = { definitions }
      if (sink.startJob) {
        const isLong = sink.isLongCommand?.bind(sink)
        // Long builds and test suites would hold the turn (and the whole app): send them to run_background.
        if (isLong) {
          handlers.onPreToolUse = (input) => {
            if (!SHELL_TOOLS.has(input.toolName)) return undefined
            const command = (input.toolArgs as { command?: unknown } | undefined)?.command
            if (typeof command !== 'string' || !isLong(command)) return undefined
            return { permissionDecision: 'deny', permissionDecisionReason: LONG_COMMAND_REASON }
          }
        }
      }
      if (Object.keys(handlers).length) options.hooks = { handlers }
      cheap = req.cheap ? await this.freeModel(req.config) : undefined
      // Without a configured brain model, a session that had a cheap turn goes back to the model it had before.
      const normal =
        (solo && resolveModel(req.config, 'copilot', solo.spec.model)) ||
        req.config.models.copilot.brain ||
        (req.resumeId ? this.modelBeforeCheap.get(req.resumeId) : undefined)
      const model = cheap?.id || normal
      if (model) options.model = model

      let prompt = req.resumeId ? req.prompt : withHistory(req.prompt, req.history)
      if (req.resumeId) {
        session = await client.resumeSession(req.resumeId, options).catch(() => undefined)
        if (!session) {
          // The old session is gone: start a new one with the summary instead.
          resumeLost = true
          prompt = withHistory(req.prompt, req.history)
        }
      }
      // A resumed session keeps the model it last used: set it again, so a cheap turn
      // does not stick and a normal one does not stay on the cheap model.
      if (session && cheap && !this.modelBeforeCheap.has(session.sessionId)) {
        const current = await session.rpc.model.getCurrent().catch(() => undefined)
        if (current?.modelId && current.modelId !== cheap.id) this.modelBeforeCheap.set(session.sessionId, current.modelId)
      }
      if (session && model) await session.setModel(model).catch(() => undefined)
      if (session && !cheap) this.modelBeforeCheap.delete(session.sessionId)
      session ??= await client.createSession(options)
      sink.sessionId(session.sessionId)
      // Read the allowance before the request, to know what this run really spent.
      before = await this.sessionQuota(session, QUOTA_BEFORE_TIMEOUT_MS)

      const active = session
      const finished = new Promise<void>((resolve) => {
        const off = active.on((event) => {
          if (event.type === 'session.idle' || event.type === 'session.error') {
            off()
            resolve()
          }
        })
        req.signal.addEventListener(
          'abort',
          () => {
            void active.abort().catch(() => undefined)
            off()
            resolve()
          },
          { once: true }
        )
      })
      await active.send({ prompt })
      await finished

      if (req.signal.aborted) {
        failed = true
        text = 'Detenido.'
      } else if (translator.error) {
        failed = true
        text = `Error: ${translator.error}`
      } else {
        text = translator.finalText
      }
    } catch (err) {
      failed = true
      text = req.signal.aborted ? 'Detenido.' : `Error: ${(err as Error).message}`
    } finally {
      // Failed and stopped runs may have spent too: read the quota (and the model) in every case.
      if (session) {
        const client = await this.getClient().catch(() => undefined)
        if (client) after = await this.readQuota(client, sink, session).catch(() => undefined)
        usedModel = (await withTimeout(session.rpc.model.getCurrent(), 2000).catch(() => undefined))?.modelId
      }
      await session?.disconnect().catch(() => undefined)
    }
    // The real spend is the change in the allowance (same source before and after);
    // the per-agent estimate only decides how it is split.
    const real =
      before?.usedRequests !== undefined && after?.usedRequests !== undefined && after.usedRequests >= before.usedRequests
        ? after.usedRequests - before.usedRequests
        : undefined
    const premium = real ?? translator.premium
    return {
      text,
      failed,
      tokens: translator.totals(),
      sessionId: session?.sessionId,
      premiumRequests: premium,
      premiumByAgent: splitPremium(translator.premiumByAgent, premium, solo?.info.id ?? BRAIN_ID),
      ...(resumeLost ? { resumeLost } : {}),
      ...(cheap ? { cheapModel: cheap.name } : {}),
      premiumAudit: { model: usedModel, estimate: translator.premium, ...(real !== undefined ? { real } : {}) }
    }
  }

  /** The session's quota, refreshed from the network; undefined when it cannot be read in time. */
  private async sessionQuota(session: CopilotSession, ms: number): Promise<QuotaSnapshot | undefined> {
    try {
      const fresh = await withTimeout(session.rpc.quota.refresh(), ms)
      const snapshot = fresh?.snapshots?.premium_interactions
      if (snapshot && !quotaLogged) {
        quotaLogged = true
        console.info('[copilot cuota]', JSON.stringify(snapshot))
      }
      this.seen(snapshot, 'sesión')
      return snapshot ?? undefined
    } catch {
      return undefined
    }
  }

  /**
   * Reads the premium-request quota and shows it; never fails the run.
   * The session's refreshed quota is fresh; the account one may be cached by the CLI.
   */
  private async readQuota(client: CopilotClient, sink: RunSink, session?: CopilotSession): Promise<QuotaSnapshot | undefined> {
    let snapshot: QuotaSnapshot | undefined = session ? await this.sessionQuota(session, QUOTA_TIMEOUT_MS) : undefined
    if (!snapshot) {
      try {
        const result = await withTimeout(client.rpc.account.getQuota({}), QUOTA_TIMEOUT_MS)
        snapshot = result?.quotaSnapshots?.premium_interactions ?? undefined
        if (snapshot && !quotaLogged) {
          quotaLogged = true
          console.info('[copilot cuota cuenta]', JSON.stringify(snapshot))
        }
        this.seen(snapshot, 'cuenta')
        // Not the same source as the reading before the run: do not use it for the spend.
        if (snapshot) {
          const { limits, available } = quotaToLimit(snapshot)
          sink.limits(limits, available, 'Copilot')
        }
        return undefined
      } catch {
        // Experimental call; the panel keeps the last values.
        return undefined
      }
    }
    const { limits, available } = quotaToLimit(snapshot)
    sink.limits(limits, available, 'Copilot')
    return snapshot
  }

  async dispose(): Promise<void> {
    const client = await this.client?.catch(() => undefined)
    this.client = undefined
    await client?.stop().catch(() => undefined)
  }
}
