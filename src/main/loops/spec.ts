import { DEFAULT_AGENT_TIMEOUT_S, DEFAULT_COMMAND_TIMEOUT_S, timeout, workspaceFolder } from '../automations/fields'

/**
 * A loop: an agent works towards a goal, round after round, until a check it
 * does not control says it is done (a command that exits 0 and/or a judge
 * agent), or a cap (rounds, cost) is reached. State lives in a file, not in
 * the agent's context. Loops never commit: changes stay uncommitted in the
 * working tree of the repo, on whatever branch it is.
 */

export interface LoopAgentRef {
  agent: string
  /** Model tier or id for this role only. */
  model?: string
  timeoutMs: number
}

export interface LoopDiscover extends LoopAgentRef {
  /** Task for the explorer; it answers with a ```tareas block. */
  task: string
  maxTasks: number
}

export interface LoopVerify {
  /** Exit code 0 = the goal holds (when present it must pass). */
  command?: string
  commandTimeoutMs: number
  /** Agent that answers HECHO or SEGUIR: <motivo>; never the doer. */
  judge?: LoopAgentRef
}

export interface LoopSpec {
  /** Checkable stop condition, in words. */
  goal: string
  /** Name of a config.json repo to work in. */
  repo?: string
  /** Folder inside the workspace to work in (relative). */
  folder?: string
  discover?: LoopDiscover
  doer: LoopAgentRef
  verify: LoopVerify
  /** Tasks worked at the same time; >1 = one git worktree per task. */
  parallel: number
  /** Command run in each new worktree before work starts (npm ci…). */
  prepare?: string
  maxRounds: number
  /** USD (Claude) or premium requests (Copilot) for the whole run. */
  maxCost?: number
  /** State file, relative to the workspace. */
  stateFile: string
}

export interface LoopParseContext {
  agentIds: ReadonlySet<string>
  repoNames: ReadonlySet<string>
}

export const DEFAULT_MAX_ROUNDS = 5
export const MAX_ROUNDS = 50
export const MAX_PARALLEL = 4
export const DEFAULT_MAX_TASKS = 5
export const MAX_TASKS = 20

function obj(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`"${field}" debe ser un bloque con campos`)
  return value as Record<string, unknown>
}

function intIn(value: unknown, min: number, max: number, fallback: number, field: string): number {
  if (value === undefined || value === null) return fallback
  const n = Number(value)
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`"${field}" debe ser un número entero entre ${min} y ${max}`)
  return n
}

/** `agente: dev` or `{ agente: dev, modelo: rapido, timeout: 600 }` (also a bare string). */
function agentRef(value: unknown, field: string, ctx: LoopParseContext): LoopAgentRef {
  const raw = typeof value === 'string' ? { agente: value } : obj(value, field)
  const agent = String(raw.agente ?? '').trim()
  if (!agent) throw new Error(`"${field}": falta "agente"`)
  if (!ctx.agentIds.has(agent)) throw new Error(`"${field}": no existe el agente "${agent}"`)
  const ref: LoopAgentRef = { agent, timeoutMs: timeout(raw.timeout, DEFAULT_AGENT_TIMEOUT_S, `${field}.timeout`) }
  if (typeof raw.modelo === 'string' && raw.modelo.trim()) ref.model = raw.modelo.trim()
  return ref
}

