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
