import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { InboxItem, LoopRequest } from '../src/shared/types'
import { defaultConfig, type AppConfig } from '../src/main/config'
import { emptyCatalog } from '../src/main/mcp'
import type { AgentRecord } from '../src/main/brain/registry'
import type { AgentRunRequest, BrainProvider, RunResult } from '../src/main/brain/providers/types'
import { unattendedSink } from '../src/main/automations/runner'
import { parseAutomationFile, stepInfos, baseInfo } from '../src/main/automations/spec'
import { parseLoop, type LoopSpec } from '../src/main/loops/spec'
import { gitGuard, parseTasks, parseVerdict, runLoop, type LoopDeps } from '../src/main/loops/runner'
import { LoopState } from '../src/main/loops/state'
import { TriageInbox } from '../src/main/loops/inbox'
import { ChatLoops, rawLoop, withCaps } from '../src/main/loops/chat'

const ctx = { agentIds: new Set(['dev', 'revisor', 'explorador']), repoNames: new Set(['api']) }

function agent(id: string): AgentRecord {
  return {
    info: { id, name: id, role: '', description: id, sprite: { hair: '#000000', shirt: '#000000', skin: '#000000' }, zone: 'General' },
    spec: { description: id, prompt: `Eres ${id}.`, mcp: [] },
    builtin: false
  }
}

type Reply = Partial<RunResult> & { text: string }
/** Fake provider: each agent answers from its own script (the last answer repeats). */
function provider(scripts: Record<string, Array<Reply | ((req: AgentRunRequest) => Reply | Promise<Reply>)>>) {
  const calls: AgentRunRequest[] = []
  const turns: Record<string, number> = {}
  const p = {
    runAgent: async (req: AgentRunRequest): Promise<RunResult> => {
      calls.push(req)
      const id = req.agent.info.id
      const list = scripts[id] ?? [{ text: 'ok' }]
      const n = turns[id] ?? 0
      turns[id] = n + 1
      const step = list[Math.min(n, list.length - 1)]
      const reply = typeof step === 'function' ? await step(req) : step
      return { failed: false, tokens: {}, ...reply }
    }
  } as unknown as BrainProvider
  return { p, calls }
}

let ws: string
beforeEach(async () => {
  ws = await mkdtemp(join(tmpdir(), 'loops-'))
})
afterEach(async () => {
  await rm(ws, { recursive: true, force: true })
})

function deps(overrides: Partial<LoopDeps> = {}, config: AppConfig = defaultConfig()): LoopDeps & { inboxItems: Array<Omit<InboxItem, 'id' | 'ts'>> } {
  const inboxItems: Array<Omit<InboxItem, 'id' | 'ts'>> = []
  return {
    workspaceDir: ws,
    worktreesDir: join(ws, '..', `${ws.split(/[\\/]/).pop()}-wt`),
    readableDirs: [],
    getConfig: () => config,
    getAgents: () => [agent('dev'), agent('revisor'), agent('explorador')],
    getMcp: () => emptyCatalog(),
    getProvider: () => {
      throw new Error('sin proveedor')
    },
    think: () => undefined,
    progress: () => undefined,
    inbox: { add: async (item) => void inboxItems.push(item) },
    inboxItems,
    ...overrides
  }
}

function loop(raw: Record<string, unknown>): LoopSpec {
  return parseLoop({ objetivo: 'los tests pasan', hacer: 'dev', verificar: { comando: 'npm test' }, ...raw }, 'prueba', ctx)
}

const owner = { id: 'prueba', name: 'Prueba', allow: [] }

