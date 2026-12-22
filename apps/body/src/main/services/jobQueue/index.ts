import { BrowserWindow } from 'electron'
import { is } from '@electron-toolkit/utils'
import { join } from 'node:path'
import { io } from 'socket.io-client'
import { TOPIC } from 'neural-topics'
import { getNeuralTarget, onNeuralTargetChanged } from '../neural/impl/targets'

let panel: BrowserWindow | undefined
let replayStatus: (() => void) | undefined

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
  socket.on('connect', () => socket.emit('register', {
    actor: { actorId: 'body-queue-' + crypto.randomUUID(), runtime: 'electron', system: 'body', module: 'job-queue' }
  }))
  socket.on('registered', () => socket.emit('subscribe', { topics, kinds: ['event'] }))
  socket.on('subscribed', data => send(Boolean(data?.success)))
  socket.on('message', message => { if (topics.includes(message?.topic)) send(true) })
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

export async function openQueue() {
  if (panel && !panel.isDestroyed()) {
    if (panel.isMinimized()) panel.restore()
    panel.show()
    panel.focus()
    replayStatus?.()
    return
  }
  const window = new BrowserWindow({
    title: 'Human · 后台任务', width: 1080, height: 790, minWidth: 620, minHeight: 510,
    show: false, autoHideMenuBar: true,
    webPreferences: { preload: join(__dirname, '../preload/index.js'), sandbox: false }
  })
  panel = window
  let subscribed = false
  const replay = () => {
    if (!window.isDestroyed()) window.webContents.send('queue:refresh', subscribed)
  }
  const update = (online: boolean) => {
    subscribed = online
    replay()
  }
  // The lazy route may mount after Socket.IO has already subscribed.
  replayStatus = replay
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
  try {
    if (is.dev && process.env.ELECTRON_RENDERER_URL) {
      await window.loadURL(process.env.ELECTRON_RENDERER_URL + '/#/job-queue')
    } else {
      await window.loadFile(join(__dirname, '../renderer/index.html'), { hash: '/job-queue' })
    }
  } catch (error) {
    if (!window.isDestroyed()) { window.destroy(); throw error }
  }
}
