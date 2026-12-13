import { app, BrowserWindow, dialog, ipcMain, nativeImage, safeStorage, shell } from 'electron'
import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import chokidar from 'chokidar'
import {
  SKINS,
  USER_JOB_ID,
  type ChatMessage,
  type AgentState,
  type AppStatus,
  type ConversationState,
  type IncomingFile,
  type JobSettings,
  type LoopDecision,
  type NotificationSettings,
  PERMISSION_MODES,
  type PermissionAnswer,
  type PermissionMode,
  type PermissionRule,
  type ProviderId,
  type RepoStatus,
  type ResumeMode,
  type SkinId
} from '@shared/types'
import { BrainOrchestrator, type RunOptions } from './brain/orchestrator'
import { isInside, PermissionGate } from './brain/permissions'
import { ClaudeProvider } from './brain/providers/claude'
import { CopilotProvider } from './brain/providers/copilot'
import { COPILOT_MISSING } from './brain/providers/toolmap'
import type { BrainProvider } from './brain/providers/types'
import { CANONICAL_TOOLS, loadAgents, type AgentRecord } from './brain/registry'
import { ConversationStore } from './brain/sessions'
import { UsageStore } from './brain/usage'
import {
  cleanRule,
  defaultConfig,
  jobsOf,
  loadConfig,
  readRawConfig,
  updateConfigFile,
  updateReposInFile,
  type AppConfig
} from './config'
import { defaultHomeDir, ensureHome, homePaths } from './home'
import { emptyCatalog, loadMcp, type McpCatalog } from './mcp'
import { agentReposText, REPO_NAME_RE, reposFor, usesFiles } from './repos'
import { runAutomation } from './automations/runner'
import { AutomationManager, type Watcher } from './automations/scheduler'
import { loadAutomations } from './automations/spec'
import { findCustomSound, SOUND_BASENAME, SOUND_EXTENSIONS } from './alerts'
import { Notifier } from './notifier'
import { JobManager } from './jobs/manager'
import { runLoopAutomation } from './loops/automation'
import { ChatLoops } from './loops/chat'
import { TriageInbox } from './loops/inbox'
import type { LoopDeps } from './loops/runner'
import { TaskStore } from './tasks'

const here = dirname(fileURLToPath(import.meta.url))

// Shipped with the app: the brain prompt, built-in agents and examples.
const appRoot = app.getAppPath()
const brainDir = join(appRoot, 'brain')
const builtinAgentsDir = join(brainDir, 'agents')
const examplesAgentsDir = join(appRoot, 'examples', 'agents')

// The user's own folder: agents, config, MCP servers, memory, workspace.
const home = homePaths(defaultHomeDir())

// Custom notification sound (sonidos/aviso.mp3…).
const soundsDir = join(home.root, 'sonidos')

// Private app state. Electron names this folder after the app; keep using the
// one from before the rename to AgentIQ when only that one exists.
{
  const appData = app.getPath('appData')
  const current = app.getPath('userData')
  const legacy = ['cesar-brain', 'Cesar Brain'].map((n) => join(appData, n)).find((p) => existsSync(p))
  if (!existsSync(current) && legacy) app.setPath('userData', legacy)
}
const keyFile = join(app.getPath('userData'), 'api-key.bin')
// Full output of background jobs.
const jobLogsDir = join(app.getPath('userData'), 'trabajos')
// Git worktrees of loops that work on several tasks at once (removed when each task ends).
const worktreesDir = join(app.getPath('userData'), 'worktrees')

let win: BrowserWindow | undefined
let agents: AgentRecord[] = []
let mcp: McpCatalog = emptyCatalog()
let config: AppConfig = defaultConfig()
let problems: string[] = []
let repoStatus: RepoStatus[] = []
let apiKey: string | undefined
let automations: AutomationManager | undefined
let jobs: JobManager | undefined
let loopsRef: ChatLoops | undefined
let customSound: string | undefined

const copilotProvider = new CopilotProvider()
const providers: Record<ProviderId, BrainProvider> = {
  claude: new ClaudeProvider(() => apiKey),
  copilot: copilotProvider
}

function send(channel: string, payload: unknown): void {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
}

