import { isAbsolute, normalize } from 'node:path'

/** Field parsers shared by automation.md steps and `bucle:` blocks. */

export const DEFAULT_COMMAND_TIMEOUT_S = 120
export const DEFAULT_AGENT_TIMEOUT_S = 900
export const MAX_TIMEOUT_S = 3600

export function stringList(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return []
  if (typeof value === 'string') return [value.trim()].filter(Boolean)
  if (!Array.isArray(value) || value.some((t) => typeof t !== 'string')) {
    throw new Error(`"${field}" debe ser una lista, por ejemplo [dev, tester]`)
  }
  return (value as string[]).map((t) => t.trim()).filter(Boolean)
}

/** A folder inside the workspace, written relative; nothing outside it. */
export function workspaceFolder(value: string, field: string): string {
  const folder = normalize(value.replace(/\\/g, '/')).replace(/\\/g, '/').replace(/\/+$/, '')
  if (!folder || folder === '.' || isAbsolute(value) || folder.startsWith('..')) {
    throw new Error(`"${field}": "${value}" debe ser una carpeta dentro del directorio de trabajo (por ejemplo inbox)`)
  }
  return folder
}

export function timeout(value: unknown, fallback: number, field: string): number {
  if (value === undefined || value === null) return fallback * 1000
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0 || n > MAX_TIMEOUT_S) {
    throw new Error(`"${field}" debe ser un número de segundos entre 1 y ${MAX_TIMEOUT_S}`)
  }
  return Math.round(n * 1000)
}
