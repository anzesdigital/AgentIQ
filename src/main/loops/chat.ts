import type { JobInfo, LoopDecision, LoopProgress, LoopRequest } from '@shared/types'
import type { StartLoopArgs } from '../brain/providers/types'
import type { JobRequest } from '../jobs/manager'
import { truncate } from '../brain/thoughts'
import { loopCwd, runLoop, type LoopDeps } from './runner'
import { loopSummary, MAX_ROUNDS, parseLoop, type LoopParseContext, type LoopSpec } from './spec'

export interface ChatLoopDeps {
  /** Runner dependencies for a new loop (progress is filled in here). */
  loopDeps(): Omit<LoopDeps, 'progress'>
  /** Agents (switched on) and repos a loop may use right now. */
  context(): LoopParseContext
  jobs: {
    start(req: JobRequest): JobInfo
    setLoopProgress(id: string, progress: LoopProgress): void
  }
  /** Shows the confirmation window. */
  request(req: LoopRequest): void
  /** Closes it (answered elsewhere, or the brain stopped). */
  resolved(id: string): void
}

/** Turns start_loop arguments into a `bucle:` block, so both paths share one parser. */
export function rawLoop(args: StartLoopArgs, id: string): Record<string, unknown> {
  const verificar: Record<string, unknown> = {}
  if (args.comando?.trim()) verificar.comando = args.comando.trim()
  if (args.juez?.trim()) verificar.juez = args.juez.trim()
  const raw: Record<string, unknown> = {
    objetivo: args.objetivo,
    hacer: { agente: args.agente },
    verificar,
    estado: `output/bucles/${id}.md`
  }
  if (args.repo?.trim()) raw.repo = args.repo.trim()
  else if (args.carpeta?.trim()) raw.carpeta = args.carpeta.trim()
  if (args.max_vueltas !== undefined) raw['max-vueltas'] = args.max_vueltas
  if (args.max_coste !== undefined) raw['max-coste'] = args.max_coste
  return raw
}

/** Applies the caps the user set in the confirmation window. */
export function withCaps(loop: LoopSpec, decision: LoopDecision): LoopSpec {
  const out = { ...loop }
  if (decision.maxRounds !== undefined && Number.isInteger(decision.maxRounds)) {
    out.maxRounds = Math.min(MAX_ROUNDS, Math.max(1, decision.maxRounds))
  }
  if (decision.maxCost !== undefined) {
    if (Number.isFinite(decision.maxCost) && decision.maxCost > 0) out.maxCost = decision.maxCost
    else delete out.maxCost
  }
  return out
}

/**
 * Loops the brain starts from the chat (start_loop): the user confirms each
 * one, then it runs as a background job (chip over the chat, stop button,
 * result handed back to the brain like any job).
 */
export class ChatLoops {
  private waiting = new Map<string, (decision: LoopDecision) => void>()
  private seq = 0

  constructor(private deps: ChatLoopDeps) {}

  async start(args: StartLoopArgs, conversationId: string, signal?: AbortSignal): Promise<string> {
    const id = `chat-${Date.now().toString(36)}${(this.seq++).toString(36)}`
    const parsed = parseLoop(rawLoop(args, id), id, this.deps.context())
    const request: LoopRequest = {
      id,
      goal: parsed.goal,
      agent: parsed.doer.agent,
      maxRounds: parsed.maxRounds,
      summary: loopSummary(parsed)
    }
    if (parsed.verify.judge) request.judge = parsed.verify.judge.agent
    if (parsed.verify.command) request.command = parsed.verify.command
    if (parsed.repo) request.repo = parsed.repo
    if (parsed.maxCost !== undefined) request.maxCost = parsed.maxCost

    const decision = await this.ask(request, signal)
    if (!decision.ok) {
      return 'El usuario no quiso lanzar este bucle. No lo vuelvas a proponer salvo que te lo pida; responde en una línea.'
    }
    const loop = withCaps(parsed, decision)
    const base = this.deps.loopDeps()
    const cwd = loopCwd(loop, base)
    let jobId = ''
    const info = this.deps.jobs.start({
      conversationId,
      agentId: loop.doer.agent,
      command: `bucle: ${loop.goal}`,
      cwd,
      label: truncate(`Bucle: ${loop.goal}`, 40),
      run: async (stop, onData) => {
        onData(`${loopSummary(loop)}\n\n`)
        const outcome = await runLoop(
          { id, name: truncate(loop.goal, 60), allow: [] },
          loop,
          { ...base, progress: (text) => onData(`${text}\n`) },
          stop,
          (p) => jobId && this.deps.jobs.setLoopProgress(jobId, p)
        )
        const rounds = outcome.steps
          .filter((s) => s.kind === 'vuelta' || s.kind === 'descubrir')
          .map((s) => `## ${s.name}: ${s.ok ? 'cumplido' : 'sigue'}\n${s.output}`)
        const text = [...rounds, `Estado: ${loop.stateFile}`, outcome.summary].join('\n\n')
        onData(`\n${outcome.summary}\n`)
        return { ok: outcome.ok, output: text }
      }
    })
    jobId = info.id
    return (
      `Bucle #${info.id} lanzado (${loopSummary(loop)}). Corre en segundo plano: el usuario lo ve encima del chat y ` +
      'recibirá el resultado al terminar. No esperes ni consultes su estado: termina ya tu respuesta diciendo qué has lanzado.'
    )
  }

  /** The user's answer from the confirmation window. */
  decide(id: string, decision: LoopDecision): void {
    const done = this.waiting.get(id)
    if (!done) return
    this.waiting.delete(id)
    done(decision)
  }

  /** Refuses every pending request (brain stopped, app closing). */
  cancelAll(): void {
    for (const id of [...this.waiting.keys()]) this.decide(id, { ok: false })
  }

  private ask(request: LoopRequest, signal?: AbortSignal): Promise<LoopDecision> {
    if (signal?.aborted) return Promise.resolve({ ok: false })
    return new Promise((resolve) => {
      const onAbort = (): void => this.decide(request.id, { ok: false })
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiting.set(request.id, (decision) => {
        signal?.removeEventListener('abort', onAbort)
        this.deps.resolved(request.id)
        resolve(decision)
      })
      this.deps.request(request)
    })
  }
}
