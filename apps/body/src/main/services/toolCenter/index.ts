import { BrowserWindow, app, dialog } from 'electron'
import type { OpenDialogOptions } from 'electron'
import { is } from '@electron-toolkit/utils'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import { io } from 'socket.io-client'
import { TOPIC } from 'neural-topics'
import { getNeuralTarget, onNeuralTargetChanged } from '../neural/impl/targets'
import { projectRoot } from '../backend-lifecycle/runtime-resolver'

let panel: BrowserWindow | undefined
let replayStatus: (() => void) | undefined
let currentTab: 'toolbox' | 'queue' | 'manage' = 'toolbox'

function observe(send: (online: boolean) => void) {
  const socket = io(getNeuralTarget(), { transports: ['websocket'], forceNew: true })
  const topics = [
    TOPIC.MOTOR_JOB_CHANGED,
    TOPIC.MOTOR_JOB_SETTLED,
    TOPIC.MOTOR_JOB_QUEUE_CHANGED,
    'motor.tool.started',
    'motor.tool.completed',
    'motor.tool.failed',
  ]
  socket.on('connect', () =>
    socket.emit('register', {
      actor: {
        actorId: 'body-tools-' + crypto.randomUUID(),
        runtime: 'electron',
        system: 'body',
        module: 'tool-center',
      },
    }),
  )
  socket.on('registered', () => socket.emit('subscribe', { topics, kinds: ['event'] }))
  socket.on('subscribed', data => send(Boolean(data?.success)))
  socket.on('message', message => {
    if (topics.includes(message?.topic)) send(true)
  })
  socket.on('disconnect', () => send(false))
  socket.on('connect_error', () => send(false))
  socket.on('error', () => send(false))
  const heartbeat = setInterval(() => {
    if (socket.connected) socket.emit('heartbeat')
  }, 30000)
  return () => {
    clearInterval(heartbeat)
    socket.removeAllListeners()
    socket.disconnect()
  }
}

export async function openCenter(options?: { tab?: 'toolbox' | 'queue' | 'manage' }) {
  if (options?.tab === 'toolbox' || options?.tab === 'queue' || options?.tab === 'manage') {
    currentTab = options.tab
  }
  if (panel && !panel.isDestroyed()) {
    if (panel.isMinimized()) panel.restore()
    panel.show()
    panel.focus()
    if (options?.tab) panel.webContents.send('tools:tab', currentTab)
    replayStatus?.()
    return { opened: true, tab: currentTab }
  }
  currentTab = options?.tab ?? 'toolbox'
  const window = new BrowserWindow({
    title: 'Human · 工作中心',
    width: 1160,
    height: 820,
    minWidth: 680,
    minHeight: 540,
    show: false,
    autoHideMenuBar: true,
    webPreferences: { preload: join(__dirname, '../preload/index.js'), sandbox: false },
  })
  panel = window
  let subscribed = false
  const replay = () => {
    if (!window.isDestroyed()) {
      window.webContents.send('tools:refresh', subscribed)
      window.webContents.send('queue:refresh', subscribed)
    }
  }
  const update = (online: boolean) => {
    subscribed = online
    replay()
  }
  replayStatus = replay
  window.webContents.ipc.on('tools:ready', () => {
    replay()
    window.webContents.send('tools:tab', currentTab)
  })
  window.webContents.ipc.on('queue:ready', replay)
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  let stop = observe(update)
  const unsubscribe = onNeuralTargetChanged(() => {
    stop()
    update(false)
    stop = observe(update)
  })
  window.once('closed', () => {
    unsubscribe()
    stop()
    if (panel === window) {
      panel = undefined
      replayStatus = undefined
    }
  })
  window.once('ready-to-show', () => window.show())
  const query = `?tab=${currentTab}`
  try {
    if (is.dev && process.env.ELECTRON_RENDERER_URL) {
      await window.loadURL(`${process.env.ELECTRON_RENDERER_URL}/#/tool-center${query}`)
    } else {
      await window.loadFile(join(__dirname, '../renderer/index.html'), {
        hash: `/tool-center${query}`,
      })
    }
  } catch (error) {
    if (!window.isDestroyed()) {
      window.destroy()
      throw error
    }
  }
  return { opened: true, tab: currentTab }
}

