import type { TasksSnapshot } from './tasks'

export const BRAIN_ID = 'cerebro'
/** Agent id of background jobs the user launched with `!command`. */
export const USER_JOB_ID = 'usuario'

/** A model that costs no premium request (Copilot multiplier 0). */
export interface FreeModel {
  id: string
  name: string
}

export type AgentState = 'idle' | 'thinking' | 'working' | 'asking' | 'done' | 'error'

export interface SpriteSpec {
  hair: string
  shirt: string
  skin: string
}

/** What the UI needs to draw one person in the office. */
export interface AgentInfo {
  id: string
  name: string
  role: string
  description: string
  sprite: SpriteSpec
  /** Room of the office the agent sits in (agent.md `zona`). */
  zone: string
  /** Switched off by the user (config.json `disabledAgents`): the brain cannot use it. */
  disabled?: boolean
}

export interface ThoughtEvent {
  agentId: string
  state: AgentState
  /** Short bubble text (already truncated). Empty string clears the bubble. */
  text: string
  ts: number
}

export interface PermissionRequest {
  id: string
  agentId: string
  toolName: string
  summary: string
  /** Rule that "Permitir siempre" would save, ready to edit. */
  suggestion?: PermissionRule
}

/**
 * How much runs without asking: `preguntar` (only what is free already),
 * `ediciones` (file tools anywhere), `automatico` (safe commands and writes in
 * the agent's repos), `todo` (everything). Denials always win.
 */
export type PermissionMode = 'preguntar' | 'ediciones' | 'automatico' | 'todo'

export const PERMISSION_MODES: Record<PermissionMode, string> = {
  preguntar: 'Preguntar',
  ediciones: 'Aceptar ediciones',
  automatico: 'Automático',
  todo: 'Permitir todo'
}

/** A remembered answer to a permission prompt. */
export interface PermissionRule {
  /** Tool name (`Bash`, `Write`, `mcp__srv__tool`) or a whole MCP server (`mcp__srv`). */
  tool: string
  /** Commands: prefix (`npm test`). File tools: a folder. Missing: the whole tool. */
  pattern?: string
  /** Agent id; missing: every agent and the brain. */
  agent?: string
}

/** config.json `permissions`. */
export interface PermissionSettings {
  mode: PermissionMode
  allow: PermissionRule[]
  deny: PermissionRule[]
}

/** The user's answer in the permission modal. */
export type PermissionAnswer =
  | { allow: false }
  | { allow: true; remember?: 'conversation' | { rule: PermissionRule } }

export interface ChatMessage {
  role: 'user' | 'brain'
  text: string
  files?: string[]
  error?: boolean
  /** Small remark shown above an answer (e.g. it was resumed from a summary). */
  note?: string
  ts: number
}

/** One saved conversation, as listed in the history. */
export interface ConversationMeta {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  /** Messages in it. */
  count: number
}

/**
 * How an old conversation continues: `full` resumes the provider session
 * (the whole history is read again), `summary` starts a new session with the
 * last visible messages only (cheaper).
 */
export type ResumeMode = 'full' | 'summary'

/** The conversation the brain continues. */
export interface ConversationState {
  id: string
  /** Set while the next message will resume a conversation opened from the history. */
  resume?: {
    /** What the app would pick by itself. */
    auto: ResumeMode
    /** What the user picked instead, if anything. */
    forced?: ResumeMode
    /** Full resume is possible (there is a session for the current provider). */
    canFull: boolean
    /** Rough size of the history, in tokens. */
    tokens: number
  }
}

export interface IncomingFile {
  name: string
  /** Absolute path on disk when the file was dragged from the OS. */
  path?: string
  /** Raw bytes when there is no path (pasted image). */
  data?: ArrayBuffer
}

export type ProviderId = 'claude' | 'copilot'

export const PROVIDERS: Record<ProviderId, string> = {
  claude: 'Claude',
  copilot: 'GitHub Copilot'
}

export type SkinId = 'clasica' | 'ing'

/** Looks of the app, chosen in Ajustes or config.json `skin`. */
export const SKINS: Record<SkinId, string> = {
  clasica: 'Clásica',
  ing: 'ING'
}

/** Sound of the Windows notifications: the system one, none, or the user's own file. */
export type NotificationSound = 'sistema' | 'ninguno' | 'personalizado'

/** config.json `notifications`: warn when the brain waits for the user or finishes. */
export interface NotificationSettings {
  enabled: boolean
  sound: NotificationSound
}

/** config.json `jobs`: long commands that run in the background instead of blocking the brain. */
export interface JobSettings {
  /** Regexes (case-insensitive): a Bash command matching one is sent to run_background. */
  patterns: string[]
  /** When a job ends, send its result to the brain on its own. */
  autoContinue: boolean
  /** Minutes before a job is killed. */
  timeoutMin: number
}