describe('loop spec', () => {
  it('parses a full bucle block with defaults', () => {
    const spec = parseLoop(
      {
        objetivo: 'npm test pasa',
        repo: 'api',
        descubrir: { agente: 'explorador', encargo: 'busca fallos', 'max-tareas': 3 },
        hacer: { agente: 'dev', modelo: 'normal' },
        verificar: { comando: 'npm test', juez: { agente: 'revisor', modelo: 'rapido' } },
        paralelo: 2,
        preparar: 'npm ci',
        'max-coste': '1,5'
      },
      'x',
      ctx
    )
    expect(spec).toMatchObject({
      goal: 'npm test pasa',
      repo: 'api',
      parallel: 2,
      prepare: 'npm ci',
      maxRounds: 5,
      maxCost: 1.5,
      stateFile: 'output/bucles/x.md',
      doer: { agent: 'dev', model: 'normal' },
      verify: { command: 'npm test', judge: { agent: 'revisor', model: 'rapido' } },
      discover: { agent: 'explorador', task: 'busca fallos', maxTasks: 3 }
    })
  })

  it('refuses loops that could grade themselves or never stop', () => {
    expect(() => loop({ verificar: { juez: 'dev' } })).toThrow(/otro agente/)
    expect(() => loop({ verificar: {} })).toThrow(/comando.*juez/)
    expect(() => loop({ paralelo: 2 })).toThrow(/necesita "repo"/)
    expect(() => loop({ preparar: 'npm ci' })).toThrow(/paralelo/)
    expect(() => loop({ 'max-vueltas': 0 })).toThrow(/entre 1 y/)
    expect(() => loop({ hacer: 'nadie' })).toThrow(/no existe/)
    expect(() => loop({ estado: '../fuera.md' })).toThrow(/dentro del directorio/)
  })

  it('lives in automation.md instead of pasos', () => {
    const content = `---\nid: bucle-tests\nbucle:\n  objetivo: "tests verdes"\n  hacer: dev\n  verificar:\n    comando: npm test\n    juez: revisor\n---\n`
    const spec = parseAutomationFile(content, 'bucle-tests', '/x', ctx)
    expect(spec.loop?.goal).toBe('tests verdes')
    expect(spec.steps).toEqual([])
    expect(stepInfos(spec).map((s) => s.name)).toEqual(['Hacer', 'Verificar', 'Juez'])
    expect(baseInfo(spec).loop).toMatchObject({ goal: 'tests verdes', maxRounds: 5 })
    expect(() =>
      parseAutomationFile(`---\nid: a-b\npasos:\n  - comando: x\nbucle:\n  objetivo: y\n  hacer: dev\n  verificar:\n    comando: z\n---\n`, 'a-b', '/x', ctx)
    ).toThrow(/no los dos/)
  })
})