/** Warnings that only matter for the chosen provider. */
function providerWarnings(): string[] {
  if (config.provider !== 'copilot') return []
  return agents.flatMap((a) => {
    const missing = (a.spec.tools ?? []).filter((t) => COPILOT_MISSING.has(t))
    return missing.length ? [`${a.info.id}: con Copilot no existe ${missing.join(', ')}; usará solo el resto.`] : []
  })
}

/** Re-reads config.json, mcp.json and every agent.md. */
async function reload(): Promise<void> {
  const loaded = await loadConfig(home.configFile)
  config = loaded.config
  mcp = await loadMcp(home.mcpFile)
  const mcpList = Object.keys(mcp.servers)
  const sharedRules = await readFile(join(brainDir, 'estilo.md'), 'utf8').catch(() => '')
  const result = await loadAgents(
    [
      { dir: builtinAgentsDir, builtin: true },
      { dir: home.agentsDir, builtin: false }
    ],
    new Set(mcpList),
    {
      AGENTS_DIR: home.agentsDir,
      MCP_SERVERS: mcpList.length ? mcpList.join(', ') : '(ninguno; se añaden en mcp.json)',
      MCP_FILE: home.mcpFile,
      TOOLS: CANONICAL_TOOLS.join(', '),
      USER: config.userName || 'el usuario',
      AUTOMATIONS_DIR: home.automationsDir,
      REPOS: config.repos.length ? config.repos.map((r) => r.name).join(', ') : '(ninguno; se añaden en Ajustes)'
    },
    sharedRules
  )
  agents = result.agents
  const disabled = new Set(config.disabledAgents)
  for (const agent of agents) if (disabled.has(agent.info.id)) agent.info.disabled = true

  // Repos: tell each agent that works with files which ones it may use.
  const repoNames = new Set(config.repos.map((r) => r.name))
  const repoProblems: string[] = []
  for (const agent of agents) {
    const unknown = (agent.spec.repos ?? []).filter((n) => !repoNames.has(n))
    if (unknown.length) repoProblems.push(`${agent.info.id}: repos que no existen en config.json: ${unknown.join(', ')}`)
    if (!usesFiles(agent.spec.tools)) continue
    const text = agentReposText(reposFor(config.repos, agent.spec.repos))
    if (text) agent.spec.prompt = `${agent.spec.prompt}\n\n${text}`
  }
  repoStatus = await Promise.all(
    config.repos.map(async (r) => ({
      name: r.name,
      path: r.path,
      write: r.write,
      exists: await stat(r.path).then((s) => s.isDirectory()).catch(() => false)
    }))
  )
  for (const r of repoStatus) if (!r.exists) repoProblems.push(`repo "${r.name}": no existe la carpeta ${r.path}`)

  const autoLoad = await loadAutomations(home.automationsDir, {
    agentIds: new Set(agents.map((a) => a.info.id)),
    repoNames,
    vars: { USER: config.userName || 'el usuario' }
  })
  automations?.setSpecs(autoLoad.automations)
  customSound = await findCustomSound(soundsDir)

  problems = [
    ...(loaded.error ? [loaded.error] : []),
    ...(loaded.warnings ?? []),
    ...mcp.errors,
    ...result.errors,
    ...autoLoad.errors,
    ...repoProblems,
    ...providerWarnings()
  ]
  for (const p of problems) console.warn('[config]', p)
  send('agents', agents.map((a) => a.info))
  send('status', status())
}

let busy = (): boolean => false
let conversation = (): ConversationState => ({ id: '' })

function status(): AppStatus {
  return {
    hasApiKey: Boolean(apiKey),
    busy: busy(),
    conversation: conversation(),
    provider: config.provider,
    skin: config.skin,
    notifications: config.notifications,
    permissions: config.permissions,
    jobs: config.jobs,
    ...(customSound ? { customSound } : {}),
    homeDir: home.root,
    workspaceDir: home.workspaceDir,
    agentsDir: home.agentsDir,
    automationsDir: home.automationsDir,
    problems,
    repos: repoStatus
  }
}

async function loadApiKey(): Promise<void> {
  try {
    apiKey = safeStorage.decryptString(await readFile(keyFile))
  } catch {
    apiKey = undefined
  }
}

