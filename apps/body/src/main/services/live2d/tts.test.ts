import assert from 'node:assert/strict'
import { test } from 'node:test'
// @ts-expect-error Node's strip-types runner requires the .ts extension.
import { requestTtsSynthesis } from './tts.ts'

test('discovers a ready TTS plugin and unwraps Neural plus ToolResult', async () => {
  const calls: any[] = []
  const result = await requestTtsSynthesis('  你好  ', async (request) => {
    calls.push(request)
    if (request.topic === 'motor.tool.list') {
      return {
        success: true,
        data: {
          tools: [
            { id: 'offline', status: 'error', capabilities: ['tts.synthesize'] },
            { id: 'external-tts', status: 'ready', capabilities: ['tts.synthesize'] }
          ]
        }
      }
    }
    return {
      success: true,
      data: {
        success: true,
        data: {
          audioUrl: 'http://127.0.0.1:12002/tts-cache/external-tts/test.wav'
        }
      }
    }
  })
  assert.equal(result.audioUrl, 'http://127.0.0.1:12002/tts-cache/external-tts/test.wav')
  assert.deepEqual(calls[0].payload, { category: 'tts', detailed: true })
  assert.deepEqual(calls[1].payload, {
    tool: 'external-tts',
    capability: 'tts.synthesize',
    parameters: { text: '你好', format: 'wav' }
  })
})

test('rejects blank and overly long input before requesting the backend', async () => {
  const trigger = async () => {
    throw new Error('backend should not be called')
  }
  await assert.rejects(requestTtsSynthesis('  ', trigger), /请输入/)
  await assert.rejects(requestTtsSynthesis('字'.repeat(2001), trigger), /2000/)
})

test('reports missing plugin and discovery errors', async () => {
  await assert.rejects(
    requestTtsSynthesis('你好', async () => ({ success: true, data: { tools: [] } })),
    /没有可用/
  )
  await assert.rejects(
    requestTtsSynthesis('你好', async () => ({ success: false, msg: '后端未就绪' })),
    /后端未就绪/
  )
})

test('preserves nested plugin errors and rejects invalid audio URLs', async () => {
  for (const [response, pattern] of [
    [
      { success: false, data: { success: false, error: { message: '模型加载失败' } } },
      /模型加载失败/
    ],
    [{ success: true, data: { success: false, error: { message: '合成失败' } } }, /合成失败/],
    [
      {
        success: true,
        data: { success: false, error: { code: 'RESOURCE_WAIT_TIMEOUT', message: 'RESOURCE_WAIT_TIMEOUT' } }
      },
      /语音引擎正被后台任务占用/
    ],
    [
      { success: true, data: { success: false, error: { code: 'TOOL_STOPPED', message: 'TOOL_STOPPED' } } },
      /语音插件已停止/
    ],
    [{ success: true, data: { success: true, data: {} } }, /音频/],
    [{ success: true, data: { success: true, data: { audioUrl: 'javascript:bad' } } }, /音频/]
  ] as const) {
    await assert.rejects(
      requestTtsSynthesis('你好', async (request) =>
        request.topic === 'motor.tool.list'
          ? {
              success: true,
              data: { tools: [{ id: 'test', status: 'ready', capabilities: ['tts.synthesize'] }] }
            }
          : response
      ),
      pattern
    )
  }
})

test('preview authenticates discovery and synthesis only for the owned instance', async (t) => {
  // @ts-expect-error Node strip-types needs a .ts extension.
  const { ProcessBackendPorts } = await import('../backend-lifecycle/process-adapter.ts')
  const host = Object.create(ProcessBackendPorts.prototype)
  const child = { pid: 42, exitCode: null, signalCode: null }
  host.records = new Map([['node', { child, instanceId: 'owned', token: 'fixture-token' }]])
  let instanceId = 'owned'
  host.probeClient = { identity: async () => ({ instanceId }), url: () => 'http://127.0.0.1:12002' }
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(url, 'http://127.0.0.1:12002/neural/trigger')
    assert.equal(options.redirect, 'error')
    assert.equal(new Headers(options.headers).get('x-human-owner-token'), 'fixture-token')
    const { topic } = JSON.parse(String(options.body))
    calls.push(topic)
    const data = calls.length === 1
      ? { tools: [{ id: 'tts', status: 'ready', capabilities: ['tts.synthesize'] }] }
      : { success: true, data: { audioUrl: 'http://localhost/test.wav' } }
    return Response.json({ success: true, data })
  })
  assert.equal((await host.synthesizePreview('试听')).audioUrl, 'http://localhost/test.wav')
  instanceId = 'replaced'
  await assert.rejects(host.synthesizePreview('试听'), /实例已更换/)
  host.records.clear()
  await assert.rejects(host.synthesizePreview('试听'), /托管/)
  assert.deepEqual(calls, ['motor.tool.list', 'motor.tool.execute'])
})