describe('loop helpers', () => {
  it('reads tasks and verdicts', () => {
    expect(parseTasks('Mira:\n```tareas\n- arreglar login\n- arreglar login\n2. subir cobertura\n```', 5)).toEqual([
      'arreglar login',
      'subir cobertura'
    ])
    expect(parseTasks('```tareas\n```', 5)).toEqual([])
    expect(parseTasks('- a\n- b\n- c', 2)).toEqual(['a', 'b'])
    expect(parseVerdict('HECHO')).toEqual({ done: true, reason: '' })
    expect(parseVerdict('**SEGUIR:** falta el test de logout')).toEqual({ done: false, reason: 'falta el test de logout' })
    expect(parseVerdict('Creo que está bien').done).toBe(false)
  })

  it('never lets a loop commit, push or switch branch', () => {
    expect(gitGuard('Bash', { command: 'git commit -am x' })).toMatch(/commits/)
    expect(gitGuard('PowerShell', { command: 'cd api; git -C . push origin main' })).toMatch(/push/)
    expect(gitGuard('Bash', { command: 'git checkout -b otra' })).toBeTruthy()
    expect(gitGuard('Bash', { command: 'git status && git diff' })).toBeUndefined()
    expect(gitGuard('Write', { command: 'git commit' })).toBeUndefined()
  })

  it('guards before the policy, and the user deny rules still win', async () => {
    const config = { ...defaultConfig(), permissions: { ...defaultConfig().permissions, deny: [{ tool: 'Write' }] } }
    const sink = unattendedSink({ allow: ['Bash'], guard: gitGuard }, agent('dev'), deps({}, config))
    expect(await sink.authorize('dev', 'Bash', { command: 'git commit -m x' })).toMatch(/commits/)
    expect(await sink.authorize('dev', 'Bash', { command: 'npm test' })).toBe(true)
    expect(await sink.authorize('dev', 'Write', { file_path: join(ws, 'a.txt') })).not.toBe(true)
  })

  it('follows the user permission mode: automatico runs on its own', async () => {
    const withMode = (mode: AppConfig['permissions']['mode'], allow: AppConfig['permissions']['allow'] = []): AppConfig => ({
      ...defaultConfig(),
      permissions: { mode, allow, deny: [{ tool: 'Bash', pattern: 'rm' }] }
    })
    const loopPolicy = { allow: [], guard: gitGuard, followMode: true }
    const auto = unattendedSink(loopPolicy, agent('dev'), deps({}, withMode('automatico')))
    expect(await auto.authorize('dev', 'Bash', { command: 'npm install left-pad' })).toBe(true)
    expect(await auto.authorize('dev', 'mcp__notion__search', {})).toBe(true)
    expect(await auto.authorize('dev', 'Bash', { command: 'git push' })).toMatch(/push/)
    expect(await auto.authorize('dev', 'Bash', { command: 'rm -rf x' })).not.toBe(true)

    const ask = unattendedSink(loopPolicy, agent('dev'), deps({}, withMode('preguntar')))
    expect(await ask.authorize('dev', 'Bash', { command: 'npm install left-pad' })).toMatch(/Automático/)
    const remembered = unattendedSink(loopPolicy, agent('dev'), deps({}, withMode('preguntar', [{ tool: 'Bash', pattern: 'npm install' }])))
    expect(await remembered.authorize('dev', 'Bash', { command: 'npm install left-pad' })).toBe(true)

    // Plain automations keep ignoring the mode.
    const plain = unattendedSink({ allow: [] }, agent('dev'), deps({}, withMode('automatico')))
    expect(await plain.authorize('dev', 'Bash', { command: 'npm install left-pad' })).not.toBe(true)
  })

  it('keeps state on disk across runs', async () => {
    const state = new LoopState(join(ws, 'output', 'bucles', 'x.md'))
    await state.begin('X', 'objetivo')
    await state.round({ round: 1, task: 't', did: 'cambié a', check: { ok: false, output: 'falla b' }, done: false })
    const again = new LoopState(join(ws, 'output', 'bucles', 'x.md'))
    await again.begin('X', 'objetivo')
    expect(again.earlier).toContain('falla b')
    const text = await again.preview()
    expect(text.match(/# Bucle: X/g)).toHaveLength(1)
    expect(text.match(/## Ejecución/g)).toHaveLength(2)
  })

  it('stores the inbox privately', async () => {
    const changes: number[] = []
    const inbox = new TriageInbox(join(ws, 'inbox.json'), (items) => changes.push(items.length))
    const item = await inbox.add({ loopId: 'a', loopName: 'A', task: 't', reason: 'max-vueltas', detail: 'd' })
    const again = new TriageInbox(join(ws, 'inbox.json'))
    await again.load()
    expect(again.list().map((i) => i.id)).toEqual([item.id])
    await inbox.dismiss(item.id)
    expect(changes).toEqual([1, 0])
  })
})

describe('loop runner', () => {
  it('repeats until the command passes, handing each round the last failure', async () => {
    const { p, calls } = provider({ dev: [{ text: 'probé A' }, { text: 'probé B' }] })
    const exec = vi.fn().mockResolvedValueOnce({ ok: false, output: '1 test falla: login' }).mockResolvedValue({ ok: true, output: 'todo verde' })
    const d = deps({ exec, getProvider: () => p })
    const out = await runLoop(owner, loop({}), d, new AbortController().signal)
    expect(out.ok).toBe(true)
    expect(out.progress).toMatchObject({ round: 2, tasksDone: 1 })
    expect(calls).toHaveLength(2)
    expect(calls[0].prompt).toContain('no hagas commits')
    expect(calls[1].prompt).toContain('1 test falla: login')
    expect(exec).toHaveBeenCalledWith('npm test', ws, 120_000, expect.anything())
    const state = await readFile(join(ws, 'output', 'bucles', 'prueba.md'), 'utf8')
    expect(state).toContain('Vuelta 1')
    expect(state).toContain('HECHO')
    expect(d.inboxItems).toEqual([])
  })

  it('stops at max-vueltas and hands the task to the inbox', async () => {
    const { p } = provider({ dev: [{ text: 'nada' }] })
    const exec = vi.fn(async () => ({ ok: false, output: 'sigue rojo' }))
    const d = deps({ exec, getProvider: () => p })
    const out = await runLoop(owner, loop({ 'max-vueltas': 2 }), d, new AbortController().signal)
    expect(out.ok).toBe(false)
    expect(exec).toHaveBeenCalledTimes(2)
    expect(d.inboxItems).toHaveLength(1)
    expect(d.inboxItems[0]).toMatchObject({ loopId: 'prueba', reason: 'max-vueltas' })
    expect(d.inboxItems[0].detail).toContain('sigue rojo')
  })

  it('stops before the next round once the cost cap is reached', async () => {
    const { p, calls } = provider({ dev: [{ text: 'caro', sessionCostUsd: 1 }] })
    const exec = vi.fn(async () => ({ ok: false, output: 'rojo' }))
    const d = deps({ exec, getProvider: () => p })
    const out = await runLoop(owner, loop({ 'max-coste': 1.5, 'max-vueltas': 10 }), d, new AbortController().signal)
    expect(calls).toHaveLength(2)
    expect(out.progress.cost).toBe(2)
    expect(d.inboxItems[0].reason).toBe('max-coste')
  })

  it('asks the judge only when the command passes, and passes its reason on', async () => {
    const { p, calls } = provider({
      dev: [{ text: 'hecho, creo' }],
      revisor: [{ text: 'SEGUIR: falta el caso vacío' }, { text: 'HECHO' }]
    })
    const exec = vi.fn().mockResolvedValueOnce({ ok: false, output: 'rojo' }).mockResolvedValue({ ok: true, output: 'verde' })
    const d = deps({ exec, getProvider: () => p })
    const out = await runLoop(owner, loop({ verificar: { comando: 'npm test', juez: 'revisor' } }), d, new AbortController().signal)
    expect(out.ok).toBe(true)
    const who = calls.map((c) => c.agent.info.id)
    expect(who).toEqual(['dev', 'dev', 'revisor', 'dev', 'revisor'])
    expect(calls[3].prompt).toContain('falta el caso vacío')
    expect(calls[2].prompt).toContain('no una prueba')
  })

  it('archives itself when discovery finds nothing', async () => {
    const { p, calls } = provider({ explorador: [{ text: '```tareas\n```' }] })
    const out = await runLoop(
      owner,
      loop({ descubrir: { agente: 'explorador', encargo: 'busca' } }),
      deps({ getProvider: () => p }),
      new AbortController().signal
    )
    expect(out.ok).toBe(true)
    expect(out.note).toBe('Nada que hacer.')
    expect(calls).toHaveLength(1)
  })

  it('stops when told to', async () => {
    const abort = new AbortController()
    const { p } = provider({ dev: [() => (abort.abort(), { text: 'a medias' })] })
    const d = deps({ exec: vi.fn(async () => ({ ok: false, output: '' })), getProvider: () => p })
    const out = await runLoop(owner, loop({}), d, abort.signal)
    expect(out.ok).toBe(false)
    expect(out.note).toBe('Detenido.')
    expect(d.inboxItems[0].reason).toBe('detenido')
  })
})

describe('loop worktrees', () => {
  let repo: string
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' })

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'loops-repo-'))
    git('init', '-q')
    git('config', 'user.email', 't@t')
    git('config', 'user.name', 't')
    git('config', 'core.autocrlf', 'false')
    await writeFile(join(repo, 'a.txt'), 'uno\n')
    git('add', '.')
    git('commit', '-qm', 'base')
    // Uncommitted work the user already had: every task starts from it and it survives.
    await writeFile(join(repo, 'a.txt'), 'uno\nsin commitear\n')
  })
  afterEach(async () => {
    await rm(repo, { recursive: true, force: true })
  })

  function cwdOf(req: AgentRunRequest): string {
    return /Carpeta de trabajo: (.+?)\. Trabaja/.exec(req.prompt)![1]
  }

  it('works tasks in parallel worktrees and leaves every change uncommitted on the current branch', async () => {
    const config = { ...defaultConfig(), repos: [{ name: 'api', path: repo, write: true }] }
    const { p } = provider({
      explorador: [{ text: '```tareas\n- tarea uno\n- tarea dos\n```' }],
      dev: [
        async (req) => {
          const cwd = cwdOf(req)
          expect(cwd).not.toBe(repo)
          expect(await readFile(join(cwd, 'a.txt'), 'utf8')).toContain('sin commitear')
          const n = req.prompt.includes('Tu tarea en este bucle: tarea uno') ? 'uno' : 'dos'
          await writeFile(join(cwd, `${n}.txt`), `${n}\n`)
          return { text: `creé ${n}.txt` }
        }
      ]
    })
    const d = deps({ getProvider: () => p, exec: vi.fn(async () => ({ ok: true, output: 'ok' })) }, config)
    const head = git('rev-parse', 'HEAD')
    const out = await runLoop(
      owner,
      loop({ repo: 'api', paralelo: 2, descubrir: { agente: 'explorador', encargo: 'busca' } }),
      d,
      new AbortController().signal
    )
    expect(d.inboxItems).toEqual([])
    expect(out.ok).toBe(true)
    expect(out.summary).toContain('sin commitear')
    expect(git('rev-parse', 'HEAD')).toBe(head)
    expect(git('status', '--porcelain').split('\n').filter(Boolean).sort()).toEqual([' M a.txt', '?? dos.txt', '?? uno.txt'])
    expect(await readFile(join(repo, 'a.txt'), 'utf8')).toBe('uno\nsin commitear\n')
    expect(git('worktree', 'list').trim().split('\n')).toHaveLength(1)
  })

  it('sends a change that clashes with another to the inbox, with its patch', async () => {
    const config = { ...defaultConfig(), repos: [{ name: 'api', path: repo, write: true }] }
    const { p } = provider({
      explorador: [{ text: '```tareas\n- tarea uno\n- tarea dos\n```' }],
      dev: [
        async (req) => {
          const n = req.prompt.includes('Tu tarea en este bucle: tarea uno') ? 'uno' : 'dos'
          await writeFile(join(cwdOf(req), 'a.txt'), `reescrito por ${n}\n`)
          return { text: n }
        }
      ]
    })
    const d = deps({ getProvider: () => p, exec: vi.fn(async () => ({ ok: true, output: 'ok' })) }, config)
    const out = await runLoop(
      owner,
      loop({ repo: 'api', paralelo: 2, descubrir: { agente: 'explorador', encargo: 'busca' } }),
      d,
      new AbortController().signal
    )
    expect(out.ok).toBe(false)
    expect(d.inboxItems).toHaveLength(1)
    expect(d.inboxItems[0].reason).toBe('conflicto')
    const patch = d.inboxItems[0].patchPath!
    expect(await readFile(patch, 'utf8')).toContain('reescrito por')
    expect(await readFile(join(repo, 'a.txt'), 'utf8')).toMatch(/^reescrito por (uno|dos)\n$/)
    expect((await readdir(d.worktreesDir).catch(() => [])).length).toBe(0)
  })
})