async function saveApiKey(key: string): Promise<void> {
  const trimmed = key.trim()
  if (!trimmed) {
    apiKey = undefined
    await rm(keyFile, { force: true })
    return
  }
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('El sistema no ofrece cifrado para guardar la clave.')
  }
  await mkdir(dirname(keyFile), { recursive: true })
  await writeFile(keyFile, safeStorage.encryptString(trimmed))
  apiKey = trimmed
}

/** Copies an incoming file into workspace/inbox and returns its new path. */
async function receiveFile(file: IncomingFile): Promise<string> {
  const safeName = basename(file.name).replace(/[<>:"|?*\x00-\x1f]/g, '_') || 'archivo'
  const target = join(home.inboxDir, `${Date.now()}-${safeName}`)
  if (file.path) await copyFile(file.path, target)
  else if (file.data) await writeFile(target, Buffer.from(file.data))
  else throw new Error(`No pude leer el archivo ${file.name}`)
  return target
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 360,
    minHeight: 480,
    backgroundColor: '#1b1c2b',
    title: 'AgentIQ',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(here, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false // ESM preload scripts cannot run sandboxed
    }
  })

  // Links from agent answers open in the real browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    const devUrl = process.env.ELECTRON_RENDERER_URL
    if (!devUrl || !url.startsWith(devUrl)) event.preventDefault()
  })

  if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void win.loadFile(join(here, '../renderer/index.html'))
}

