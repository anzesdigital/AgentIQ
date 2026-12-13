import { createWriteStream, mkdirSync, writeFileSync, type WriteStream } from 'node:fs'
import { join } from 'node:path'
import type { JobInfo, JobSettings, LoopProgress } from '@shared/types'
import { runCommand } from '../automations/runner'
import { lastLines, shortLabel, summarize } from './summarize'

/** How often the live tail is sent to the window. */
const TAIL_THROTTLE_MS = 500
/** Raw text kept to build the live tail. */
const TAIL_BUFFER = 16000

export interface JobEvents {
  /** Something changed (started, new output, finished, flags). */
  update(job: JobInfo): void
  removed(id: string): void
  finished(job: JobInfo, headline: string): void
}

export interface JobManagerDeps {
  logsDir: string
  getSettings(): JobSettings
  events: JobEvents
  /** Runs the command; replaceable in tests. */
  exec?: typeof runCommand
}

export interface JobRequest {
  conversationId: string
  agentId: string
  command: string
  cwd: string
  label?: string
  /** Work to run instead of `command` (a loop); gets the stop signal and an output callback. */
  run?: (signal: AbortSignal, onData: (chunk: string) => void) => Promise<{ ok: boolean; output: string }>
}

interface Entry {
  info: JobInfo
  abort: AbortController
  raw: string
  timer?: NodeJS.Timeout
  headline?: string
}

/** Long commands that run outside the brain's turn, so the app stays free. */
export class JobManager {
  private jobs = new Map<string, Entry>()
  private seq = 0

  constructor(private deps: JobManagerDeps) {}

  start(req: JobRequest): JobInfo {
    const id = String(++this.seq)
    mkdirSync(this.deps.logsDir, { recursive: true })
    const logFile = join(this.deps.logsDir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${id}.log`)
    const settings = this.deps.getSettings()
    const info: JobInfo = {
      id,
      conversationId: req.conversationId,
      agentId: req.agentId,
      command: req.command,
      label: req.label?.trim() || shortLabel(req.command),
      cwd: req.cwd,
      status: 'running',
      startedAt: Date.now(),
      tail: '',
      logFile,
      summaryFile: logFile.replace(/\.log$/, '.resumen.txt'),
      autoContinue: settings.autoContinue,
      consumed: false
    }
    if (req.run) info.kind = 'bucle'
    const entry: Entry = { info, abort: new AbortController(), raw: '' }
    this.jobs.set(id, entry)

    let log: WriteStream | undefined = createWriteStream(logFile, { encoding: 'utf8' })
    log.on('error', () => (log = undefined))
    log.write(`$ ${req.command}\n# en ${req.cwd}\n# ${new Date(info.startedAt).toLocaleString()}\n\n`)

    const exec = this.deps.exec ?? runCommand
    const onData = (chunk: string): void => {
      log?.write(chunk)
      entry.raw = (entry.raw + chunk).slice(-TAIL_BUFFER)
      this.scheduleTail(entry)
    }
    const work = req.run
      ? req.run(entry.abort.signal, onData)
      : exec(req.command, req.cwd, settings.timeoutMin * 60_000, entry.abort.signal, onData)
    void work
      .catch((err: Error) => ({ ok: false, output: `No se pudo ejecutar: ${err.message}` }))
      .then((result) => {
        clearTimeout(entry.timer)
        entry.timer = undefined
        const stopped = entry.abort.signal.aborted
        const { headline, text } = summarize(result.output, result.ok)
        info.status = stopped ? 'stopped' : result.ok ? 'ok' : 'failed'
        info.endedAt = Date.now()
        info.summary = text
        info.tail = lastLines(entry.raw || result.output)
        entry.headline = stopped ? 'detenido' : headline
        info.headline = entry.headline
        log?.end(`\n\n# ${info.status} (${Math.round((info.endedAt - info.startedAt) / 1000)} s)\n`)
        // The brain reads this file instead of getting the output in the chat.
        try {
          writeFileSync(info.summaryFile, resultText(info, entry.headline), 'utf8')
        } catch {
          // Without it the brain still has the full log.
        }
        this.deps.events.update({ ...info })
        if (this.jobs.has(id)) this.deps.events.finished({ ...info }, entry.headline)
      })

    this.deps.events.update({ ...info })
    return { ...info }
  }

  private scheduleTail(entry: Entry): void {
    if (entry.timer) return
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      if (entry.info.status !== 'running') return
      entry.info.tail = lastLines(entry.raw)
      this.deps.events.update({ ...entry.info })
    }, TAIL_THROTTLE_MS)
  }

  /** Rounds and cost of a running loop job. */
  setLoopProgress(id: string, progress: LoopProgress): void {
    const entry = this.jobs.get(id)
    if (!entry || entry.info.status !== 'running') return
    entry.info.loop = progress
    this.deps.events.update({ ...entry.info })
  }

  get(id: string): JobInfo | undefined {
    const entry = this.jobs.get(id)
    return entry ? { ...entry.info } : undefined
  }

  headline(id: string): string | undefined {
    return this.jobs.get(id)?.headline
  }

  list(conversationId: string): JobInfo[] {
    return [...this.jobs.values()].filter((e) => e.info.conversationId === conversationId).map((e) => ({ ...e.info }))
  }

  stop(id: string): void {
    const entry = this.jobs.get(id)
    if (entry?.info.status === 'running') entry.abort.abort()
  }

  /** Removes a job from the bar; a running one is stopped first. */
  dismiss(id: string): void {
    this.stop(id)
    if (this.jobs.delete(id)) this.deps.events.removed(id)
  }

  setAuto(id: string, auto: boolean): void {
    const entry = this.jobs.get(id)
    if (!entry) return
    entry.info.autoContinue = auto
    this.deps.events.update({ ...entry.info })
  }

  /**
   * Marks the result as handed to the brain. `prompt` only points at the files
   * (the brain reads them); `display` is the one line shown in the chat.
   */
  consume(id: string): JobBrief {
    const entry = this.jobs.get(id)
    if (!entry) throw new Error('Ese trabajo ya no existe.')
    entry.info.consumed = true
    this.deps.events.update({ ...entry.info })
    return jobBrief(entry.info, entry.headline)
  }

  /** Short state for the brain's job_status tool. */
  statusText(id: string): string {
    const entry = this.jobs.get(id)
    if (!entry) return `No existe el trabajo #${id}.`
    if (entry.info.status !== 'running') return jobBrief(entry.info, entry.headline).prompt
    const secs = Math.round((Date.now() - entry.info.startedAt) / 1000)
    return `Trabajo #${id} (${entry.info.label}) sigue en marcha (${secs} s).\nÚltimas líneas:\n${lastLines(entry.raw, 15)}`
  }

  /** Kills every running job (app closing). */
  dispose(): void {
    for (const entry of this.jobs.values()) {
      clearTimeout(entry.timer)
      if (entry.info.status === 'running') entry.abort.abort()
    }
  }
}