export async function pickPath(options?: { kind?: 'directory' | 'file'; defaultPath?: string }) {
  const kind = options?.kind === 'file' ? 'file' : 'directory'
  const picker: OpenDialogOptions = {
    title: kind === 'file' ? '选择已存在的普通文件' : '选择已存在的目录',
    properties: kind === 'file' ? ['openFile'] : ['openDirectory', 'createDirectory'],
    ...(typeof options?.defaultPath === 'string' && options.defaultPath
      ? { defaultPath: options.defaultPath }
      : {}),
  }
  const parent = BrowserWindow.getFocusedWindow() ?? panel
  const result = parent ? await dialog.showOpenDialog(parent, picker) : await dialog.showOpenDialog(picker)
  if (result.canceled || !result.filePaths[0]) {
    return { canceled: true }
  }
  const resolved = realpathSync.native(result.filePaths[0])
  const stat = statSync(resolved)
  if (kind === 'directory' && !stat.isDirectory()) throw Error('请选择已存在的文件夹')
  if (kind === 'file' && !stat.isFile()) throw Error('请选择已存在的普通文件')
  return { canceled: false, path: resolved }
}

// Read-only manifest inspection of a folder under managed roots; zero plugin code execution.
export async function pickPluginPackage() {
  const installedRoot = join(homedir(), '.ai_secretary', 'plugins', 'node_modules')
  const repoToolsRoot = app.isPackaged
    ? ''
    : join(projectRoot(app.getAppPath()), 'packages', 'human-tools')
  const defaultDir =
    (existsSync(installedRoot) && installedRoot) ||
    (repoToolsRoot && existsSync(repoToolsRoot) && repoToolsRoot) ||
    homedir()
  const parent = BrowserWindow.getFocusedWindow() ?? panel
  const result = parent
    ? await dialog.showOpenDialog(parent, {
        title: '选择已落位的插件包目录（含 package.json 与 config/<toolId>.json）',
        defaultPath: defaultDir,
        properties: ['openDirectory'],
      })
    : await dialog.showOpenDialog({
        title: '选择已落位的插件包目录（含 package.json 与 config/<toolId>.json）',
        defaultPath: defaultDir,
        properties: ['openDirectory'],
      })
  if (result.canceled || !result.filePaths[0]) return { canceled: true }
  const dir = realpathSync.native(result.filePaths[0])
  const inside = (root: string) => existsSync(root) && dir.startsWith(realpathSync.native(root) + sep)

  const readManifest = (path: string) => {
    const file = realpathSync.native(path)
    if (!file.startsWith(dir + sep)) throw Error('插件清单路径超出所选包')
    const stat = statSync(file)
    if (!stat.isFile() || stat.size > 1024 * 1024) throw Error('插件清单无效或超过 1 MiB')
    try { return JSON.parse(readFileSync(file, 'utf8')) }
    catch { throw Error('插件清单 JSON 格式错误') }
  }
  const pkgPath = join(dir, 'package.json')
  const configDir = join(dir, 'config')
  if (!existsSync(pkgPath) || !existsSync(configDir)) {
    throw Error('所选目录缺少 package.json 或 config/ 子目录')
  }
  if (!realpathSync.native(configDir).startsWith(dir + sep)) throw Error('配置目录超出所选包')
  const pkg = readManifest(pkgPath) as { name?: unknown }
  if (typeof pkg.name !== 'string' || !pkg.name.trim()) {
    throw Error('package.json 缺少有效的包名称（name）')
  }
  // Native pickers may return the real target rather than the selected symlink.
  const name = pkg.name.trim()
  if (name.includes('..') || !/^(?:@[a-z0-9][a-z0-9._-]{0,127}\/)?[a-z0-9][a-z0-9._-]{0,127}$/.test(name))
    throw Error('插件包名无效')
  const installed = join(installedRoot, name)
  const isInstalled = existsSync(installed) && realpathSync.native(installed) === dir
  const isBundled = !isInstalled && Boolean(repoToolsRoot && inside(repoToolsRoot))
  if (!isInstalled && !isBundled) throw Error('请先安装或链接此包，未安装的源码可选择本地开发包')
  const configs = readdirSync(configDir).filter(name => name.endsWith('.json'))
  if (!configs.length) throw Error('config/ 目录下未找到工具配置 JSON 文件')
  const cfg = readManifest(join(configDir, configs[0])) as {
    id?: unknown
    name?: unknown
  }
  const toolId = typeof cfg.id === 'string' && cfg.id ? cfg.id : configs[0].slice(0, -5)
  const origin: 'bundled' | 'installed' = isBundled ? 'bundled' : 'installed'
  return {
    canceled: false,
    toolId,
    packageName: pkg.name.trim(),
    origin,
    displayName: typeof cfg.name === 'string' ? cfg.name : toolId,
  }
}
