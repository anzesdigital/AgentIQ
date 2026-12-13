import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/**
 * The loop's memory on disk: "the agent forgets, the repo doesn't". A
 * markdown file the user can read, appended to run after run. Each round
 * gets the end of it, so a fresh agent knows what was tried and what failed.
 */

/** State text handed to each round (the end, where the latest rounds are). */
export const STATE_PREVIEW_LIMIT = 4000
const FIELD_LIMIT = 800

export interface RoundEntry {
  round: number
  task: string
  /** What the doer said it did. */
  did: string
  /** Command result, when there is a command. */
  check?: { ok: boolean; output: string }
  /** Judge's verdict, when there is a judge. */
  judge?: { done: boolean; reason: string }
  done: boolean
}

export function clip(text: string, limit = FIELD_LIMIT): string {
  const t = text.trim()
  return t.length > limit ? `…${t.slice(-limit)}` : t
}

function quote(text: string): string {
  return clip(text)
    .split('\n')
    .map((l) => `  > ${l}`)
    .join('\n')
}

function stamp(ts: number): string {
  const d = new Date(ts)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export function formatRound(e: RoundEntry, ts: number): string {
  const lines = [`### Vuelta ${e.round} · ${e.task} · ${stamp(ts)} · ${e.done ? 'HECHO' : 'sigue'}`, '- Hecho por el agente:', quote(e.did || '(sin respuesta)')]
  if (e.check) lines.push(`- Verificación: ${e.check.ok ? 'pasa' : 'falla'}`, quote(e.check.output || '(sin salida)'))
  if (e.judge) lines.push(`- Juez: ${e.judge.done ? 'HECHO' : 'SEGUIR'}${e.judge.reason ? ` — ${clip(e.judge.reason, 400)}` : ''}`)
  return lines.join('\n') + '\n\n'
}

/** One state file; writes are queued so parallel tasks do not interleave. */
export class LoopState {
  private chain: Promise<void> = Promise.resolve()
  private previous = ''

  constructor(
    readonly path: string,
    private now: () => number = Date.now
  ) {}

  /** Opens a new run: keeps what earlier runs wrote, adds a header. Never throws. */
  async begin(title: string, goal: string): Promise<void> {
    try {
      this.previous = await readFile(this.path, 'utf8')
    } catch {
      this.previous = ''
    }
    const head = this.previous ? '' : `# Bucle: ${title}\n\nObjetivo: ${goal}\n\n`
    await this.write(`${head}## Ejecución ${stamp(this.now())}\n\n`)
  }

  /** What earlier runs left (for the first round). */
  get earlier(): string {
    return this.previous
  }

  tasks(list: readonly string[]): Promise<void> {
    if (!list.length) return this.write('Tareas: ninguna encontrada.\n\n')
    return this.write(`Tareas:\n${list.map((t) => `- ${t}`).join('\n')}\n\n`)
  }

  round(entry: RoundEntry): Promise<void> {
    return this.write(formatRound(entry, this.now()))
  }

  note(text: string): Promise<void> {
    return this.write(`${text.trim()}\n\n`)
  }

  /** End of the file, for the next round's prompt. */
  async preview(limit = STATE_PREVIEW_LIMIT): Promise<string> {
    await this.chain
    let text: string
    try {
      text = await readFile(this.path, 'utf8')
    } catch {
      return ''
    }
    return text.length > limit ? `…${text.slice(-limit)}` : text
  }

  private write(text: string): Promise<void> {
    this.chain = this.chain
      .then(async () => {
        await mkdir(dirname(this.path), { recursive: true })
        await appendFile(this.path, text, 'utf8')
      })
      .catch(() => undefined)
    return this.chain
  }
}
