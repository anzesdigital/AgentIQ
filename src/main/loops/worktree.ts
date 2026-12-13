import { spawn } from 'node:child_process'
import { cp, mkdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/**
 * Git worktrees for loops that work on several tasks at once: each task gets
 * its own folder, so agents do not overwrite each other. Nothing is ever
 * committed: at the end each worktree's changes are applied, uncommitted, to
 * the repo's own working tree (on whatever branch it is), and the worktree is
 * removed.
 */

export interface GitResult {
  ok: boolean
  stdout: Buffer
  stderr: string
}

/** Runs git without a shell (patches are binary; PowerShell pipes would mangle them). */
export function git(args: string[], cwd: string, input?: Buffer, timeoutMs = 120_000): Promise<GitResult> {
  return new Promise((done) => {
    const child = spawn('git', args, { cwd, windowsHide: true })
    const out: Buffer[] = []
    let err = ''
    const timer = setTimeout(() => child.kill(), timeoutMs)
    child.stdout.on('data', (c: Buffer) => out.push(c))
    child.stderr.on('data', (c: Buffer) => (err += c.toString('utf8')))
    child.on('error', (e) => {
      clearTimeout(timer)
      done({ ok: false, stdout: Buffer.alloc(0), stderr: e.message })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      done({ ok: code === 0, stdout: Buffer.concat(out), stderr: err.trim() })
    })
    if (input) child.stdin.end(input)
    else child.stdin.end()
  })
}

async function must(args: string[], cwd: string, input?: Buffer): Promise<Buffer> {
  const r = await git(args, cwd, input)
  if (!r.ok) throw new Error(`git ${args[0]}: ${r.stderr || 'falló'}`)
  return r.stdout
}

export async function isGitRepo(path: string): Promise<boolean> {
  return (await git(['rev-parse', '--is-inside-work-tree'], path)).ok
}

/** Stages everything in a worktree (its own index) and returns the tree id. */
async function snapshot(dir: string): Promise<string> {
  await must(['add', '-A'], dir)
  return (await must(['write-tree'], dir)).toString('utf8').trim()
}

export interface Worktree {
  dir: string
  repoPath: string
  /** Tree the task started from (HEAD + the repo's uncommitted work). */
  baseTree: string
}

/**
 * New worktree at `dir`, detached at HEAD, with the repo's uncommitted work
 * (tracked changes and untracked files) copied in, so every task starts from
 * what the user sees.
 */
export async function createWorktree(repoPath: string, dir: string): Promise<Worktree> {
  await mkdir(dirname(dir), { recursive: true })
  await rm(dir, { recursive: true, force: true })
  await git(['worktree', 'prune'], repoPath)
  await must(['worktree', 'add', '--detach', dir, 'HEAD'], repoPath)
  try {
    const dirty = await must(['diff', 'HEAD', '--binary'], repoPath)
    if (dirty.length) await must(['apply', '--binary', '--whitespace=nowarn'], dir, dirty)
    const untracked = (await must(['ls-files', '--others', '--exclude-standard', '-z'], repoPath))
      .toString('utf8')
      .split('\0')
      .filter(Boolean)
    for (const file of untracked) {
      await mkdir(dirname(join(dir, file)), { recursive: true })
      await cp(join(repoPath, file), join(dir, file), { recursive: true, force: true })
    }
    return { dir, repoPath, baseTree: await snapshot(dir) }
  } catch (err) {
    await removeWorktree(repoPath, dir)
    throw err
  }
}

/** What the task changed, as a binary patch (empty when nothing). */
export async function worktreePatch(wt: Worktree): Promise<Buffer> {
  const tree = await snapshot(wt.dir)
  if (tree === wt.baseTree) return Buffer.alloc(0)
  return must(['diff', '--binary', wt.baseTree, tree], wt.dir)
}

/**
 * Applies a patch to the repo's working tree only: no index, no commit.
 * Returns false (and changes nothing) when it does not apply cleanly.
 */
export async function applyPatch(repoPath: string, patch: Buffer): Promise<{ ok: boolean; reason?: string }> {
  if (!patch.length) return { ok: true }
  const check = await git(['apply', '--check', '--binary', '--whitespace=nowarn'], repoPath, patch)
  if (!check.ok) return { ok: false, reason: check.stderr || 'el parche no encaja' }
  const r = await git(['apply', '--binary', '--whitespace=nowarn'], repoPath, patch)
  return r.ok ? { ok: true } : { ok: false, reason: r.stderr || 'el parche no encaja' }
}

/** Removes a worktree; never throws. */
export async function removeWorktree(repoPath: string, dir: string): Promise<void> {
  const r = await git(['worktree', 'remove', '--force', dir], repoPath)
  if (!r.ok) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    await git(['worktree', 'prune'], repoPath)
  }
}
