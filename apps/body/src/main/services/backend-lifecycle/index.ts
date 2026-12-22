import { app, BrowserWindow, dialog } from 'electron'
import { join } from 'node:path'
import store from '../../store'
import { WindowManager } from '../../windowManager'
import { connectNeural, disconnectNeural, neuralTrigger, onNeuralStateChange } from '../neural'
import { stopHearing } from '../sense'
import { loadBackendSettings } from './settings'
import { BACKEND_CONFIG_KEY, resolveBackendConfig, backendTargets } from './config'
import { setNeuralTarget } from '../neural/impl/targets'
import { attachJobWorkspaceCatalog, projectRoot, resolveRuntime } from './runtime-resolver'
import { syncWorkspaceCatalog } from '../job-workspaces'
import { LifecycleManager } from './manager'
import { ServiceProbe } from './health-probe'
import { createLifecycleLog } from './rotating-log'
import { publishAvailability } from './availability'
import type { BackendName } from '../../../shared/backendLifecycle'
let manager: LifecycleManager | undefined
let effective: ReturnType<typeof loadBackendSettings> | undefined
let businessError: string | undefined
let configurationError: string | undefined
let quitting = false
let applying = false
let neuralListenerInstalled = false
const initialized = new Set<string>()
let startupNodeReady: ((error?: string) => void) | undefined
const log = (message: string) => createLifecycleLog(join(app.getPath('userData'), 'logs/backend-lifecycle.log'))(message)
export async function configureBackendServices(): Promise<void> {
  if (quitting) throw Error('Application is quitting')
  try { effective = loadBackendSettings(); configurationError = undefined }
  catch (error) { configurationError = String(error); throw error }
  setNeuralTarget(backendTargets(effective.config).neuralHttp)
  const root = app.isPackaged ? app.getAppPath() : projectRoot(app.getAppPath())
  await syncWorkspaceCatalog()
  const workspaceCatalogPath = join(app.getPath('userData'), 'job-workspaces.json')
  manager = new LifecycleManager(effective.config, root, name => attachJobWorkspaceCatalog(name,
    resolveRuntime(name, root, app.isPackaged), workspaceCatalogPath), {
    approvals: desktopJobApprovals,
    nodeReady: async (instance, signal) => {
      await disconnectNeural()
      signal.throwIfAborted()
      const connected = await connectNeural()
      signal.throwIfAborted()
      if (!connected.success) throw Error(connected.msg || 'Body Neural registration failed')
      if (!initialized.has(instance)) {
        initialized.add(instance)
        try {
          const result = await neuralTrigger({ kind: 'command', topic: 'brain.init.execute', payload: {} }, { timeoutMs: 10000 })
          businessError = result.success ? undefined : '业务初始化失败，请查看配置'
        } catch { businessError = '业务初始化失败，请查看配置' }
      }
    },
    unavailable: async () => { await stopHearing() },
    publish: snapshot => {
      if (snapshot.node.phase === 'ready' && startupNodeReady) {
        const notify = startupNodeReady
        startupNodeReady = undefined
        notify(businessError)
      }
      publishAvailability(snapshot)
      log(`node=${snapshot.node.phase}/${snapshot.node.ownership ?? '-'} python=${snapshot.python.phase}/${snapshot.python.ownership ?? '-'}`)
      for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.webContents.send('backend:state', snapshot)
    }, log, diagnostic: message => {
      if (!app.isPackaged) console.warn(`[backend] ${message}`)
    }
  })
  if (!neuralListenerInstalled) {
    neuralListenerInstalled = true
    onNeuralStateChange(state => {
      if (state === 'disconnected' || state === 'error') {
        const node = manager?.snapshot().node
        if (node?.instanceId) manager?.coordinator.reportDegraded('node', node.instanceId, 'Body Neural connection is unavailable')
      }
    })
  }
}
export async function startBackendServices(onBrainReady?: (error?: string) => void): Promise<void> {
  if (quitting || applying) throw Error('Application is quitting or applying configuration')
  if (!manager) throw Error('Backend configuration is not ready')
  if (onBrainReady) startupNodeReady = onBrainReady
  try { await manager.start() }
  finally { if (startupNodeReady === onBrainReady) startupNodeReady = undefined }
}
export async function closeBackendServices(): Promise<void> {
  quitting = true
  try { await manager?.close() } finally { await disconnectNeural() }
}
export async function status() { return { snapshot: manager?.snapshot(), config: effective?.config ?? resolveBackendConfig(undefined, {}, {}, []).config, sources: effective?.sources, businessError, configurationError } }
export async function retry() { await startBackendServices(); return status() }
export async function restart(name: BackendName) {
  if (quitting || applying || !manager || !['node', 'python'].includes(name)) throw Error('Invalid backend restart request')
  await manager.restart(name)
  return status()
}
export async function applyConfig(input: unknown) {
  if (applying || quitting) throw Error('Backend configuration is busy')
  applying = true
  try { return await applyBackendConfig(input) } finally { applying = false }
}
async function applyBackendConfig(input: unknown) {
  if (quitting) throw Error('Application is quitting')
  const next = resolveBackendConfig(input, {}, {}, []).persisted
  const root = app.isPackaged ? app.getAppPath() : projectRoot(app.getAppPath())
  const preflight = new ServiceProbe(next, root)
  for (const name of ['node', 'python'] as const) {
    if (effective?.config[name].port === next[name].port) continue
    const target = await preflight.probe(name, AbortSignal.timeout(2000))
    if (target.kind === 'unknown' || target.kind === 'incompatible') throw Error(target.reason)
  }
  await manager?.close()
  await disconnectNeural()
  store.set(BACKEND_CONFIG_KEY, next)
  await configureBackendServices()
  try { await manager!.start() } catch { /* Status remains available for repair. */ }
  return status()
}
export async function openSettings() { WindowManager.getInstance().showMainWindow('/pet-settings') }
import { desktopJobApprovals } from '../job-workspaces/approval-dialog'