/** Parses a `bucle:` block. `id` names the default state file. Throws with a readable reason. */
export function parseLoop(value: unknown, id: string, ctx: LoopParseContext): LoopSpec {
  const raw = obj(value, 'bucle')
  const goal = String(raw.objetivo ?? '').trim()
  if (!goal) throw new Error('"bucle.objetivo": di qué tiene que cumplirse para terminar')

  let repo: string | undefined
  let folder: string | undefined
  if (raw.repo !== undefined && raw.carpeta !== undefined) throw new Error('"bucle": usa "repo" o "carpeta", no los dos')
  if (raw.repo !== undefined) {
    repo = String(raw.repo).trim()
    if (!ctx.repoNames.has(repo)) throw new Error(`"bucle.repo": el repo "${repo}" no está en config.json`)
  } else if (raw.carpeta !== undefined) {
    folder = workspaceFolder(String(raw.carpeta), 'bucle.carpeta')
  }

  if (raw.hacer === undefined) throw new Error('"bucle.hacer": falta el agente que hace el trabajo')
  const doer = agentRef(raw.hacer, 'bucle.hacer', ctx)

  const verifyRaw = raw.verificar === undefined ? {} : obj(raw.verificar, 'bucle.verificar')
  const verify: LoopVerify = {
    commandTimeoutMs: timeout(verifyRaw.timeout, DEFAULT_COMMAND_TIMEOUT_S, 'bucle.verificar.timeout')
  }
  if (verifyRaw.comando !== undefined) {
    const command = String(verifyRaw.comando).trim()
    if (!command) throw new Error('"bucle.verificar.comando" está vacío')
    verify.command = command
  }
  if (verifyRaw.juez !== undefined) {
    verify.judge = agentRef(verifyRaw.juez, 'bucle.verificar.juez', ctx)
    if (verify.judge.agent === doer.agent) {
      throw new Error('"bucle.verificar.juez": el juez debe ser otro agente; nadie corrige su propio trabajo')
    }
  }
  if (!verify.command && !verify.judge) {
    throw new Error('"bucle.verificar": pon un "comando" (código 0 = hecho), un "juez" o los dos')
  }

  let discover: LoopDiscover | undefined
  if (raw.descubrir !== undefined) {
    const d = obj(raw.descubrir, 'bucle.descubrir')
    const ref = agentRef(d, 'bucle.descubrir', ctx)
    const task = String(d.encargo ?? '').trim()
    if (!task) throw new Error('"bucle.descubrir.encargo": di qué debe buscar')
    discover = { ...ref, task, maxTasks: intIn(d['max-tareas'], 1, MAX_TASKS, DEFAULT_MAX_TASKS, 'bucle.descubrir.max-tareas') }
  }

  const parallel = intIn(raw.paralelo, 1, MAX_PARALLEL, 1, 'bucle.paralelo')
  if (parallel > 1 && !repo) throw new Error('"bucle.paralelo" mayor que 1 necesita "repo" (cada tarea trabaja en su worktree de git)')

  let prepare: string | undefined
  if (raw.preparar !== undefined) {
    prepare = String(raw.preparar).trim()
    if (!prepare) throw new Error('"bucle.preparar" está vacío')
    if (parallel === 1) throw new Error('"bucle.preparar" solo sirve con "paralelo" mayor que 1 (prepara cada worktree)')
  }

  const maxRounds = intIn(raw['max-vueltas'], 1, MAX_ROUNDS, DEFAULT_MAX_ROUNDS, 'bucle.max-vueltas')
  let maxCost: number | undefined
  if (raw['max-coste'] !== undefined && raw['max-coste'] !== null) {
    maxCost = Number(String(raw['max-coste']).replace(',', '.'))
    if (!Number.isFinite(maxCost) || maxCost <= 0) throw new Error('"bucle.max-coste" debe ser un número mayor que 0')
  }

  const stateFile =
    raw.estado !== undefined ? workspaceFolder(String(raw.estado), 'bucle.estado') : `output/bucles/${id}.md`

  const spec: LoopSpec = { goal, doer, verify, parallel, maxRounds, stateFile }
  if (repo) spec.repo = repo
  if (folder) spec.folder = folder
  if (discover) spec.discover = discover
  if (maxCost !== undefined) spec.maxCost = maxCost
  if (prepare) spec.prepare = prepare
  return spec
}

/** Short description for the UI. */
export function loopSummary(spec: LoopSpec): string {
  const where = spec.repo ? `repo ${spec.repo}` : spec.folder ? `workspace/${spec.folder}` : 'workspace'
  const check = [spec.verify.command && `\`${spec.verify.command}\``, spec.verify.judge && `juez ${spec.verify.judge.agent}`]
    .filter(Boolean)
    .join(' + ')
  const caps = [`máx. ${spec.maxRounds} vueltas`, spec.maxCost !== undefined && `máx. coste ${spec.maxCost}`]
    .filter(Boolean)
    .join(', ')
  return `${spec.doer.agent} en ${where} hasta: ${spec.goal}. Verifica: ${check}. ${caps}.`
}
