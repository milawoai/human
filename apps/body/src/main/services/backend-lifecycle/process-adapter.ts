import { randomBytes, randomUUID } from 'node:crypto'
import type { BackendName } from '../../../shared/backendLifecycle'
import type { BackendConfig } from './config'
import type { BackendPorts } from './ports'
import type { RuntimeCommand } from './runtime-resolver'
// @ts-expect-error Node strip-types needs a .ts extension.
import { ServiceProbe } from './health-probe.ts'
// @ts-expect-error Node strip-types needs a .ts extension.
import { waitUntil } from './deadline.ts'
// @ts-expect-error Node strip-types needs a .ts extension.
import { spawnRuntime, isRunning, signalOwnedGroup, waitExit, assertGroupGone, reapOwnedGroup, groupAlive } from './platform-process.ts'
import type { ProcessRecord } from './platform-process'
import { setTimeout as sleep } from 'node:timers/promises'
// @ts-expect-error Node strip-types needs a .ts extension.
import { safeRuntimeDiagnostic } from './runtime-diagnostics.ts'
// @ts-expect-error Node strip-types needs a .ts extension.
import { createApprovalFrames } from './job-approval-frames.ts'
import type { DesktopApprovalHooks } from './job-approval-frames'
export class ProcessBackendPorts implements BackendPorts {
  readonly probeClient: ServiceProbe
  private readonly records = new Map<BackendName, ProcessRecord>()
  private readonly commands: (name: BackendName) => RuntimeCommand
  private readonly config: BackendConfig
  private readonly log: (line: string) => void
  private readonly diagnostic: (line: string) => void
  private readonly approvals?: DesktopApprovalHooks
  private readonly ownerId = randomUUID()
  constructor(config: BackendConfig, deploymentId: string, commands: (name: BackendName) => RuntimeCommand,
    log: (line: string) => void = () => {}, diagnostic: (line: string) => void = () => {},
    approvals?: DesktopApprovalHooks) {
    this.config = config; this.commands = commands; this.log = log; this.diagnostic = diagnostic
    this.probeClient = new ServiceProbe(config, deploymentId)
    this.approvals = approvals
  }
  ownedAlive(name: BackendName): boolean { const record = this.records.get(name); return !!record && isRunning(record) }
  probe(name: BackendName, signal: AbortSignal) { return this.probeClient.probe(name, signal) }
  async launch(name: BackendName, signal: AbortSignal) {
    signal.throwIfAborted()
    if (this.config[name].policy !== 'auto') throw Error(`${name}: connect-only forbids process creation`)
    if (this.records.has(name)) throw Error(`${name}: owned process already exists`)
    const command = this.commands(name), instanceId = randomUUID(), token = randomBytes(32).toString('hex')
    const env = { ...process.env, HUMAN_RUNTIME_OWNED: '1', HUMAN_DEPLOYMENT_ID: command.deploymentId,
      PORT: String(this.config.node.port), HUMAN_PYTHON_PORT: String(this.config.python.port),
      HUMAN_NEURAL_URL: `${this.probeClient.url('node')}/neural`, HUMAN_PYTHON_URL: this.probeClient.url('python'),
      ...command.env }
    const child = spawnRuntime(command, env)
    let resolveExit!: () => void
    const exited = new Promise<void>(resolve => { resolveExit = resolve })
    child.once('exit', resolveExit); child.once('error', resolveExit)
    child.stdin.on('error', () => {})
    const record = { child, exited, instanceId, token }
    this.records.set(name, record)
    const approval = name === 'node' ? createApprovalFrames(token, instanceId,
      line => { if (child.stdin.writable) child.stdin.write(line) }, this.approvals) : undefined
    // Diagnostic subscribers receive only fixed summaries; other output goes to the redacting daily log.
    const buffers: Record<'stdout' | 'stderr', string> = { stdout: '', stderr: '' }
    const consume = (stream: 'stdout' | 'stderr', data: string) => {
      const lines = `${buffers[stream]}${data}`.split(/\r?\n/)
      buffers[stream] = lines.pop() ?? ''
      if (buffers[stream].length > 32768) buffers[stream] = ''
      for (const line of lines) {
        if (stream === 'stdout' && approval?.consume(line)) continue
        if (!safeRuntimeDiagnostic(line)) this.log(`${name} ${stream}: ${line}`)
        this.publishSafeDiagnostic(name, line)
      }
    }
    child.stdout.setEncoding('utf8').on('data', data => consume('stdout', data))
    child.stderr.setEncoding('utf8').on('data', data => consume('stderr', data))
    void exited.then(() => approval?.close())
    child.once('exit', () => {
      for (const stream of ['stdout', 'stderr'] as const) {
        if (!buffers[stream]) continue
        if (!safeRuntimeDiagnostic(buffers[stream])) this.log(`${name} ${stream}: ${buffers[stream]}`)
        this.publishSafeDiagnostic(name, buffers[stream])
      }
    })
    child.stdin.write(JSON.stringify({ type: 'bootstrap', protocolVersion: 1, ownerInstanceId: this.ownerId,
      expectedServiceInstanceId: instanceId, ownerToken: token, neuralUrl: env.HUMAN_NEURAL_URL }) + '\n')
    this.log(`${name}: spawned owned process`)
    return { instanceId }
  }
  private publishSafeDiagnostic(name: BackendName, line: string): void {
    const summary = safeRuntimeDiagnostic(line)
    if (!summary) return
    const message = `${name}: ${summary}`
    this.log(message)
    try { this.diagnostic(message) } catch { /* Diagnostics never affect process ownership. */ }
  }
  async waitReady(name: BackendName, instanceId: string, signal: AbortSignal) {
    const record = this.records.get(name)
    await waitUntil(async () => {
      if (record && !isRunning(record)) throw Error(`${name}: owned process exited during startup`)
      try { return await this.probeClient.ready(name, instanceId, signal) }
      catch (error) { signal.throwIfAborted(); return false }
    }, { now: Date.now, sleep: (ms, abort) => sleep(ms, undefined, { signal: abort }) }, signal, 120000, 500)
  }
  async synthesizePreview(text: string) {
    // @ts-expect-error Node strip-types needs a .ts extension.
    const { requestTtsSynthesis } = await import('../live2d/tts.ts')
    const record = this.records.get('node')
    if (!record || !isRunning(record)) throw Error('试听需要桌面托管的后端')
    return requestTtsSynthesis(text, async request => {
      const identity = await this.probeClient.identity('node', AbortSignal.timeout(1500))
      if (identity.instanceId !== record.instanceId) throw Error('后端实例已更换')
      const response = await fetch(`${this.probeClient.url('node')}/neural/trigger`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(120000),
        headers: { 'x-human-owner-token': record.token, 'Content-Type': 'application/json' },
        body: JSON.stringify(request)
      })
      if (!response.ok) throw Error('无法访问语音插件')
      return response.json()
    })
  }

  async requestPlanJob(action: 'tools' | 'submit' | 'status' | 'result' | 'cancel' | 'queue' | 'clear-fence' | 'history/usage' | 'history/policy-preview' | 'history/policy-save' | 'history/list' | 'history/preview' | 'history/confirm', value: unknown) {
    const record = this.records.get('node')
    if (!record || !isRunning(record)) throw Error('通用 Job 需要本次桌面启动托管的后端')
    const history = action === 'history/usage' || action === 'history/policy-preview' || action === 'history/policy-save'
      || action === 'history/list' || action === 'history/preview' || action === 'history/confirm'
    if (!history && action !== 'queue' && action !== 'tools' && action !== 'submit' && (typeof value !== 'string' || !/^[a-f0-9-]{36}$/.test(value))) {
      throw Error('任务编号无效')
    }
    const identity = await this.probeClient.identity('node', AbortSignal.timeout(1500))
    if (identity.instanceId !== record.instanceId) throw Error('后端实例已更换')
    const suffix = action === 'tools' ? '/tools' : action === 'submit' ? '' : '/' + value + (action === 'result' || action === 'cancel' ? '/' + action : '')
    const path = history ? '/runtime/jobs/' + action : action === 'queue' ? '/runtime/jobs/queue'
      : action === 'clear-fence' ? '/runtime/jobs/' + value + '/clear-fence'
      : '/runtime/plan-jobs' + suffix
    const response = await fetch(`${this.probeClient.url('node')}${path}`, {
      method: history || action === 'submit' || action === 'cancel' || action === 'clear-fence' ? 'POST' : 'GET',
      headers: { 'x-human-owner-token': record.token, 'Content-Type': 'application/json' },
      body: history || action === 'submit' ? JSON.stringify(value) : undefined,
      redirect: 'error', signal: AbortSignal.timeout(history ? 30000 : 5000)
    })
    if (!response.ok) throw Error(`无法访问通用 Job（HTTP ${response.status}）`)
    const body = await response.json()
    if (action === 'result' && body.success) {
      for (const step of body.data.steps) {
        const output = step.outputs
        if (output?.artifactKind === 'audio' && typeof output.path === 'string' &&
          /^\/tts-cache\/qwen3-mlx\/speech-[a-zA-Z0-9-]+\.wav$/.test(output.path)) {
          step.playbackUrl = new URL(output.path, this.probeClient.url('node')).href
        }
      }
    }
    return body
  }

  async requestToolsCenter(action: string, value?: unknown) {
    const record = this.records.get('node')
    if (!record || !isRunning(record)) throw Error('工作中心需要本次桌面启动托管的后端')
    const identity = await this.probeClient.identity('node', AbortSignal.timeout(1500))
    if (identity.instanceId !== record.instanceId) throw Error('后端实例已更换，请刷新重试')
    const baseUrl = this.probeClient.url('node')
    const headers = { 'x-human-owner-token': record.token, 'Content-Type': 'application/json' }
    const call = async (method: 'GET' | 'POST', path: string, payload?: unknown, timeoutMs = 8000) => {
      const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: method === 'POST' ? JSON.stringify(payload ?? {}) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!response.ok) throw Error(`无法访问工作中心接口（HTTP ${response.status}）`)
      return response.json()
    }
    const assertUuid = (id: unknown, label = '调用编号') => {
      if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id)) throw Error(`${label}无效`)
      return id
    }
    const assertToolId = (id: unknown) => {
      if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) throw Error('工具 ID 格式无效')
      return id
    }
    const attachAudioUrl = (data: unknown) => {
      if (
        data &&
        typeof data === 'object' &&
        (data as Record<string, unknown>).artifactKind === 'audio' &&
        typeof (data as Record<string, unknown>).path === 'string' &&
        /^\/tts-cache\/[a-z0-9_-]+\/speech-[a-zA-Z0-9-]+\.wav$/.test(
          String((data as Record<string, unknown>).path),
        )
      ) {
        ;(data as Record<string, unknown>).playbackUrl = new URL(
          String((data as Record<string, unknown>).path),
          baseUrl,
        ).href
      }
    }

    switch (action) {
      case 'catalog':
        return call('GET', '/runtime/tool-invocations/tools')
      case 'submit':
        return call('POST', '/runtime/tool-invocations', value, 10000)
      case 'invocations':
        return call('GET', '/runtime/tool-invocations')
      case 'job-reports':
        return call('GET', `/runtime/tool-invocations/jobs/${assertUuid(value, '任务编号')}`)
      case 'invocation':
        return call('GET', `/runtime/tool-invocations/${assertUuid(value)}`)
      case 'result': {
        const body = await call('GET', `/runtime/tool-invocations/${assertUuid(value)}/result`)
        if (body?.success) attachAudioUrl(body.data)
        return body
      }
      case 'cancel':
        return call('POST', `/runtime/tool-invocations/${assertUuid(value)}/cancel`, {})
      case 'resume':
        return call('POST', `/runtime/tool-invocations/${assertUuid(value)}/resume`, {})
      case 'grants':
        return call('GET', '/runtime/tool-invocations/grants')
      case 'set-grant':
        return call('POST', '/runtime/tool-invocations/grants', value)
      case 'approvals':
        return call('GET', '/runtime/tool-invocations/approvals')
      case 'decide-approval': {
        const req = (value && typeof value === 'object' ? value : {}) as { id?: unknown; allow?: unknown }
        return call('POST', `/runtime/tool-invocations/approvals/${assertUuid(req.id, '审批编号')}`, {
          allow: req.allow === true,
        })
      }
      case 'plugins':
        return call('GET', '/runtime/tools')
      case 'active-runtimes':
        return call('GET', '/runtime/tools/runtimes/active')
      case 'plugin-detail':
        return call('GET', `/runtime/tools/${assertToolId(value)}`)
      case 'development-preview':
        return call('POST', '/runtime/tools/development/preview', { root: value })
      case 'development-register': {
        const req = value as { token: string; replace: boolean }
        return call('POST', '/runtime/tools/development/register', { token: req.token, replace: req.replace === true })
      }
      case 'development-reload':
      case 'development-revoke': {
        const op = action === 'development-reload' ? 'reload' : 'revoke'
        return call('POST', `/runtime/tools/${assertToolId(value)}/development/${op}`, { confirm: true }, 35000)
      }
      case 'register-plugin': {
        const req = (value && typeof value === 'object' ? value : {}) as {
          toolId?: unknown
          packageName?: unknown
          origin?: unknown
        }
        return call(
          'POST',
          `/runtime/tools/${assertToolId(req.toolId)}/register`,
          { packageName: req.packageName, origin: req.origin },
          15000,
        )
      }
      case 'doctor':
        return call('POST', `/runtime/tools/${assertToolId(value)}/doctor`, {}, 15000)
      case 'enable': {
        const req = value as { toolId: string; version: string; grants: unknown[] }
        if (!req?.version || !Array.isArray(req.grants)) throw Error('请先确认能力授权')
        return call('POST', `/runtime/tools/${assertToolId(req.toolId)}/enable`,
          { version: req.version, grants: req.grants }, 15000)
      }
      case 'disable':
        return call('POST', `/runtime/tools/${assertToolId(value)}/disable`, {}, 15000)
      case 'remove':
        return call('POST', `/runtime/tools/${assertToolId(value)}/remove`, {}, 15000)
      case 'runtime':
        return call('GET', `/runtime/tools/${assertToolId(value)}/runtime`)
      case 'runtime-start': {
        const req = (value && typeof value === 'object' ? value : {}) as { toolId?: unknown; force?: unknown }
        return call(
          'POST',
          `/runtime/tools/${assertToolId(req.toolId)}/runtime/start`,
          { force: req.force === true },
          20000,
        )
      }
      case 'runtime-stop': {
        const req = (value && typeof value === 'object' ? value : {}) as {
          toolId?: unknown
          mode?: unknown
          confirm?: unknown
        }
        const payload: Record<string, unknown> = {}
        if (req.mode === 'drain' || req.mode === 'cancel') payload.mode = req.mode
        if (req.confirm === true) payload.confirm = true
        return call(
          'POST',
          `/runtime/tools/${assertToolId(req.toolId)}/runtime/stop`,
          payload,
          35000,
        )
      }
      case 'runtime-acknowledge': {
        const req = (value && typeof value === 'object' ? value : {}) as { toolId?: unknown; confirm?: unknown }
        return call('POST', `/runtime/tools/${assertToolId(req.toolId)}/runtime/acknowledge`, {
          confirm: req.confirm === true,
        })
      }
      case 'activity-snapshot': {
        const [invRes, appRes, runRes] = await Promise.all([
          call('GET', '/runtime/tool-invocations'),
          call('GET', '/runtime/tool-invocations/approvals'),
          call('GET', '/runtime/tools/runtimes/active'),
        ])
        return {
          success: true,
          data: {
            invocations: invRes?.success && Array.isArray(invRes.data) ? invRes.data : [],
            approvals: appRes?.success && Array.isArray(appRes.data) ? appRes.data : [],
            runtimes: runRes?.success && Array.isArray(runRes.data) ? runRes.data : [],
          },
        }
      }
      default:
        throw Error('工作中心操作无效')
    }
  }

  async stop(name: BackendName, child: { instanceId: string }, reason: 'restart' | 'shutdown' = 'shutdown') {
    const record = this.records.get(name)
    if (!record || record.instanceId !== child.instanceId) throw Error('Owned instance mismatch')
    const deadline = Date.now() + 7000
    let forced = false
    if (isRunning(record)) {
      try {
        const identity = await this.probeClient.identity(name, AbortSignal.timeout(1500))
        if (identity.instanceId === record.instanceId) await fetch(`${this.probeClient.url(name)}/runtime/shutdown`, {
          method: 'POST', headers: { 'x-human-owner-token': record.token }, signal: AbortSignal.timeout(1500), redirect: 'error' })
      } catch { /* A starting service may not have HTTP yet; stdin EOF still works. */ }
      record.child.stdin.end()
      if (!await waitExit(record, Math.max(0, deadline - Date.now() - 4000))) {
        forced = true
        signalOwnedGroup(record, 'SIGTERM')
        if (!await waitExit(record, 1000)) { signalOwnedGroup(record, 'SIGKILL'); await waitExit(record, 1000) }
      }
    }
    if (isRunning(record)) throw Error(`${name}: did not exit`)
    if (groupAlive(record)) forced = true
    await reapOwnedGroup(record)
    assertGroupGone(record)
    if (reason !== 'restart' && record.child.exitCode !== null && record.child.exitCode !== 0) throw Error(`${name}: exited with code ${record.child.exitCode}`)
    this.records.delete(name)
    this.log(`${name}: owned process exited (${forced ? 'forced' : 'graceful'})`)
  }
}