const STATUS_TEXT: Record<JobInfo['status'], string> = {
  running: 'en marcha',
  ok: 'terminó bien',
  failed: 'falló',
  stopped: 'detenido por el usuario'
}

/** The command matches one of the configured patterns (bad regexes are skipped). */
export function isLongCommand(command: string, patterns: readonly string[]): boolean {
  // Each part of a chain counts: `cd core && mvn test` is long too.
  const parts = command.split(/&&|\|\||;|\r?\n/).map((p) => p.trim())
  return patterns.some((pattern) => {
    try {
      const re = new RegExp(pattern, 'i')
      return parts.some((part) => re.test(part))
    } catch {
      return false
    }
  })
}

export interface JobBrief {
  prompt: string
  display: string
}

const ICON: Record<JobInfo['status'], string> = { running: '…', ok: '✓', failed: '✗', stopped: '■' }

/** A finished job for the brain (file paths, not the output) and for the chat (one line). */
export function jobBrief(job: JobInfo, headline?: string): JobBrief {
  const secs = job.endedAt ? Math.round((job.endedAt - job.startedAt) / 1000) : undefined
  const state = `${STATUS_TEXT[job.status]}${headline ? ` — ${headline}` : ''}${secs !== undefined ? ` (${secs} s)` : ''}`
  return {
    display: `⚙ Trabajo #${job.id} · ${job.label}: ${ICON[job.status]} ${headline ?? STATUS_TEXT[job.status]}`,
    prompt: [
      `[Trabajo en segundo plano #${job.id} · ${job.label} · ${state}]`,
      `Comando: ${job.command} (en ${job.cwd})`,
      `Lanzado por: ${job.agentId}`,
      `Resumen: ${job.summaryFile}`,
      `Log completo: ${job.logFile}`,
      'Lee el resumen con Read. Del log completo lee solo lo que necesites (Grep, u offset/limit: puede ser enorme). ' +
        'No copies el resumen ni el log en tu respuesta: cuenta solo lo relevante, en pocas líneas.'
    ].join('\n')
  }
}

/** What the brain reads about a finished job. */
export function resultText(job: JobInfo, headline?: string): string {
  const secs = job.endedAt ? Math.round((job.endedAt - job.startedAt) / 1000) : undefined
  return [
    `Resultado del trabajo en segundo plano #${job.id} (${job.label}):`,
    `Comando: ${job.command}`,
    `Carpeta: ${job.cwd}`,
    `Estado: ${STATUS_TEXT[job.status]}${headline ? ` — ${headline}` : ''}${secs !== undefined ? ` (${secs} s)` : ''}`,
    `Salida completa: ${job.logFile}`,
    '',
    job.summary ?? job.tail
  ].join('\n')
}
