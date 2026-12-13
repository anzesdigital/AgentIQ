import type { FreeModel, ProviderAuth, ProviderId, TokenCount, UsageLimit } from '@shared/types'
import type { AppConfig } from '../../config'
import type { McpCatalog } from '../../mcp'
import type { AgentRecord } from '../registry'

export interface RunRequest {
  /** User prompt, attachments already listed. */
  prompt: string
  /** The turn only hands over a job result: use a model that costs no premium request, if there is one. */
  cheap?: boolean
  /** Brain prompt with roster, memory and delegation text filled in. */
  systemPrompt: string
  agents: AgentRecord[]
  mcp: McpCatalog
  config: AppConfig
  workspaceDir: string
  /** Provider session to continue, if any. */
  resumeId?: string
  /**
   * Last messages of the conversation (resume.ts summaryPreamble). Put in front
   * of the prompt when there is no `resumeId`, or when resuming it fails.
   */
  history?: string
  signal: AbortSignal
}

/** Runs one agent on its own, without the brain (automation steps). */
export interface AgentRunRequest {
  agent: AgentRecord
  /** The task for the agent. */
  prompt: string
  mcp: McpCatalog
  config: AppConfig
  workspaceDir: string
  signal: AbortSignal
}

/**
 * What a provider reports while it runs. Tool names are canonical
 * (Read, Write, Bash, mcp__srv__tool…) whatever the provider calls them.
 */
/** Message for the agent when a tool call is not allowed. */
export function denialMessage(result: boolean | string): string {
  return typeof result === 'string' ? result : 'El usuario no autorizó esta acción.'
}

export interface RunSink {
  sessionId(id: string): void
  /** Brain's answer so far (whole text, not a chunk). */
  textDelta(text: string): void
  /** Something an agent said while working. */
  agentText(agentId: string, text: string): void
  toolStart(agentId: string, tool: string, input: Record<string, unknown>): void
  delegationStart(callId: string, agentId: string, task: string): void
  delegationEnd(callId: string, ok: boolean): void
  limits(limits: UsageLimit[], available: boolean, plan?: string): void
  /**
   * Applies the permission policy and asks the user when needed.
   * true = go ahead; false = the user said no; a string = refused, with the reason for the agent.
   */
  authorize(agentId: string, tool: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<boolean | string>
  /** Called before the brain hands a job to an agent; the job waits for it (automations). */
  beforeDelegation?(agentId: string): Promise<void>
  /** Starts a background command (run_background); resolves with the text for the agent. Absent = no background jobs. */
  startJob?(agentId: string, job: { command: string; cwd?: string; label?: string }): Promise<string>
  /** State of a background job, for the agent. */
  jobStatus?(id: string): string
  /** A Bash command that must go to run_background instead. */
  isLongCommand?(command: string): boolean
  /**
   * The brain asks to start a loop (start_loop). The user confirms it; resolves
   * with the text for the brain right after it starts (it runs in the background).
   */
  startLoop?(args: StartLoopArgs, signal?: AbortSignal): Promise<string>
}

/** start_loop arguments (same names for every provider). */
export interface StartLoopArgs {
  objetivo: string
  agente: string
  juez?: string
  comando?: string
  repo?: string
  carpeta?: string
  max_vueltas?: number
  max_coste?: number
}

export const START_LOOP_DESCRIPTION =
  'Lanza un bucle: un agente trabaja vuelta tras vuelta hasta que se cumple un objetivo comprobable ' +
  '(un comando que termina sin errores y/o un agente juez distinto que responde HECHO), o hasta llegar al máximo de vueltas o de coste. ' +
  'Úsalo cuando el usuario quiera algo «hasta que…» (hasta que pasen los tests, hasta que compile…). ' +
  'El usuario confirma antes de que empiece. Corre en segundo plano: tras lanzarlo NO esperes ni consultes, termina tu respuesta diciendo qué has lanzado. ' +
  'Los cambios se quedan sin commitear.'

/** Zod shape of start_loop's input (zod passed in so this file stays free of runtime deps). */
export function startLoopShape(z: typeof import('zod').z) {
  return {
    objetivo: z.string().describe('Condición comprobable que debe cumplirse, p. ej. "npm test pasa en api y no hay errores de lint".'),
    agente: z.string().describe('Id del agente que hace el trabajo.'),
    juez: z.string().optional().describe('Id de otro agente que comprueba si se cumple (nunca el mismo que hace el trabajo).'),
    comando: z.string().optional().describe('Comando de verificación: código 0 = cumplido. Pon comando, juez o los dos.'),
    repo: z.string().optional().describe('Nombre del repo de config.json donde trabajar.'),
    carpeta: z.string().optional().describe('Carpeta dentro del directorio de trabajo, si no es un repo.'),
    max_vueltas: z.number().int().optional().describe('Máximo de vueltas (por defecto 5).'),
    max_coste: z.number().optional().describe('Coste máximo (USD con Claude, premium requests con Copilot).')
  }
}

export interface RunResult {
  text: string
  failed: boolean
  /** Tokens per agent id (the brain included). */
  tokens: Record<string, TokenCount>
  sessionId?: string
  /** Running cost of the whole session (Claude). */
  sessionCostUsd?: number
  /** Premium requests spent by this run (Copilot). */
  premiumRequests?: number
  /** The same premium requests split by agent (an estimate by model multiplier). */
  premiumByAgent?: Record<string, number>
  /** `resumeId` could not be resumed, so the run started fresh with `history`. */
  resumeLost?: boolean
  /** Name of the no-cost model used for a `cheap` run. */
  cheapModel?: string
  /** Copilot: estimated and measured premium requests of this run. */
  premiumAudit?: { model?: string; estimate: number; real?: number }
}

export interface BrainProvider {
  readonly id: ProviderId
  /** Fills {{DELEGATION}} in brain.md: how to hand work to an agent and which model to ask for. */
  delegationText(config: AppConfig): string
  run(req: RunRequest, sink: RunSink): Promise<RunResult>
  /** Runs `req.agent` as the main session: its prompt, tools, MCP servers and model; no delegation. */
  runAgent(req: AgentRunRequest, sink: RunSink): Promise<RunResult>
  auth(): Promise<ProviderAuth>
  dispose?(): Promise<void>
  /** Reads the plan limits outside a run, at no cost (Copilot); undefined when it cannot. */
  readLimits?(): Promise<{ limits: UsageLimit[]; available: boolean; plan?: string } | undefined>
  /** A model that costs no premium request, for `cheap` runs (Copilot). */
  freeModel?(config: AppConfig): Promise<FreeModel | undefined>
}
