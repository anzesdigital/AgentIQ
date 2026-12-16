import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { AutomationStepResult, InboxItem, InboxReason, LoopProgress } from '@shared/types'
import { isInside } from '../brain/permissions'
import { truncate } from '../brain/thoughts'
import type { Repo } from '../repos'
import { runAgentOnce, runCommand, type RunnerDeps, type UnattendedPolicy } from '../automations/runner'
import type { LoopSpec } from './spec'
import { clip, LoopState } from './state'
import { applyPatch, createWorktree, isGitRepo, removeWorktree, worktreePatch, type Worktree } from './worktree'

export interface LoopDeps extends RunnerDeps {
  /** Where task worktrees are created (outside every repo). */
  worktreesDir: string
  /** «Pendiente de ti». */
  inbox?: { add(item: Omit<InboxItem, 'id' | 'ts'>): Promise<unknown> }
  now?: () => number
}

/** Who runs the loop: an automation, or the chat. */
export interface LoopOwner {
  id: string
  name: string
  /** Extra tools the agents may use unattended (`permitir`). */
  allow: readonly string[]
}

export interface LoopOutcome {
  ok: boolean
  steps: AutomationStepResult[]
  note?: string
  progress: LoopProgress
  /** Tasks handed to the inbox. */
  pending: number
  /** Short result for the chat / a notification. */
  summary: string
}

/** Commands that would commit, push or move the branch: loops leave changes uncommitted. */
const GIT_FORBIDDEN =
  /\bgit(?:\s+(?:-[cC]\s+\S+|--?[\w-]+(?:=\S+)?))*\s+(commit|push|checkout|switch|reset|rebase|merge|stash|cherry-pick|revert|branch\s+-[dDmM]|tag)\b/i

export function gitGuard(tool: string, input: Record<string, unknown>): string | undefined {
  if (tool !== 'Bash' && tool !== 'PowerShell') return undefined
  const command = String(input.command ?? '')
  if (GIT_FORBIDDEN.test(command)) {
    return 'En un bucle no se hacen commits, push ni cambios de rama: los cambios se quedan sin commitear para que los revise el usuario.'
  }
  return undefined
}

/** ```tareas block (or a plain list) -> tasks. */
export function parseTasks(text: string, max: number): string[] {
  const block = /```\s*tareas\s*\n([\s\S]*?)```/i.exec(text)
  const source = block ? block[1] : text
  const lines = source
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => (block ? l.length > 0 : /^([-*]|\d+[.)])\s+/.test(l)))
    .map((l) => l.replace(/^([-*]|\d+[.)])\s+/, '').trim())
    .filter(Boolean)
  return [...new Set(lines)].slice(0, max)
}