export type JobStatus = 'running' | 'ok' | 'failed' | 'stopped'

/** A long command running outside the brain's turn. */
export interface JobInfo {
  id: string
  conversationId: string
  /** Agent that launched it. */
  agentId: string
  command: string
  /** Short name shown in the chip (e.g. "mvn test"). */
  label: string
  cwd: string
  status: JobStatus
  startedAt: number
  endedAt?: number
  /** Last lines of output (live while running). */
  tail: string
  /** Short result for the brain, once finished. */
  summary?: string
  /** A few words about the result, e.g. "3 de 120 tests fallan". */
  headline?: string
  /** Full output on disk. */
  logFile: string
  /** Short result on disk, written when the job ends; the brain reads it. */
  summaryFile: string
  autoContinue: boolean
  /** Its result was already handed to the brain. */
  consumed: boolean
  /** 'bucle' = a loop started from the chat (no command line). */
  kind?: 'comando' | 'bucle'
  /** Live rounds and cost of a loop job. */
  loop?: LoopProgress
}

/** Whether the chosen provider can run, and what to do if not. */
export interface ProviderAuth {
  provider: ProviderId
  ready: boolean
  /** Human sentence: who is signed in, or how to sign in. */
  detail: string
}

/** A code repository agents may work in, as shown in Ajustes. */
export interface RepoStatus {
  name: string
  path: string
  /** Read and write (true) or read only (false). */
  write: boolean
  /** The folder exists on this computer. */
  exists: boolean
}

export interface AppStatus {
  hasApiKey: boolean
  busy: boolean
  provider: ProviderId
  skin: SkinId
  notifications: NotificationSettings
  permissions: PermissionSettings
  jobs: JobSettings
  /** File name of the custom notification sound, if one was chosen. */
  customSound?: string
  homeDir: string
  workspaceDir: string
  agentsDir: string
  automationsDir: string
  /** Problems found while reading config.json, mcp.json or agent files. */
  problems: string[]
  repos: RepoStatus[]
  conversation: ConversationState
}