export async function snapshot(page?: unknown) {
  if (!manager || quitting || applying) throw Error('暂时无法连接托管后端')
  return page ? manager.ports.requestPlanJob('history/list', page) : manager.ports.requestPlanJob('queue', null)
}

export async function historyUsage() {
  if (!manager || quitting || applying) throw Error('暂时无法连接托管后端')
  return manager.ports.requestPlanJob('history/usage', {})
}

export async function setRetention(value: unknown) {
  const host = manager
  if (!host || quitting || applying) throw Error('暂时无法连接托管后端')
  const preview = await host.ports.requestPlanJob('history/policy-preview', value)
  if (!preview.success) return preview
  const { policy, token, count } = preview.data
  if (policy.enabled) {
    const answer = await dialog.showMessageBox({
      type: 'warning', buttons: ['取消', '启用自动清理'], defaultId: 0, cancelId: 0,
      message: '启用后将自动永久删除历史记录，当前符合条件的有 ' + count + ' 条。',
      detail: '每天清理结束满 ' + policy.days + ' 天或超出最近 ' + policy.limit + ' 条的记录。' +
        (policy.keepFailures ? '保留失败记录。' : '失败记录也会删除。') +
        '下次检查即可开始，之后不再逐次确认。报告、审批、步骤和专属执行库一并删除。工程和共享音频不受影响。'
    })
    if (answer.response !== 1) return { success: true, data: { cancelled: true } }
  }
  if (host !== manager || quitting || applying) throw Error('托管后端已变化，请刷新设置')
  return host.ports.requestPlanJob('history/policy-save', { token })
}