/** First line of a judge's answer: HECHO or SEGUIR: <motivo>. Anything else counts as SEGUIR. */
export function parseVerdict(text: string): { done: boolean; reason: string } {
  for (const line of text.split('\n')) {
    const m = /^[\s>*_#-]*(HECHO|SEGUIR)\b[\s*_:.\-—]*(.*)$/i.exec(line)
    if (m) return { done: m[1].toUpperCase() === 'HECHO', reason: m[2].trim() }
  }
  return { done: false, reason: clip(text, 400) || 'El juez no respondió HECHO ni SEGUIR.' }
}

/** Folder the loop works in: a configured repo, a workspace folder, or the workspace. */
export function loopCwd(loop: LoopSpec, deps: Pick<RunnerDeps, 'workspaceDir' | 'getConfig'>): string {
  if (loop.repo) {
    const repo = deps.getConfig().repos.find((r) => r.name === loop.repo)
    if (!repo) throw new Error(`El repo "${loop.repo}" ya no está en config.json.`)
    return repo.path
  }
  if (loop.folder) {
    const dir = resolve(deps.workspaceDir, loop.folder)
    if (!isInside(dir, deps.workspaceDir)) throw new Error(`La carpeta ${loop.folder} está fuera del directorio de trabajo.`)
    return dir
  }
  return deps.workspaceDir
}

export function doerPrompt(a: {
  goal: string
  task: string
  cwd: string
  command?: string
  state: string
  lastFailure: string
  round: number
  maxRounds: number
}): string {
  const parts = [
    `Trabajas dentro de un bucle automático (vuelta ${a.round} de ${a.maxRounds}).`,
    `Objetivo que debe cumplirse: ${a.goal}`
  ]
  if (a.task !== a.goal) parts.push(`Tu tarea en este bucle: ${a.task}`)
  parts.push(
    `Carpeta de trabajo: ${a.cwd}. Trabaja solo ahí, con rutas completas.`,
    a.command
      ? `Cuando termines se ejecutará \`${a.command}\` en esa carpeta: el objetivo se da por cumplido solo si termina sin errores.`
      : 'Cuando termines, otro agente comprobará si el objetivo se cumple.',
    'Reglas: no hagas commits, ni push, ni cambies de rama (los cambios se quedan sin commitear para que los revise el usuario). ' +
      'Nadie te responde: no hagas preguntas. Haz el cambio más pequeño que acerque el objetivo y no repitas lo que ya falló.',
    'Termina con 2-4 líneas: qué cambiaste y qué crees que queda.'
  )
  if (a.lastFailure) parts.push(`## Por qué no se cumplió en la vuelta anterior\n${clip(a.lastFailure, 2000)}`)
  if (a.state) parts.push(`## Archivo de estado del bucle (lo intentado antes)\n${a.state}`)
  return parts.join('\n\n')
}

export function judgePrompt(a: { goal: string; task: string; cwd: string; did: string; check?: string }): string {
  const parts = [
    'Eres el juez de un bucle automático. Otro agente ha trabajado; tú no lo has hecho y no te toca arreglar nada.',
    `Objetivo: ${a.goal}`
  ]
  if (a.task !== a.goal) parts.push(`Tarea: ${a.task}`)
  parts.push(
    `Carpeta de trabajo: ${a.cwd}. Lee los archivos que necesites para comprobarlo; no te fíes solo de lo que dice el agente: «hecho» es una afirmación, no una prueba.`,
    `## Lo que dice el agente\n${clip(a.did, 2000)}`
  )
  if (a.check) parts.push(`## Salida de la verificación (pasó)\n${clip(a.check, 1500)}`)
  parts.push(
    'Responde en la primera línea exactamente `HECHO` si el objetivo se cumple, o `SEGUIR: <qué falta, concreto>` si no. Nada más que esa línea y, si quieres, una segunda con el detalle.'
  )
  return parts.join('\n\n')
}

function discoverPrompt(goal: string, task: string, max: number, state: string): string {
  const parts = [
    'Eres el explorador de un bucle automático: encuentras trabajo, no lo haces.',
    `Objetivo general: ${goal}`,
    `Encargo: ${task}`,
    `Responde con un bloque \`\`\`tareas con una tarea por línea (como mucho ${max}), cada una concreta e independiente de las demás. Si no hay nada que hacer, deja el bloque vacío. Nadie te responde: no hagas preguntas.`
  ]
  if (state) parts.push(`## Lo que ya se hizo en ejecuciones anteriores\n${state}`)
  return parts.join('\n\n')
}

interface Budget {
  rounds: number
  cost: number
  tasksDone: number
}

interface TaskResult {
  done: boolean
  reason?: InboxReason
  detail: string
}

/**
 * Runs a loop: (discover) -> for each task, rounds of do -> verify -> note,
 * until the check passes or a cap is reached. Never commits; never throws.
 */
export async function runLoop(
  owner: LoopOwner,
  loop: LoopSpec,
  deps: LoopDeps,
  signal: AbortSignal,
  onProgress: (p: LoopProgress) => void = () => undefined
): Promise<LoopOutcome> {
  const now = deps.now ?? Date.now
  const exec = deps.exec ?? runCommand
  const steps: AutomationStepResult[] = []
  const budget: Budget = { rounds: 0, cost: 0, tasksDone: 0 }
  let tasks: string[] = [loop.goal]
  const progress = (): LoopProgress => ({
    round: budget.rounds,
    maxRounds: loop.maxRounds * tasks.length,
    cost: Math.round(budget.cost * 10000) / 10000,
    tasksDone: budget.tasksDone,
    tasksTotal: tasks.length
  })
  const outOfMoney = (): boolean => loop.maxCost !== undefined && budget.cost >= loop.maxCost
  const statePath = resolve(deps.workspaceDir, loop.stateFile)
  const finish = (ok: boolean, summary: string, pending = 0, note?: string): LoopOutcome => {
    const out: LoopOutcome = { ok: ok && !signal.aborted, steps, progress: progress(), pending, summary }
    if (signal.aborted) out.note = 'Detenido.'
    else if (note) out.note = note
    return out
  }

  let baseCwd: string
  try {
    baseCwd = loopCwd(loop, deps)
    if (!isInside(statePath, deps.workspaceDir)) throw new Error('El archivo de estado debe estar dentro del directorio de trabajo.')
    if (loop.parallel > 1 && !(await isGitRepo(baseCwd))) throw new Error(`${baseCwd} no es un repositorio git: "paralelo" necesita git.`)
  } catch (err) {
    const msg = (err as Error).message
    steps.push({ name: 'Preparar', kind: 'cierre', ok: false, output: msg, ms: 0 })
    return finish(false, msg, 0, msg)
  }

  const state = new LoopState(statePath, now)
  await state.begin(owner.name, loop.goal)
  const policy: UnattendedPolicy = { allow: owner.allow, guard: gitGuard, followMode: true }

  // 1. Discover
  if (loop.discover) {
    const d = loop.discover
    const t0 = now()
    deps.progress('Buscando trabajo…')
    const res = await runAgentOnce(
      {
        agent: d.agent,
        model: d.model,
        prompt: discoverPrompt(loop.goal, d.task, d.maxTasks, clip(state.earlier, 3000)),
        timeoutMs: d.timeoutMs,
        thought: `Buscando trabajo: ${d.task}`
      },
      policy,
      deps,
      signal
    )
    budget.cost += res.cost
    tasks = res.ok ? parseTasks(res.output, d.maxTasks) : []
    await state.tasks(tasks)
    steps.push({
      name: 'Descubrir',
      kind: 'descubrir',
      ok: res.ok,
      output: res.ok ? (tasks.length ? tasks.map((t) => `- ${t}`).join('\n') : 'Nada que hacer.') : res.output,
      ms: now() - t0
    })
    onProgress(progress())
    if (!res.ok) return finish(false, 'El explorador falló.', 0, 'El explorador falló.')
    if (!tasks.length) return finish(true, 'Nada que hacer.', 0, 'Nada que hacer.')
  }

  // 2. Work each task, `parallel` at a time
  let applyChain: Promise<unknown> = Promise.resolve()
  const pending: string[] = []
  const applied: string[] = []

  const toInbox = async (task: string, reason: InboxReason, detail: string, patchPath?: string): Promise<void> => {
    pending.push(task)
    const item: Omit<InboxItem, 'id' | 'ts'> = { loopId: owner.id, loopName: owner.name, task, reason, detail: clip(detail, 1500), statePath }
    if (patchPath) item.patchPath = patchPath
    await deps.inbox?.add(item).catch(() => undefined)
  }

  const savePatch = async (index: number, patch: Buffer): Promise<string> => {
    const file = join(dirname(statePath), `${owner.id}-${now().toString(36)}-${index + 1}.patch`)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, patch)
    return file
  }

  const workTask = async (task: string, index: number): Promise<void> => {
    let wt: Worktree | undefined
    let result: TaskResult = { done: false, detail: '' }
    try {
      let cwd = baseCwd
      const extraRepos: Repo[] = []
      if (loop.parallel > 1) {
        wt = await createWorktree(baseCwd, join(deps.worktreesDir, `${owner.id}-${now().toString(36)}-${index + 1}`))
        cwd = wt.dir
        extraRepos.push({ name: `bucle-${owner.id}-${index + 1}`, path: wt.dir, write: true })
        if (loop.prepare) {
          deps.progress(truncate(`Preparando worktree ${index + 1}: ${loop.prepare}`))
          const prep = await exec(loop.prepare, cwd, loop.verify.commandTimeoutMs * 5, signal)
          if (!prep.ok) throw new Error(`"preparar" falló en el worktree: ${clip(prep.output, 600)}`)
        }
      }
      result = await rounds(task, cwd, { ...policy, extraRepos })
      if (wt) {
        const patch = await worktreePatch(wt)
        if (result.done) {
          // One at a time: each patch applies on top of the previous ones.
          const applying = applyChain.then(() => applyPatch(baseCwd, patch))
          applyChain = applying.catch(() => undefined)
          const res = await applying
          if (!res.ok) {
            const file = await savePatch(index, patch)
            result = { done: false, reason: 'conflicto', detail: `El cambio no encaja con el resto: ${res.reason}` }
            await toInbox(task, 'conflicto', result.detail, file)
            return
          }
          if (patch.length) applied.push(task)
        } else if (patch.length) {
          await toInbox(task, result.reason ?? 'max-vueltas', result.detail, await savePatch(index, patch))
          return
        }
      }
      if (!result.done) await toInbox(task, result.reason ?? 'max-vueltas', result.detail)
    } catch (err) {
      await toInbox(task, signal.aborted ? 'detenido' : 'error', (err as Error).message)
    } finally {
      if (result.done) budget.tasksDone++
      if (wt) await removeWorktree(baseCwd, wt.dir)
      onProgress(progress())
    }
  }

  const rounds = async (task: string, cwd: string, taskPolicy: UnattendedPolicy): Promise<TaskResult> => {
    let lastFailure = ''
    for (let round = 1; round <= loop.maxRounds; round++) {
      if (signal.aborted) return { done: false, reason: 'detenido', detail: lastFailure || 'Detenido por el usuario.' }
      if (outOfMoney()) return { done: false, reason: 'max-coste', detail: `Se llegó al coste máximo (${loop.maxCost}). ${lastFailure}` }
      const t0 = now()
      const label = tasks.length > 1 ? truncate(task, 40) : ''
      deps.progress(truncate(`Vuelta ${round}/${loop.maxRounds}${label ? ` · ${label}` : ''}`))
      const did = await runAgentOnce(
        {
          agent: loop.doer.agent,
          model: loop.doer.model,
          prompt: doerPrompt({
            goal: loop.goal,
            task,
            cwd,
            command: loop.verify.command,
            state: await state.preview(),
            lastFailure,
            round,
            maxRounds: loop.maxRounds
          }),
          timeoutMs: loop.doer.timeoutMs,
          thought: `Vuelta ${round}: ${task}`
        },
        taskPolicy,
        deps,
        signal
      )
      budget.cost += did.cost
      if (signal.aborted) return { done: false, reason: 'detenido', detail: 'Detenido por el usuario.' }

      let check: { ok: boolean; output: string } | undefined
      if (loop.verify.command) {
        deps.progress(truncate(`Verificando: ${loop.verify.command}`))
        check = await exec(loop.verify.command, cwd, loop.verify.commandTimeoutMs, signal)
      }
      let judge: { done: boolean; reason: string } | undefined
      // The judge only looks when the command passed (or there is none): no tokens on a red build.
      if (loop.verify.judge && (!check || check.ok) && !outOfMoney()) {
        const j = loop.verify.judge
        const verdict = await runAgentOnce(
          {
            agent: j.agent,
            model: j.model,
            prompt: judgePrompt({ goal: loop.goal, task, cwd, did: did.output, check: check?.output }),
            timeoutMs: j.timeoutMs,
            thought: `Juzgando: ${task}`
          },
          { allow: [], guard: gitGuard, followMode: true, extraRepos: taskPolicy.extraRepos?.map((r) => ({ ...r, write: false })) },
          deps,
          signal
        )
        budget.cost += verdict.cost
        judge = verdict.ok ? parseVerdict(verdict.output) : { done: false, reason: `El juez falló: ${clip(verdict.output, 300)}` }
      } else if (loop.verify.judge && (!check || check.ok)) {
        judge = { done: false, reason: `Sin presupuesto para el juez (coste máximo ${loop.maxCost}).` }
      }

      const done = did.ok && (!check || check.ok) && (!loop.verify.judge || Boolean(judge?.done))
      budget.rounds++
      await state.round({ round, task, did: did.output, check, judge, done })
      steps.push({
        name: `Vuelta ${round}${tasks.length > 1 ? ` · ${truncate(task, 50)}` : ''}`,
        kind: 'vuelta',
        ok: done,
        output: [
          clip(did.output, 1200),
          check && `— Verificación ${check.ok ? 'pasa' : 'falla'}:\n${clip(check.output, 1500)}`,
          judge && `— Juez: ${judge.done ? 'HECHO' : `SEGUIR ${judge.reason}`}`
        ]
          .filter(Boolean)
          .join('\n'),
        ms: now() - t0
      })
      onProgress(progress())
      if (done) return { done: true, detail: '' }
      lastFailure = !did.ok
        ? `El agente falló: ${clip(did.output, 1000)}`
        : check && !check.ok
          ? `La verificación \`${loop.verify.command}\` falló:\n${clip(check.output, 1500)}`
          : `El juez dice: ${judge?.reason ?? 'no se cumple'}`
    }
    return { done: false, reason: 'max-vueltas', detail: `${loop.maxRounds} vueltas sin cumplir el objetivo. ${lastFailure}` }
  }

  const queue = tasks.map((task, i) => ({ task, i }))
  const workers = Array.from({ length: Math.min(loop.parallel, queue.length) }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) await workTask(next.task, next.i)
  })
  await Promise.all(workers)
  await applyChain

  const ok = pending.length === 0
  const lines = [
    `${budget.tasksDone}/${tasks.length} tareas cumplidas en ${budget.rounds} vueltas${budget.cost ? `, coste ${progress().cost}` : ''}.`
  ]
  if (applied.length && loop.parallel > 1) lines.push(`Cambios aplicados sin commitear en ${baseCwd}.`)
  if (pending.length) lines.push(`${pending.length} en «Pendiente de ti».`)
  const summary = lines.join(' ')
  await state.note(`**Resultado:** ${summary}`)
  steps.push({ name: 'Cierre', kind: 'cierre', ok, output: summary, ms: 0 })
  return finish(ok, summary, pending.length, ok ? undefined : summary)
}
