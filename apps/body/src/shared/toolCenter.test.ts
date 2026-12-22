import assert from 'node:assert/strict'
import test from 'node:test'
// @ts-expect-error Node strip-types needs a .ts extension.
import { buildInitialToolValues, describeRuntimeState, extractPersistablePreferences, partitionToolFields, validateDirectToolForm, type DirectTool } from './toolCenter.ts'

const sampleTool: DirectTool = {
  toolId: 'media.download',
  version: '1.0',
  toolGroupId: 'media',
  toolGroupName: '媒体工具',
  capability: 'download',
  category: 'media',
  risk: 'controlled-write',
  name: '媒体工具 · 下载测试',
  inputs: {
    url: 'string',
    outputDir: 'string',
    quality: 'string',
    subtitles: 'boolean',
    maxRetries: 'number',
    apiToken: 'string',
  },
  inputMeta: {
    url: { label: '视频地址', required: true, persist: false },
    outputDir: { label: '保存目录', required: true, pathKind: 'directory', persist: true },
    quality: {
      label: '画质偏好',
      required: false,
      defaultValue: '1080p',
      options: ['720p', '1080p', '4k'],
      persist: true,
    },
    subtitles: { label: '自动下载字幕', required: false, defaultValue: false, persist: true },
    maxRetries: { label: '重试次数', required: false, defaultValue: 2, persist: true },
    apiToken: { label: '访问令牌', required: false, persist: true, sensitive: true },
  },
  outputs: { savedPath: 'string' },
  cancellable: true,
  planSupported: false,
}

test('partitions perRun vs persist fields and never persists perRun or sensitive fields', () => {
  const { perRunFields, persistFields } = partitionToolFields(sampleTool)
  assert.deepEqual(
    perRunFields.map(f => f.key),
    ['url', 'apiToken'],
  )
  assert.deepEqual(
    persistFields.map(f => f.key),
    ['outputDir', 'quality', 'subtitles', 'maxRetries'],
  )

  const initial = buildInitialToolValues(sampleTool, {
    url: 'https://should-never-prefill.example',
    outputDir: '/Users/demo/Downloads',
    quality: '4k',
    subtitles: true,
    apiToken: 'leaked-secret',
  })
  assert.equal(initial.url, '')
  assert.equal(initial.apiToken, '')
  assert.equal(initial.outputDir, '/Users/demo/Downloads')
  assert.equal(initial.quality, '4k')
  assert.equal(initial.subtitles, true)
  assert.equal(initial.maxRetries, '2')

  const saved = extractPersistablePreferences(sampleTool, {
    ...initial,
    url: 'https://example.org/watch?v=1',
    apiToken: 'sk-live-secret',
  })
  assert.deepEqual(saved, {
    outputDir: '/Users/demo/Downloads',
    quality: '4k',
    subtitles: true,
    maxRetries: 2,
  })
  assert.equal(Object.hasOwn(saved, 'url'), false)
  assert.equal(Object.hasOwn(saved, 'apiToken'), false)
})

test('validates and coerces L1 string, number, boolean, enum and default values', () => {
  const missingUrl = validateDirectToolForm(sampleTool, {
    url: '   ',
    outputDir: '/tmp',
    quality: '1080p',
    subtitles: false,
    maxRetries: '2',
    apiToken: '',
  })
  assert.equal(missingUrl.ok, false)

  const badEnum = validateDirectToolForm(sampleTool, {
    url: 'https://example.org/v',
    outputDir: '/tmp',
    quality: '8k',
    subtitles: true,
    maxRetries: '3',
    apiToken: '',
  })
  assert.equal(badEnum.ok, false)

  const valid = validateDirectToolForm(sampleTool, {
    url: ' https://example.org/v ',
    outputDir: '/tmp',
    quality: '',
    subtitles: true,
    maxRetries: '5',
    apiToken: '',
  })
  assert.equal(valid.ok, true)
  if (valid.ok) {
    assert.deepEqual(valid.inputs, {
      url: 'https://example.org/v',
      outputDir: '/tmp',
      quality: '1080p',
      subtitles: true,
      maxRetries: 5,
    })
  }
})

test('distinguishes expected enabled state from actual cold, warm, paused, attached and fenced states', () => {
  assert.equal(
    describeRuntimeState({ enabled: true, loaded: false, status: 'unloaded' }).actualLabel,
    '实际：按需待命（0 占用）',
  )
  assert.equal(
    describeRuntimeState({ enabled: true, loaded: true, status: 'ready' }).actualLabel,
    '实际：空闲驻留中',
  )
  assert.equal(
    describeRuntimeState({ enabled: true, loaded: true, status: 'ready', ownership: 'attached' })
      .actualLabel,
    '实际：外部服务已连接',
  )
  assert.equal(
    describeRuntimeState({ enabled: true, loaded: false, status: 'stopped', paused: true }).actualLabel,
    '实际：已手动暂停',
  )
  assert.equal(
    describeRuntimeState({ enabled: true, loaded: false, status: 'unloaded', fenced: true }).actualLabel,
    '实际：隔离待核对',
  )
})

test('ProcessBackendPorts.requestToolsCenter enforces owned instance, token, redirect=error and attaches playbackUrl', async t => {
  // @ts-expect-error Node strip-types needs a .ts extension.
  const { ProcessBackendPorts } = await import('../main/services/backend-lifecycle/process-adapter.ts')
  const host = Object.create(ProcessBackendPorts.prototype)
  const child = { pid: 88, exitCode: null, signalCode: null }
  host.records = new Map([['node', { child, instanceId: 'owned-m4', token: 'owner-m4-token' }]])
  let liveInstanceId = 'owned-m4'
  host.probeClient = {
    identity: async () => ({ instanceId: liveInstanceId }),
    url: () => 'http://127.0.0.1:12002',
  }

  const seen: Array<{ url: string; method?: string }> = []
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(options.redirect, 'error')
    assert.equal(new Headers(options.headers).get('x-human-owner-token'), 'owner-m4-token')
    seen.push({ url, method: options.method })
    if (url.endsWith('/result')) {
      return Response.json({
        success: true,
        data: { artifactKind: 'audio', path: '/tts-cache/qwen3-mlx/speech-abc123.wav', format: 'wav' },
      })
    }
    return Response.json({ success: true, data: [] })
  })

  const audioId = '11111111-2222-3333-4444-555555555555'
  const res = await host.requestToolsCenter('result', audioId)
  assert.equal(res.success, true)
  assert.equal(res.data.playbackUrl, 'http://127.0.0.1:12002/tts-cache/qwen3-mlx/speech-abc123.wav')

  const snap = await host.requestToolsCenter('activity-snapshot')
  assert.equal(snap.success, true)
  assert.equal(seen.length, 4)

  await assert.rejects(host.requestToolsCenter('plugin-detail', '../escape'), /工具 ID/)

  liveInstanceId = 'other-instance'
  await assert.rejects(host.requestToolsCenter('plugins'), /实例已更换/)
})