export async function cleanHistory(filter: unknown) {
  const host = manager
  if (!host || quitting || applying) throw Error('暂时无法连接托管后端')
  const preview = await host.ports.requestPlanJob('history/preview', filter)
  if (!preview.success) return preview
  const { count, token, protectedCount, durableCount, filter: scope } = preview.data
  if (!count) return { success: false, msg: '没有可清理的任务，已保护 ' + protectedCount + ' 条记录。' }
  const states: Record<string,string> = { all: '全部已结束', succeeded: '已完成', failed: '失败', cancelled: '已取消' }
  const range = scope.jobId ? '任务编号 ' + scope.jobId : scope.ids ? '已勾选 ' + scope.ids.length + ' 条' : [
    states[scope.state] + '任务（含未加载的匹配记录）',
    scope.query ? '名称或编号包含「' + scope.query + '」' : '',
    scope.from == null ? '' : '从 ' + new Date(scope.from).toLocaleDateString(),
    scope.before == null ? '' : '至 ' + new Date(scope.before - 1).toLocaleDateString()
  ].filter(Boolean).join(' ')
  const answer = await dialog.showMessageBox({
    type: 'warning', buttons: ['取消', '永久删除'], defaultId: 0, cancelId: 0,
    message: '确认永久删除 ' + count + ' 条任务记录？',
    detail: [range, '已排除 ' + protectedCount + ' 条受保护记录。',
      '将删除对应报告、审批和步骤记录，以及 ' + durableCount + ' 个任务的专属执行库。保留防重复执行凭证。',
      '不会删除工程文件、音频或外部 Agent 会话。此操作无法撤销。'].join('\n')
  })
  if (answer.response !== 1) return { success: true, data: { cancelled: true } }
  if (host !== manager || quitting || applying) throw Error('托管后端已变化，请重新预览')
  const reply = await host.ports.requestPlanJob('history/confirm', { token })
  if (reply.success) {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && !win.webContents.isDestroyed() && win.webContents.getURL().includes('/chat-panel')) {
        win.webContents.send('queue:deleted', reply.data.ids)
      }
    }
  }
  return reply
}

export async function clearFence(jobId: unknown) {
  if (!manager || quitting || applying) throw Error('暂时无法连接托管后端')
  return manager.ports.requestPlanJob('clear-fence', jobId)
}

export async function synthesizePreview(text: string) {
  if (!manager) throw Error('后端未启动')
  return manager.ports.synthesizePreview(text)
}

export async function requestPlanJob(action: 'tools' | 'submit' | 'status' | 'result' | 'cancel', value: unknown) {
  if (!manager || quitting || applying) throw Error('暂时无法连接托管后端')
  if (!['tools', 'submit', 'status', 'result', 'cancel'].includes(action)) throw Error('通用 Job 操作无效')
  return manager.ports.requestPlanJob(action, value)
}

export async function requestToolsCenter(action: string, value?: unknown) {
  if (!manager || quitting || applying) throw Error('暂时无法连接托管后端')
  if (action === 'development-reload' || action === 'development-revoke') {
    const reload = action === 'development-reload'
    const answer = await dialog.showMessageBox({
      type: 'warning', buttons: ['取消', reload ? '停用并重启后端' : '撤销授权'], cancelId: 0, defaultId: 0,
      message: reload ? '确认重启整个托管后端？' : '撤销本地源码授权？',
      detail: String(value) + (reload
        ? ' 将停用，其他窗口会短暂断开。重启后请重新启用。仅重新编译入口文件可直接重载。目录、入口路径或声明变化需重新登记。'
        : ' 将停止接收新调用并移除登记，保留源码、软链接及历史记录。'),
    })
    if (answer.response !== 1) return { success: false, msg: '已取消' }
    const verifyIdle = async () => {
      const queue = await snapshot()
      const active = await manager!.ports.requestToolsCenter('invocations')
      if (!queue.success || queue.data?.limits?.managedCount !== 0 || !active.success ||
        !Array.isArray(active.data) || active.data.some((i: { state: string }) => ['waiting','running','cancelling','timing_out'].includes(i.state)))
        throw Error('后台任务或工具仍在使用，请等待结束后重试')
    }
    if (reload) await verifyIdle()
    const result = await manager.ports.requestToolsCenter(action, value)
    if (reload && result.success) {
      await verifyIdle()
      await restart('node')
    }
    return result
  }
  return manager.ports.requestToolsCenter(action, value)
}