async function main(): Promise<void> {
  // Windows shows toasts only for an app with an id.
  if (process.platform === 'win32') app.setAppUserModelId('com.agentiq.app')
  await app.whenReady()
  await ensureHome(home, examplesAgentsDir)
  await loadApiKey()

  const sessions = new ConversationStore(
    join(app.getPath('userData'), 'conversations'),
    join(app.getPath('userData'), 'session.json')
  )
  await sessions.load()
  const usage = new UsageStore(join(app.getPath('userData'), 'usage.json'))
  await usage.load()
  const tasks = new TaskStore(join(app.getPath('userData'), 'tasks.json'))
  await tasks.load()
  // Every Copilot quota reading feeds the days with what really rose.
  copilotProvider.onQuota = (used, resetsAt) => void usage.observeQuota(used, resetsAt).catch(() => undefined)
  /** Reads the plan limits outside a run when the provider can (free); at most every 30 s. */
  let limitsReadAt = 0
  const refreshLimits = async (): Promise<void> => {
    const provider = providers[config.provider]
    if (!provider.readLimits || Date.now() - limitsReadAt < 30_000) return
    limitsReadAt = Date.now()
    const read = await provider.readLimits()
    if (!read) return
    await usage.setLimits(provider.id, read.limits, read.available, read.plan)
    send('usage', usage.snapshot())
  }
  /** Runs a task change and tells the window. */
  const taskAction = async (action: () => Promise<unknown>): Promise<void> => {
    await action()
    send('tasks', tasks.snapshot())
  }
  const notifier = new Notifier({
    getWindow: () => win,
    getSettings: () => config.notifications,
    soundsDir,
    send
  })
  const agentName = (id: string): string => agents.find((a) => a.info.id === id)?.info.name ?? id
  const gate = new PermissionGate(
    (request) => {
      send('permission', request)
      notifier.permission(request, agentName(request.agentId))
    },
    (id) => send('permission-resolved', id)
  )
  /** Adds one rule to config.json `permissions` (skipping exact duplicates) and reloads. */
  const addPermissionRule = async (kind: 'allow' | 'deny', rule: PermissionRule): Promise<void> => {
    const clean = cleanRule(rule)
    if (!clean) throw new Error('La regla necesita una herramienta.')
    const current = config.permissions
    const same = (r: PermissionRule): boolean =>
      r.tool === clean.tool && r.pattern === clean.pattern && r.agent === clean.agent
    if (current[kind].some(same)) return
    await updateConfigFile(home.configFile, { permissions: { ...current, [kind]: [...current[kind], clean] } })
    await reload()
  }

  // Bubbles of robots and of agents working for an automation; they go idle by themselves.
  const idleTimers = new Map<string, NodeJS.Timeout>()
  const think = (agentId: string, state: AgentState, text: string): void => {
    clearTimeout(idleTimers.get(agentId))
    idleTimers.delete(agentId)
    send('thought', { agentId, state, text, ts: Date.now() })
    if (state === 'done' || state === 'error') {
      idleTimers.set(
        agentId,
        setTimeout(() => send('thought', { agentId, state: 'idle', text: '', ts: Date.now() }), 4000)
      )
    }
  }
  const watchFolder: Watcher = (spec, onChange) => {
    const target = spec.watch?.repo
      ? config.repos.find((r) => r.name === spec.watch?.repo)?.path
      : spec.watch?.folder
        ? join(home.workspaceDir, spec.watch.folder)
        : undefined
    if (!target) return undefined
    const watcher = chokidar
      .watch(target, {
        ignoreInitial: true,
        depth: 5,
        ignored: (path: string) => /[\\/](\.git|node_modules)([\\/]|$)/.test(path)
      })
      .on('all', (_event, file) => onChange(file))
    return () => void watcher.close()
  }
  // «Pendiente de ti»: what loops could not finish.
  const inbox = new TriageInbox(join(app.getPath('userData'), 'loop-inbox.json'), (items) => send('inbox', items))
  await inbox.load()
  const addToInbox: LoopDeps['inbox'] = {
    add: async (item) => {
      const added = await inbox.add(item)
      notifier.inbox(added)
      return added
    }
  }
  /** What an automation or a loop needs to run agents and commands unattended. */
  const runnerDeps = (progress: (text: string) => void): LoopDeps => ({
    workspaceDir: home.workspaceDir,
    readableDirs: [home.agentsDir, builtinAgentsDir, home.automationsDir],
    worktreesDir,
    inbox: addToInbox,
    getConfig: () => config,
    getAgents: () => agents,
    getMcp: () => mcp,
    getProvider: () => providers[config.provider],
    think,
    progress,
    recordUsage: async (tokens, result) => {
      await usage.recordRun(
        tokens,
        result.sessionId,
        result.sessionCostUsd,
        false,
        result.premiumRequests,
        result.premiumByAgent
      )
      if (result.premiumAudit) {
        await usage.addAudit({ ts: Date.now(), source: 'automatización', failed: result.failed, ...result.premiumAudit })
      }
      send('usage', usage.snapshot())
    }
  })
  automations = new AutomationManager({
    stateFile: join(app.getPath('userData'), 'automations.json'),
    runsDir: join(app.getPath('userData'), 'automation-runs'),
    watch: watchFolder,
    events: {
      changed: (list) => send('automations', list),
      run: (run) => {
        send('automation-run', run)
        const closing = run.steps.find((s) => s.kind === 'cierre')
        if (closing) notifier.loop(automations?.list().find((a) => a.id === run.automationId)?.name ?? run.automationId, run.ok, closing.output)
      },
      think: (id, state, text) => think(id, state, text)
    },
    execute: (spec, trigger, detail, signal, progress, loopProgress) =>
      spec.loop
        ? runLoopAutomation(spec, trigger, detail, runnerDeps(progress), signal, loopProgress)
        : runAutomation(spec, trigger, detail, runnerDeps(progress), signal)
  })
  await automations.load()
  const manager = automations

  // Long commands (mvn test…) run here, outside the brain's turn.
  /** Finished jobs with "auto" on, waiting for the brain to be free. */
  const autoQueue: string[] = []
  let drainAuto = (): void => {}
  const jobManager = new JobManager({
    logsDir: jobLogsDir,
    getSettings: () => config.jobs,
    events: {
      update: (job) => send('job', job),
      removed: (id) => send('job-removed', id),
      finished: (job, headline) => {
        notifier.job(job, headline)
        if (job.autoContinue && job.status !== 'stopped') {
          autoQueue.push(job.id)
          drainAuto()
        }
      }
    }
  })
  jobs = jobManager
  // Loops the brain starts from the chat: the user confirms each one; it runs as a job.
  const chatLoops = new ChatLoops({
    loopDeps: () => runnerDeps(() => undefined),
    context: () => ({
      agentIds: new Set(agents.filter((a) => !a.info.disabled).map((a) => a.info.id)),
      repoNames: new Set(config.repos.map((r) => r.name))
    }),
    jobs: jobManager,
    request: (req) => {
      send('loop-request', req)
      notifier.loopRequest(req.goal)
    },
    resolved: (id) => send('loop-resolved', id)
  })
  loopsRef = chatLoops
  const brain = new BrainOrchestrator(
    {
      workspaceDir: home.workspaceDir,
      brainPromptFile: join(brainDir, 'brain.md'),
      memoryFile: home.memoryFile,
      readableDirs: [home.agentsDir, builtinAgentsDir, home.automationsDir, jobLogsDir],
      getAgents: () => agents,
      getMcp: () => mcp,
      getConfig: () => config,
      getProvider: () => providers[config.provider],
      usage,
      jobs: jobManager,
      loops: chatLoops,
      // Only chat messages count for the timed task; automations do not.
      onRunUsage: (u) => taskAction(() => tasks.addRun(u)),
      beforeDelegation: (agentId) => manager.beforeDelegation(agentId),
      addAllowRule: (rule) => addPermissionRule('allow', rule)
    },
    sessions,
    gate,
    {
      thought: (event) => send('thought', event),
      delta: (text) => send('delta', text),
      message: (message) => {
        send('message', message)
        notifier.message(message)
      },
      busy: (isBusy) => {
        send('busy', isBusy)
        if (!isBusy) send('status', status())
      },
      usage: (snapshot) => send('usage', snapshot)
    }
  )
  busy = () => brain.busy
  conversation = () => brain.conversationState()
  /** The run in progress, so switching conversation can wait for it to stop. */
  let running: Promise<void> | undefined
  const settle = async (): Promise<void> => {
    brain.stop()
    await running
  }
  /** Starts a brain run without waiting for it; progress and the answer arrive as events. */
  const startRun = (text: string, paths: string[], opts: RunOptions = {}): void => {
    running = brain
      .run(text, paths, opts)
      .catch((err) => {
        console.error('[cerebro]', err)
      })
      .finally(() => {
        running = undefined
        drainAuto()
      })
  }
  // A finished "auto" job goes to the brain as soon as it is free, if its conversation is still open.
  drainAuto = (): void => {
    if (running || brain.busy) return
    while (autoQueue.length) {
      const id = autoQueue.shift()!
      const job = jobManager.get(id)
      if (!job || job.consumed || job.conversationId !== sessions.id) continue
      const brief = jobManager.consume(id)
      startRun(brief.prompt, [], {
        cheap: true,
        display: brief.display,
        note: `Enviado automáticamente al terminar el trabajo #${id}.`
      })
      return
    }
  }

  await reload()
  let reloadTimer: NodeJS.Timeout | undefined
  chokidar
    .watch([home.agentsDir, home.automationsDir, home.configFile, home.mcpFile, builtinAgentsDir, join(brainDir, 'estilo.md')], {
      ignoreInitial: true,
      depth: 2
    })
    .on('all', () => {
      clearTimeout(reloadTimer)
      reloadTimer = setTimeout(() => void reload(), 300)
    })

  ipcMain.handle('agents:get', () => agents.map((a) => a.info))
  ipcMain.handle('automations:get', () => manager.list())
  ipcMain.handle('automations:runs', (_e, id: string) => manager.runs(String(id)))
  ipcMain.handle('automations:approve', (_e, id: string) => manager.approve(String(id)))
  ipcMain.handle('automations:enabled', (_e, id: string, enabled: boolean) => manager.setEnabled(String(id), enabled === true))
  ipcMain.handle('automations:run', (_e, id: string) => manager.runNow(String(id)))
  ipcMain.handle('automations:stop', (_e, id: string) => manager.stop(String(id)))
  ipcMain.handle('history:get', () => sessions.messages)
  ipcMain.handle('usage:get', () => usage.snapshot())
  ipcMain.handle('usage:refresh', async () => {
    await refreshLimits()
    return usage.snapshot()
  })
  ipcMain.handle('status:get', () => status())
  ipcMain.handle('provider:check', () => providers[config.provider].auth())
  ipcMain.handle('repos:add', async () => {
    const options = { title: 'Elige la carpeta del repositorio', properties: ['openDirectory' as const] }
    const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    const folder = picked.filePaths[0]
    if (picked.canceled || !folder) return undefined
    let added: string | undefined
    await updateReposInFile(home.configFile, (repos) => {
      const base = basename(folder).replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 36) || 'repo'
      let name = base
      for (let i = 2; repos[name]; i++) name = `${base}-${i}`
      // New repos start read-only; write access is a deliberate choice.
      repos[name] = { ruta: folder.replace(/\\/g, '/'), acceso: 'lectura' }
      added = name
    })
    await reload()
    return added
  })
  ipcMain.handle('repos:access', async (_e, name: string, write: boolean) => {
    if (!REPO_NAME_RE.test(String(name))) return
    await updateReposInFile(home.configFile, (repos) => {
      if (repos[name]) repos[name] = { ...repos[name], acceso: write === true ? 'escritura' : 'lectura' }
    })
    await reload()
  })
  ipcMain.handle('repos:remove', async (_e, name: string) => {
    await updateReposInFile(home.configFile, (repos) => {
      delete repos[String(name)]
    })
    await reload()
  })
  ipcMain.handle('agents:enabled', async (_e, id: string, enabled: boolean) => {
    const agentId = String(id)
    if (!agents.some((a) => a.info.id === agentId)) throw new Error(`Agente desconocido: ${agentId}`)
    // Read the list as written, so ids of agents that are missing right now are kept.
    const raw = await readRawConfig(home.configFile)
    const current = Array.isArray(raw.disabledAgents)
      ? raw.disabledAgents.filter((x): x is string => typeof x === 'string')
      : []
    const next = enabled === true ? current.filter((x) => x !== agentId) : [...new Set([...current, agentId])]
    await updateConfigFile(home.configFile, { disabledAgents: next })
    await reload()
  })
  ipcMain.handle('skin:set', async (_e, skin: SkinId) => {
    if (!Object.hasOwn(SKINS, skin)) throw new Error(`Aspecto desconocido: ${String(skin)}`)
    if (skin === config.skin) return
    await updateConfigFile(home.configFile, { skin })
    await reload()
  })
  ipcMain.handle('notifications:set', async (_e, settings: NotificationSettings) => {
    const enabled = settings?.enabled !== false
    const sound = ['sistema', 'ninguno', 'personalizado'].includes(settings?.sound) ? settings.sound : 'sistema'
    await updateConfigFile(home.configFile, { notifications: { enabled, sound } })
    await reload()
  })
  ipcMain.handle('notifications:pick-sound', async () => {
    const options: Electron.OpenDialogOptions = {
      title: 'Elige el sonido de los avisos',
      properties: ['openFile'],
      filters: [{ name: 'Sonido', extensions: SOUND_EXTENSIONS }]
    }
    const picked = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    const source = picked.filePaths[0]
    if (picked.canceled || !source) return undefined
    const ext = extname(source).slice(1).toLowerCase()
    if (!SOUND_EXTENSIONS.includes(ext)) throw new Error(`Formato no admitido: usa ${SOUND_EXTENSIONS.join(', ')}.`)
    await mkdir(soundsDir, { recursive: true })
    for (const old of SOUND_EXTENSIONS) await rm(join(soundsDir, `${SOUND_BASENAME}.${old}`), { force: true })
    const name = `${SOUND_BASENAME}.${ext}`
    await copyFile(source, join(soundsDir, name))
    await updateConfigFile(home.configFile, { notifications: { ...config.notifications, sound: 'personalizado' } })
    await reload()
    return name
  })
  ipcMain.handle('notifications:test', () => notifier.test())
  ipcMain.handle('badge:set', (_e, dataUrl: string | null, count: number) => {
    if (!win || win.isDestroyed() || process.platform !== 'win32') return
    const image = typeof dataUrl === 'string' && dataUrl.startsWith('data:image/png') ? nativeImage.createFromDataURL(dataUrl) : null
    win.setOverlayIcon(image, image ? `${Number(count) || 0} pendientes` : '')
  })
  ipcMain.handle('provider:set', async (_e, provider: ProviderId) => {
    if (provider !== 'claude' && provider !== 'copilot') throw new Error(`Proveedor desconocido: ${String(provider)}`)
    if (provider === config.provider) return
    if (brain.busy) throw new Error('Espera a que el Cerebro termine antes de cambiar de proveedor.')
    await updateConfigFile(home.configFile, { provider })
    // A provider session cannot move to another provider: start a new
    // conversation (the old one stays in the history and resumes with a summary).
    await sessions.startNew()
    await usage.clearLimits()
    send('reset', null)
    send('usage', usage.snapshot())
    await reload()
  })
  ipcMain.handle('brain:send', async (_e, prompt: string, files: IncomingFile[], jobIds: string[] = []) => {
    const text = String(prompt ?? '').trim()
    const ids = Array.isArray(jobIds) ? jobIds.map(String) : []
    if (!text && files.length === 0 && ids.length === 0) return
    const paths = await Promise.all(files.map(receiveFile))
    // Job results travel as file paths; the chat shows one line per job, not the output.
    const briefs = ids.flatMap((id) => (jobManager.get(id) ? [jobManager.consume(id)] : []))
    const ask = text || (briefs.length ? 'Revisa el resultado y dime qué ha pasado.' : 'Revisa los archivos adjuntos.')
    // Not awaited: progress and the final answer arrive as events.
    startRun(
      [ask, ...briefs.map((b) => b.prompt)].join('\n\n'),
      paths,
      briefs.length
        ? {
            display: [text, ...briefs.map((b) => b.display)].filter(Boolean).join('\n'),
            // Nothing but job results: read them with a model that costs no premium request.
            ...(text ? {} : { cheap: true })
          }
        : {}
    )
  })
  ipcMain.handle('tasks:get', () => tasks.snapshot())
  ipcMain.handle('tasks:start', (_e, name: string) => taskAction(() => tasks.start(String(name ?? ''))))
  ipcMain.handle('tasks:stop', () => taskAction(() => tasks.stop()))
  ipcMain.handle('tasks:pause', () => taskAction(() => tasks.pause()))
  ipcMain.handle('tasks:resume', () => taskAction(() => tasks.resume()))
  ipcMain.handle('tasks:rename', (_e, id: string, name: string) =>
    taskAction(() => tasks.rename(String(id), String(name ?? '')))
  )
  ipcMain.handle('tasks:remove', (_e, id: string) => taskAction(() => tasks.remove(String(id))))
  // `!command` from the input: the user's own command, run without the brain (no model, no cost).
  ipcMain.handle('jobs:run', async (_e, command: string, repoName?: string) => {
    const cmd = String(command ?? '').trim()
    if (!cmd) throw new Error('Escribe el comando después de !')
    let cwd = home.workspaceDir
    if (repoName) {
      const repo = config.repos.find((r) => r.name === String(repoName))
      if (!repo) throw new Error(`No hay ningún repo llamado "${String(repoName)}" en Ajustes.`)
      cwd = repo.path
    }
    const job = jobManager.start({ conversationId: sessions.id, agentId: USER_JOB_ID, command: cmd, cwd })
    const note: ChatMessage = {
      role: 'user',
      text: `!${repoName ? `@${String(repoName)} ` : ''}${cmd}`,
      note: `Lanzado en segundo plano como trabajo #${job.id}, sin pasar por el Cerebro.`,
      ts: Date.now()
    }
    await sessions.add(note)
    send('message', note)
  })
  ipcMain.handle('provider:free-model', () => providers[config.provider].freeModel?.(config))
  ipcMain.handle('jobs:list', () => jobManager.list(sessions.id))
  ipcMain.handle('jobs:stop', (_e, id: string) => jobManager.stop(String(id)))
  ipcMain.handle('jobs:dismiss', (_e, id: string) => jobManager.dismiss(String(id)))
  ipcMain.handle('jobs:auto', (_e, id: string, auto: boolean) => {
    jobManager.setAuto(String(id), auto === true)
    const job = jobManager.get(String(id))
    // Turned on after it already finished: send it now.
    if (auto === true && job && job.status !== 'running' && job.status !== 'stopped' && !job.consumed) {
      autoQueue.push(job.id)
      drainAuto()
    }
  })
  ipcMain.handle('jobs:open-log', async (_e, id: string) => {
    const job = jobManager.get(String(id))
    if (job && isInside(job.logFile, jobLogsDir)) await shell.openPath(job.logFile)
  })
  ipcMain.handle('loops:decide', (_e, id: string, decision: LoopDecision) => {
    const d = (decision ?? {}) as LoopDecision
    const clean: LoopDecision = { ok: d.ok === true }
    if (typeof d.maxRounds === 'number') clean.maxRounds = d.maxRounds
    if (typeof d.maxCost === 'number') clean.maxCost = d.maxCost
    chatLoops.decide(String(id), clean)
  })
  ipcMain.handle('inbox:get', () => inbox.list())
  ipcMain.handle('inbox:dismiss', (_e, id: string) => inbox.dismiss(String(id)))
  ipcMain.handle('inbox:open', async (_e, id: string, what: 'estado' | 'parche') => {
    const item = inbox.get(String(id))
    const target = what === 'parche' ? item?.patchPath : item?.statePath
    if (target && isInside(target, home.workspaceDir)) await shell.openPath(target)
  })
  ipcMain.handle('jobs:settings', async (_e, settings: JobSettings) => {
    await updateConfigFile(home.configFile, { jobs: jobsOf(settings) })
    await reload()
  })
  ipcMain.handle('brain:stop', () => brain.stop())
  ipcMain.handle('brain:new', async () => {
    await settle()
    await sessions.startNew()
    send('status', status())
  })
  ipcMain.handle('conversations:list', (_e, query?: string) => sessions.list(String(query ?? '')))
  ipcMain.handle('conversations:open', async (_e, id: string) => {
    await settle()
    if (!(await sessions.open(String(id)))) throw new Error('Esa conversación ya no existe.')
    send('status', status())
    return sessions.messages
  })
  ipcMain.handle('conversations:rename', async (_e, id: string, title: string) => {
    await sessions.rename(String(id), String(title ?? ''))
  })
  ipcMain.handle('conversations:delete', async (_e, id: string) => {
    if (String(id) === sessions.id) await settle()
    await sessions.remove(String(id))
    send('status', status())
  })
  ipcMain.handle('conversations:resume-mode', (_e, mode?: ResumeMode) => {
    sessions.forcedMode = mode === 'full' || mode === 'summary' ? mode : undefined
    send('status', status())
  })
  ipcMain.handle('apikey:set', (_e, key: string) => saveApiKey(String(key ?? '')))
  ipcMain.handle('permission:respond', (_e, id: string, answer: PermissionAnswer) => {
    if (answer?.allow !== true) return gate.respond(String(id), { allow: false })
    const remember = answer.remember
    if (remember === 'conversation') return gate.respond(String(id), { allow: true, remember })
    const rule = remember && typeof remember === 'object' ? cleanRule(remember.rule) : undefined
    gate.respond(String(id), rule ? { allow: true, remember: { rule } } : { allow: true })
  })
  ipcMain.handle('permissions:set-mode', async (_e, mode: PermissionMode) => {
    if (!Object.hasOwn(PERMISSION_MODES, mode)) throw new Error(`Modo de permisos desconocido: ${String(mode)}`)
    if (mode === config.permissions.mode) return
    await updateConfigFile(home.configFile, { permissions: { ...config.permissions, mode } })
    await reload()
  })
  ipcMain.handle('permissions:add-rule', (_e, kind: string, rule: PermissionRule) => {
    if (kind !== 'allow' && kind !== 'deny') throw new Error(`Tipo de regla desconocido: ${String(kind)}`)
    return addPermissionRule(kind, rule)
  })
  ipcMain.handle('permissions:remove-rule', async (_e, kind: string, index: number) => {
    if (kind !== 'allow' && kind !== 'deny') throw new Error(`Tipo de regla desconocido: ${String(kind)}`)
    const list = config.permissions[kind]
    if (!Number.isInteger(index) || index < 0 || index >= list.length) return
    const next = list.filter((_r, i) => i !== index)
    await updateConfigFile(home.configFile, { permissions: { ...config.permissions, [kind]: next } })
    await reload()
  })
  ipcMain.handle('path:open', async (_e, target: string) => {
    // Only folders the app owns can be opened from the UI.
    if (isInside(target, home.root)) await shell.openPath(target)
  })

  createWindow()
  // The bar should be right from the start, not only after the first message.
  void refreshLimits()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('will-quit', () => {
  loopsRef?.cancelAll()
  automations?.dispose()
  jobs?.dispose()
  void Promise.all(Object.values(providers).map((p) => p.dispose?.()))
})

void main()
