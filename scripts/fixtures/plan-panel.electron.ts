import type { BrowserWindow } from 'electron'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import fixture from '../../apps/backend/test-fixtures/jq-items-tool/config/jq-items.json'

export function planPanelFixture() {
  const cap = fixture.capabilities.find(item => item.job)!
  const tool = {
    toolId: fixture.id + '.' + cap.name, version: cap.job!.version, name: '示例 · 列表统计',
    description: cap.description, inputs: { text: 'string', limit: 'number' },
    inputMeta: { ...cap.parameters, limit: { label: '上限', description: '请输入有限数字，可含小数。', placeholder: '10' } }
  }
  const tools = [
    { toolId: 'qwen3-mlx.tts.synthesize', version: '1.0', name: '语音插件', inputs: { text: 'string' } },
    tool, { ...tool, version: '2' }, { toolId: 'clock.read', version: '1', name: '读取时间', inputs: {} }
  ]
  const submissions: any[] = []
  const result = { title: '示例视频', uploader: '作者', duration: 0, webpageUrl: 'https://example.org/' + 'x'.repeat(120) }
  let reject = ''
  let failure = ''
  function request(action: string, body: any) {
    if (action === 'tools') return { success: true, data: tools }
    if (action === 'submit') {
      submissions.push(body)
      if (reject) return { success: false, code: reject, msg: 'private trace' }
      return { success: true, data: { jobId: 'task-' + submissions.length, state: 'accepted' } }
    }
    if (action === 'status' && body === 'stale-task') return { success: false, code: 'JOB_NOT_FOUND' }
    if (action === 'status') return { success: true, data: { state: 'running' } }
    if (action === 'result') {
      const stepId = submissions.at(-1).steps.at(-1).id
      const output = failure ? { error: { code: failure, message: 'private trace' } }
        : stepId === 'speech' ? { playbackUrl: 'data:audio/wav;base64,UklGRg==' }
          : { outputs: stepId === 'report' ? { report: '输入文本共有 2 个字符。' } : result }
      const state = failure ? 'failed' : 'succeeded'
      return { success: true, data: { state, steps: [{ stepId, state, ...output }] } }
    }
    throw Error('Unexpected plan action: ' + action)
  }

  async function verifyLayout(win: BrowserWindow) {
    const info = await win.webContents.executeJavaScript(`[...document.querySelectorAll('.plan-panel, .plan-field, dl')].map(el => [el.scrollWidth, el.clientWidth])`)
    assert(info.length >= 5 && info.every(([width, box]: number[]) => box > 0 && width <= box), JSON.stringify(info))
  }

  async function verify(win: BrowserWindow) {
    const js = (script: string) => win.webContents.executeJavaScript(script)
    const wait = async (expression: string) => {
      for (let i = 0; i < 80; i++) {
        if (await js(expression)) return
        await sleep(25)
      }
      throw Error('Panel timeout: ' + expression + ' ' + await js('document.body.innerText'))
    }
    const fill = (selector: string, value: string, event = 'input') => js(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      el.value = ${JSON.stringify(value)}
      el.dispatchEvent(new Event('${event}', { bubbles: true }))
    })()`)
    const choose = (index: number) => fill('.plan-panel select', JSON.stringify([tools[index].toolId, tools[index].version]), 'change')
    const click = async (label: string) => {
      await js(`(() => {
        const button = [...document.querySelectorAll('form.plan-panel button')].find(b => b.innerText === '${label}')
        if (!button || button.disabled) throw Error('Unavailable: ${label}')
        button.click()
      })()`)
      await wait("document.querySelector('form.plan-panel select')?.disabled === false")
    }
    await js("localStorage.setItem('human:agent:plan-job', 'stale-task')")
    await fill('.agent-panel > label select', 'plan', 'change')
    await wait("!localStorage.getItem('human:agent:plan-job') && document.body.innerText.includes('重启托管后端')")
    assert(!await js("document.body.innerText.includes('JOB_NOT_FOUND')"))
    await wait("document.querySelector('.plan-panel select')?.options.length === 5")
    await fill('#plan-text','你好')
    await click('提交任务')
    assert.deepEqual(submissions[0].steps.map((s: any) => s.toolId), ['text.count', 'text.report'])
    await click('获取结果')
    await wait("document.body.innerText.includes('输入文本共有 2 个字符。')")
    await choose(0)
    await fill('#plan-text','字'.repeat(2001))
    assert(await js("document.querySelector('button[type=submit]').disabled"))
    await fill('#plan-text','测试')
    await click('提交任务')
    assert.equal(submissions.at(-1).steps[0].id,'speech')
    await click('获取结果')
    await wait("document.querySelector('audio[controls]')?.src.startsWith('data:audio/')")
    await choose(3)
    await click('提交任务')
    assert.deepEqual(submissions.at(-1).steps[0].inputs,{})
    await choose(2)
    await wait("document.body.innerText.includes('统计 JSON 列表') && document.body.innerText.includes('可含小数')")
    assert.equal(await js("document.querySelector('#plan-field-0').placeholder"), '[1,2]')
    await fill('#plan-field-0','[1,2]')
    await fill('#plan-field-1','1e999')
    assert(await js("document.querySelector('button[type=submit]').disabled"))
    await fill('#plan-field-1','-2.5')
    await click('刷新工具')
    await click('提交任务')
    const plan = submissions.at(-1)
    assert.equal(plan.schemaVersion,1)
    assert.match(plan.idempotencyKey,/^[0-9a-f-]{36}$/)
    assert.deepEqual(plan.steps,[{id:'run',toolId:tool.toolId,version:'2',inputs:{text:{literal:'[1,2]'},limit:{literal:-2.5}}}])
    await click('查询状态')
    await wait("document.body.innerText.includes('正在执行')")
    reject='INVALID_URL'
    await click('提交任务')
    await wait("document.querySelector('.plan-error')?.innerText.includes('禁止访问本机或内网地址')")
    reject=''
    for (const code of ['SSRF_BLOCKED','URL_CHECK_FAILED','DEPENDENCY_MISSING','UPSTREAM_METADATA_INCOMPLETE',
      'OUTPUT_TOO_LARGE','OUTPUT_LIMIT','INVALID_OUTPUT','INVALID_INPUT','TOOL_TIMEOUT','CANCELLED','EXECUTION_ERROR']) {
      failure=code
      await click('获取结果')
      const message = await js("document.querySelector('.plan-error').innerText")
      assert(message.includes(code) && /[一-龥]/.test(message) && !message.includes('private trace'),message)
    }
    failure=''
    await click('提交任务')
    assert.notEqual(submissions.at(-1).idempotencyKey,plan.idempotencyKey)
    await click('获取结果')
    assert.deepEqual(await js("[...document.querySelectorAll('dl > div')].map(el=>[el.firstChild.innerText,el.lastChild.innerText])"),
      Object.entries(result).map(([key,value])=>[key,String(value)]))
    await verifyLayout(win)
  }
  return { request, verify, verifyLayout }
}