export interface TokenCount {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface UsageDay {
  /** Local day, YYYY-MM-DD. */
  date: string
  runs: number
  /** Estimated cost at list prices; not a bill. */
  costUsd: number
  /** Copilot premium requests spent (provider "copilot" only). */
  premiumRequests?: number
  /** Premium requests by agent id; an estimate that adds up to `premiumRequests`. */
  premiumByAgent?: Record<string, number>
  /** Rise of the account's premium count seen that day (Copilot quota readings): the real figure. */
  premiumMeasured?: number
  /** Tokens per agent id (the brain included). */
  agents: Record<string, TokenCount>
}

/** One plan limit window, as the provider account reports it. */
export interface UsageLimit {
  id: string
  label: string
  /** 0–100 */
  percent: number
  resetsAt?: number
  /** The provider gave no usable reset date; `resetsAt` is worked out (e.g. next 1st of the month). */
  resetEstimated?: boolean
  /** Counted limits (Copilot premium requests): used and allowed this cycle. The bar is worked out from these. */
  used?: number
  total?: number
}

export interface UsageSnapshot {
  /** Oldest first; days without activity are absent. */
  days: UsageDay[]
  limits: UsageLimit[]
  /** When the limits were last read. */
  limitsAt?: number
  /** False when the account has no plan limits (API key). Undefined until first read. */
  limitsAvailable?: boolean
  plan?: string
  /** Provider the limits were read from. */
  limitsProvider?: ProviderId
  /** Last Copilot runs: estimated against measured premium requests, newest first. */
  premiumAudit?: PremiumAudit[]
}

/** What one Copilot run spent, as estimated and as the quota measured it. */
export interface PremiumAudit {
  ts: number
  source: 'chat' | 'automatización'
  model?: string
  /** Model multiplier of the billed calls. */
  estimate: number
  /** Change in the quota around the run; undefined when it could not be read. */
  real?: number
  failed?: boolean
}

/** Thought ids of automation robots in the office: `auto:<id>`. */
export const AUTOMATION_PREFIX = 'auto:'

export function robotId(automationId: string): string {
  return `${AUTOMATION_PREFIX}${automationId}`
}

/** What started an automation run. */
export type AutomationTrigger = 'intervalo' | 'manual' | 'arranque' | 'archivos' | 'agente'

export interface AutomationStepInfo {
  kind: 'comando' | 'agente'
  name: string
  /** Command line, or the agent's task. */
  detail: string
  /** Repo or folder a command runs in; agent id for agent steps. */
  where: string
}

/** One automation, as the UI shows it. */
export interface AutomationInfo {
  id: string
  name: string
  description: string
  /** Human-readable triggers ("cada 30 min", "al arrancar"…). */
  triggers: string[]
  steps: AutomationStepInfo[]
  /** Tools agent steps may use without asking. */
  allow: string[]
  onFailure: 'parar' | 'seguir'
  /** Body color of the robot. */
  color: string
  enabled: boolean
  /** The file changed since the user approved it (or it was never approved). */
  needsApproval: boolean
  running: boolean
  lastRun?: { ts: number; ok: boolean; ms: number }
  nextRunAt?: number
  /** Folder of its automation.md. */
  dir: string
  /** Present when it is a `bucle:` instead of plain steps. */
  loop?: LoopInfo
}

/** Live progress of a running loop. */
export interface LoopProgress {
  /** Rounds done so far (all tasks together). */
  round: number
  maxRounds: number
  /** USD (Claude) or premium requests (Copilot) spent so far. */
  cost: number
  tasksDone: number
  tasksTotal: number
}

export interface LoopInfo {
  goal: string
  maxRounds: number
  maxCost?: number
  parallel: number
  /** State file, relative to the workspace. */
  stateFile: string
  /** One line: who, where, until what, how it is checked, caps. */
  summary: string
  progress?: LoopProgress
}

/** Why a loop handed something to the user. */
export type InboxReason = 'max-vueltas' | 'max-coste' | 'conflicto' | 'error' | 'detenido'

export const INBOX_REASONS: Record<InboxReason, string> = {
  'max-vueltas': 'se acabaron las vueltas',
  'max-coste': 'se llegó al coste máximo',
  conflicto: 'el cambio choca con otro',
  error: 'error',
  detenido: 'detenido'
}

/** Something a loop could not finish: waits in «Pendiente de ti». */
export interface InboxItem {
  id: string
  /** Automation id, or `chat-<n>` for a loop started from the chat. */
  loopId: string
  loopName: string
  task: string
  reason: InboxReason
  /** Last failure or judge's reason (truncated). */
  detail: string
  /** Absolute path of the state file. */
  statePath?: string
  /** Absolute path of a patch that could not be applied. */
  patchPath?: string
  ts: number
}

/** A loop the brain wants to start from the chat; the user confirms it (and may lower the caps). */
export interface LoopRequest {
  id: string
  goal: string
  agent: string
  judge?: string
  command?: string
  repo?: string
  maxRounds: number
  maxCost?: number
  summary: string
}

export interface LoopDecision {
  ok: boolean
  maxRounds?: number
  maxCost?: number
}

export interface AutomationStepResult {
  name: string
  kind: 'comando' | 'agente' | 'descubrir' | 'vuelta' | 'cierre'
  ok: boolean
  /** Output (truncated). */
  output: string
  ms: number
}

export interface AutomationRun {
  automationId: string
  trigger: AutomationTrigger
  /** e.g. agent id for an "agente" trigger, or changed file. */
  detail?: string
  startedAt: number
  endedAt: number
  ok: boolean
  /** Why it did not run or stopped early (not approved, stopped…). */
  note?: string
  steps: AutomationStepResult[]
}

export interface BrainApi {
  getAutomations(): Promise<AutomationInfo[]>
  onAutomations(cb: (list: AutomationInfo[]) => void): () => void
  /** Last runs of one automation, newest first. */
  getAutomationRuns(id: string): Promise<AutomationRun[]>
  onAutomationRun(cb: (run: AutomationRun) => void): () => void
  /** Approves the automation as it is written now and switches it on. */
  approveAutomation(id: string): Promise<void>
  setAutomationEnabled(id: string, enabled: boolean): Promise<void>
  runAutomation(id: string): Promise<void>
  stopAutomation(id: string): Promise<void>
  /** «Pendiente de ti»: what loops could not finish, newest first. */
  getInbox(): Promise<InboxItem[]>
  onInbox(cb: (items: InboxItem[]) => void): () => void
  dismissInbox(id: string): Promise<void>
  /** Opens the item's state file or its patch with the system app. */
  openInboxItem(id: string, what: 'estado' | 'parche'): Promise<void>
  /** The brain wants to start a loop; answer with decideLoop. */
  onLoopRequest(cb: (req: LoopRequest) => void): () => void
  /** A loop request was answered or dropped. */
  onLoopResolved(cb: (id: string) => void): () => void
  decideLoop(id: string, decision: LoopDecision): Promise<void>
  getUsage(): Promise<UsageSnapshot>
  /** Reads the plan limits again without spending anything (Copilot); resolves with the new snapshot. */
  refreshUsage(): Promise<UsageSnapshot>
  onUsage(cb: (usage: UsageSnapshot) => void): () => void
  getAgents(): Promise<AgentInfo[]>
  getHistory(): Promise<ChatMessage[]>
  getStatus(): Promise<AppStatus>
  /** `jobs`: finished background jobs whose results go with the message (by file path, not inline). */
  send(prompt: string, files: IncomingFile[], jobs?: string[]): Promise<void>
  stop(): Promise<void>
  newConversation(): Promise<void>
  setApiKey(key: string): Promise<void>
  /** Switches provider (saved in config.json); starts a new conversation. */
  setProvider(provider: ProviderId): Promise<void>
  setSkin(skin: SkinId): Promise<void>
  /** Checks sign-in for the current provider (may take a few seconds). */
  checkProvider(): Promise<ProviderAuth>
  /** Asks for a folder and adds it as a read-only repo; resolves with its name, or undefined if cancelled. */
  addRepo(): Promise<string | undefined>
  setRepoAccess(name: string, write: boolean): Promise<void>
  removeRepo(name: string): Promise<void>
  /** Saved conversations, newest first; `query` searches titles and messages. */
  listConversations(query?: string): Promise<ConversationMeta[]>
  /** Makes a saved conversation the active one and resolves with its messages. Costs no tokens. */
  openConversation(id: string): Promise<ChatMessage[]>
  renameConversation(id: string, title: string): Promise<void>
  deleteConversation(id: string): Promise<void>
  /** Overrides how the next message resumes an old conversation; undefined = automatic. */
  setResumeMode(mode: ResumeMode | undefined): Promise<void>
  /** Switches an agent on or off (saved in config.json `disabledAgents`). */
  setAgentEnabled(id: string, enabled: boolean): Promise<void>
  respondPermission(id: string, answer: PermissionAnswer): Promise<void>
  /** Saves config.json `permissions.mode`. */
  setPermissionMode(mode: PermissionMode): Promise<void>
  addPermissionRule(kind: 'allow' | 'deny', rule: PermissionRule): Promise<void>
  removePermissionRule(kind: 'allow' | 'deny', index: number): Promise<void>
  /** A prompt was answered without the modal (e.g. a new rule covers it). */
  onPermissionResolved(cb: (id: string) => void): () => void
  openPath(path: string): Promise<void>
  pathForFile(file: File): string
  onAgents(cb: (agents: AgentInfo[]) => void): () => void
  onStatus(cb: (status: AppStatus) => void): () => void
  /** The conversation was reset from the main process (e.g. provider switch). */
  onReset(cb: () => void): () => void
  onThought(cb: (t: ThoughtEvent) => void): () => void
  onDelta(cb: (text: string) => void): () => void
  onMessage(cb: (m: ChatMessage) => void): () => void
  onBusy(cb: (busy: boolean) => void): () => void
  onPermission(cb: (p: PermissionRequest) => void): () => void
  /** Saves config.json `notifications`. */
  setNotifications(settings: NotificationSettings): Promise<void>
  /** Asks for a sound file and makes it the notification sound; resolves with its name, or undefined if cancelled. */
  pickNotificationSound(): Promise<string | undefined>
  /** Shows a sample notification, even with the window in front. */
  testNotification(): Promise<void>
  /** Number on the taskbar icon (PNG data URL), or null to remove it. */
  setBadge(dataUrl: string | null, count: number): Promise<void>
  /** Bytes of the custom sound to play with a notification. */
  onNotifySound(cb: (bytes: Uint8Array) => void): () => void
  /** Background jobs of the active conversation. */
  listJobs(): Promise<JobInfo[]>
  stopJob(id: string): Promise<void>
  /** Hides a finished job from the bar. */
  dismissJob(id: string): Promise<void>
  setJobAuto(id: string, auto: boolean): Promise<void>
  openJobLog(id: string): Promise<void>
  /** Saves config.json `jobs`. */
  setJobSettings(settings: JobSettings): Promise<void>
  onJob(cb: (job: JobInfo) => void): () => void
  /** A job left the bar (dismissed). */
  onJobRemoved(cb: (id: string) => void): () => void
  /** Hand-timed tasks: the running one and the history. */
  getTasks(): Promise<TasksSnapshot>
  /** Starts a task (a running one is stopped first). */
  startTask(name: string): Promise<void>
  stopTask(): Promise<void>
  pauseTask(): Promise<void>
  resumeTask(): Promise<void>
  renameTask(id: string, name: string): Promise<void>
  removeTask(id: string): Promise<void>
  onTasks(cb: (tasks: TasksSnapshot) => void): () => void
  /** Runs a command typed as `!command` in the background, without the brain. `repo` = configured repo name. */
  runJob(command: string, repo?: string): Promise<void>
  /** The model job results are read with at no premium cost, if the provider has one. */
  getFreeModel(): Promise<FreeModel | undefined>
}