describe('chat loops', () => {
  function chat(answer: (req: LoopRequest) => void) {
    const started: string[] = []
    const loops: ChatLoops = new ChatLoops({
      loopDeps: () => deps(),
      context: () => ctx,
      jobs: {
        start: (req) => {
          started.push(req.command)
          return { id: '7' } as never
        },
        setLoopProgress: () => undefined
      },
      request: (req) => answer(req),
      resolved: () => undefined
    })
    return { loops, started }
  }

  it('maps start_loop to the same bucle parser', () => {
    expect(rawLoop({ objetivo: 'x', agente: 'dev', comando: 'npm test', repo: 'api', max_vueltas: 3 }, 'chat-1')).toEqual({
      objetivo: 'x',
      hacer: { agente: 'dev' },
      verificar: { comando: 'npm test' },
      estado: 'output/bucles/chat-1.md',
      repo: 'api',
      'max-vueltas': 3
    })
    expect(withCaps(loop({}), { ok: true, maxRounds: 99, maxCost: 2 })).toMatchObject({ maxRounds: 50, maxCost: 2 })
  })

  it('starts nothing until the user confirms', async () => {
    const { loops, started } = chat((req) => queueMicrotask(() => loops.decide(req.id, { ok: false })))
    expect(await loops.start({ objetivo: 'x', agente: 'dev', comando: 'npm test' }, 'c1')).toMatch(/no quiso/)
    expect(started).toEqual([])
  })

  it('runs a confirmed loop as a background job', async () => {
    const { loops, started } = chat((req) => queueMicrotask(() => loops.decide(req.id, { ok: true })))
    expect(await loops.start({ objetivo: 'x', agente: 'dev', comando: 'npm test' }, 'c1')).toMatch(/Bucle #7 lanzado/)
    expect(started).toEqual(['bucle: x'])
  })

  it('refuses a judge that is the doer, and drops the request when the brain stops', async () => {
    const { loops } = chat(() => undefined)
    await expect(loops.start({ objetivo: 'x', agente: 'dev', juez: 'dev' }, 'c1')).rejects.toThrow(/otro agente/)
    const abort = new AbortController()
    const pending = loops.start({ objetivo: 'x', agente: 'dev', comando: 'y' }, 'c1', abort.signal)
    abort.abort()
    expect(await pending).toMatch(/no quiso/)
  })
})

describe('loop example', () => {
  it('parses examples/automations/bucle-tests', async () => {
    const file = join(__dirname, '..', 'examples', 'automations', 'bucle-tests', 'automation.md')
    const spec = parseAutomationFile(await readFile(file, 'utf8'), 'bucle-tests', '/x', {
      agentIds: new Set(['dev', 'revisor']),
      repoNames: new Set(['api'])
    })
    expect(spec.loop).toMatchObject({ parallel: 2, prepare: 'npm ci', maxRounds: 4, maxCost: 2, verify: { command: 'npm test' } })
  })
})
