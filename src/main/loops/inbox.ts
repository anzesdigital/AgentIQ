import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { InboxItem } from '@shared/types'

/** Items kept at most; the oldest go first. */
export const INBOX_LIMIT = 100

/**
 * «Pendiente de ti»: what a loop could not finish (caps reached, a patch
 * that does not apply, an error). Kept in the app's private data.
 */
export class TriageInbox {
  private items: InboxItem[] = []
  private seq = 0

  constructor(
    private file: string,
    private onChange: (items: InboxItem[]) => void = () => undefined,
    private now: () => number = Date.now
  ) {}

  async load(): Promise<void> {
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8')) as unknown
      this.items = Array.isArray(parsed) ? (parsed as InboxItem[]).filter((i) => i && typeof i.id === 'string') : []
    } catch {
      this.items = []
    }
  }

  list(): InboxItem[] {
    return [...this.items]
  }

  get(id: string): InboxItem | undefined {
    return this.items.find((i) => i.id === id)
  }

  async add(item: Omit<InboxItem, 'id' | 'ts'>): Promise<InboxItem> {
    const ts = this.now()
    const full: InboxItem = { ...item, id: `${ts.toString(36)}-${(this.seq++).toString(36)}`, ts }
    this.items = [full, ...this.items].slice(0, INBOX_LIMIT)
    await this.save()
    return full
  }

  async dismiss(id: string): Promise<void> {
    const before = this.items.length
    this.items = this.items.filter((i) => i.id !== id)
    if (this.items.length !== before) await this.save()
  }

  private async save(): Promise<void> {
    try {
      await mkdir(dirname(this.file), { recursive: true })
      const tmp = `${this.file}.tmp`
      await writeFile(tmp, JSON.stringify(this.items, null, 2) + '\n', 'utf8')
      await rename(tmp, this.file)
    } catch {
      // The list still lives in memory; the next save retries.
    }
    this.onChange(this.list())
  }
}
