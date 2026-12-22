import { planPanelFixture } from './plan-panel.electron'
import { app, BrowserWindow, ipcMain } from 'electron'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { defineHandlers } from '../../apps/body/src/shared/datas/ipc'
import { themeDefinitions } from '../../apps/body/src/shared/theme'
app.setPath('userData', process.env.HUMAN_TEST_USER_DATA!)
const root = process.env.HUMAN_TEST_ROOT!
const pages = [
  ['pet-settings', '.pet-settings-page'], ['job-queue', '.queue'], ['hello', '.hello-content'],
  ['pet', '.pet-stage'], ['hearing-panel', '.hearing-panel'], ['chat-panel', '.chat-panel-container'], ['agent-panel', '.agent-panel'], ['tool-center', '.tc-root']
]
const windows: BrowserWindow[] = []
let settled = false
let submissions = 0
let failedOutput = false
const rgb = (value: string) => 'rgb(' + [1, 3, 5].map(index => parseInt(value.slice(index, index + 2), 16)).join(', ') + ')'
async function read(window: BrowserWindow, selector: string) {
  return window.webContents.executeJavaScript(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)}), root = document.documentElement;
    if (!el) return null;
    const style = getComputedStyle(el);
    return { theme: root.dataset.humanTheme, fontSize: getComputedStyle(root).fontSize,
      padding: style.paddingTop, gap: style.rowGap, radius: style.borderTopLeftRadius, color: style.color, background: style.backgroundColor, fontFamily: style.fontFamily,
      bodyBackground: getComputedStyle(document.body).backgroundColor, scheme: getComputedStyle(root).colorScheme };
  })()`)
}
async function create(page: string, selector: string) {
  const window = new BrowserWindow({ show: false, width: 1100, height: 820, transparent: ['hello', 'pet'].includes(page),
    webPreferences: { preload: join(root, 'apps/body/out/preload/index.js'), sandbox: false } })
  if (page === 'job-queue') {
    window.webContents.ipc.on('queue:ready', () => window.webContents.send('queue:refresh', true))
  }
  windows.push(window)
  await window.loadFile(join(root, 'apps/body/out/renderer/index.html'), { hash: `/${page}` })
  for (let i = 0; i < 100; i++) { if (await read(window, selector)) return window; await sleep(50) }
  throw Error(`Page did not mount: ${page}`)
}
app.whenReady().then(async () => {
  app.dock?.hide()
  try {
    // Dynamic import ensures electron-store uses the isolated userData path.
    const panel = planPanelFixture()
    let retentionAction: any
    let historyAction: unknown
    const theme = await import('../../apps/body/src/main/services/theme')
    theme.initializeTheme()
    for (const [group, methods] of Object.entries(defineHandlers)) for (const [method, config] of Object.entries(methods)) {
      const channel = `${group}-${method}`
      ipcMain.handle(channel, (_event, ...args) => {
        if (channel === 'theme-status') return { success: true, data: theme.status() }
        if (channel === 'theme-set') { try { return { success: true, data: theme.set(args[0]) } } catch (error) { return { success: false, msg: String(error) } } }
        if (channel === 'config-getConfigByKey') return { success: true, data: null }
        if (channel === 'startup-status') return { success: true, data: { revision: 0, state: 'done', message: '能力已装填', stages: [] } }
        if (channel === 'modelConfig-list') return { success: true, data: { defaultProfile: 'Demo', profiles: [
          { name: 'Demo', model: 'demo-chat', models: ['demo-chat', 'demo-reasoning'] },
          { name: 'Local', model: 'local-chat', models: ['local-chat'], baseUrl: 'http://127.0.0.1:11434' }
        ] } }
        if (channel === 'toolCenter-request' && args[0] === 'activity-snapshot')
          return { success: true, data: { invocations: [], approvals: [], runtimes: [] } }
        if (channel === 'toolCenter-request' && args[0] === 'catalog') return { success: true, data: [
          { toolId:'demo.read', version:'1', name:'读取示例', inputs:{}, outputs:{title:'string',filePath:'string'}, cancellable:true }
        ] }
        if (channel === 'toolCenter-request' && args[0] === 'submit')
          return { success:true, data:{ invocationId:'demo', jobId:'legacy', attempt: ++submissions } }
        if (channel === 'toolCenter-request' && args[0] === 'invocation')
          return { success:true, data:{ invocationId:'demo', jobId:'legacy', state: submissions === 1 ? 'succeeded' : 'running' } }
        if (channel === 'toolCenter-request' && args[0] === 'result')
          return { success:true, data:{ title:'示例工具结果', filePath:'/tmp/测试 视频/example.mp4' } }
        if (channel === 'toolCenter-request') return { success: true, data: [] }
        if (channel === 'agent-listSessions') return { success: true, data: [] }
        if (channel === 'agent-requestPlanJob' && args[0] === 'result' && args[1] === 'sample') {
          if (failedOutput) return { success: true, data: { steps: [{ stepId: 'report', error: { message: '工具执行失败' } }] } }
          return {success:true, data:{steps:[{stepId:'report', outputs:{report:'已保存的第一步'}}]}}
        }
        if (channel === 'sense-getAgentDelegationResult' && args[0] === 'legacy') {
          return { success: true, data: { report: '架构分析结论', evidence: [{ path: 'apps/backend/src/main.ts', startLine: 10, endLine: 25 }] } }
        }
        if (channel === 'agent-requestPlanJob') return panel.request(args[0], args[1])
        if (channel === 'jobQueue-clearFence' && args[0] === 'fenced') {
          return { success: true, data: { jobId: 'fenced', clearedResourceKeys: ['agent:claude'] } }
        }
        if (channel === 'jobQueue-historyUsage') return {success:true,data:{
          total: 207, pending: 0, databaseBytes: 1048576, reusableBytes: 0,
          policy: {enabled:false,days:30,limit:1000,keepFailures:true,revision:0}
        }}
        if (channel === 'jobQueue-setRetention') {
          retentionAction = args[0]
          return {success:true,data:{cancelled:true}}
        }
        if (channel === 'jobQueue-cleanHistory') {
          historyAction = args[0]
          return { success:true, data:{cancelled:true} }
        }
        if (channel === 'jobQueue-snapshot') return { success: true, data: {
          history: { total: settled ? 2 : 0, version: String(settled), offset: 0, deletable: settled ? ['sample','legacy'] : [] },
          limits: { runningCount: 1, running: 4, managedCount: 2, managed: 50 },
          resources: [{ key: 'instance:qwen3-mlx', holders: [{ class: 'interactive' }], activeCount: 1, capacity: 1, drainingCount: 0 }],
          jobs: [
            { jobId: 'sample', kind: 'execution-plan', title: '合成语音', state: settled ? 'cancelled' : 'running', source: 'test',
              createdAt: Date.now(), currentStepId: 'speech', capabilities: { canWithdraw: !settled },
              waiting: settled ? undefined : { kind: 'resource_busy', since: Date.now(), resourceKey: 'instance:qwen3-mlx', aheadCount: 1 },
              steps: [{ stepId: 'report', toolName: '生成报告', state: 'succeeded' }, { stepId: 'speech', toolName: '合成语音', state: settled ? 'skipped' : 'pending' }] },
            { jobId: 'legacy', kind: 'agent-delegation', agentId: 'Claude Code', state: settled ? 'succeeded' : 'running', createdAt: Date.now(), capabilities: { canCancel: !settled } },
            ...(settled ? [{ jobId: 'fenced', kind: 'agent-delegation', agentId: 'Claude Code', state: 'unknown', createdAt: Date.now(),
              fence: { fenceId: 'f1', resourceKeys: ['agent:claude'], fencedAt: Date.now(), reason: 'previous host exited', pid: 43210 } }] : [])
          ]
        } }
        // Business operations are disabled; this fixture checks visual state only.
        return { success: false, msg: `Theme fixture: ${channel} unavailable` }
      })
    }
    if (process.env.HUMAN_TEST_RESTORE === '1') {
      assert.equal(theme.status().id, 'paper-white')
      assert.equal(theme.status().fontScale, 1.125)
      const restored = await create('job-queue', '.queue')
      assert.equal(await restored.webContents.executeJavaScript('window.api.initialTheme.id'), 'paper-white')
      assert.equal((await read(restored, '.queue')).fontSize, '18px')
      console.log('THEME_RESTART_PASS=' + JSON.stringify(theme.status()))
      app.exit(0)
      return
    }
    assert.equal(theme.status().id, themeDefinitions.defaultTheme)
    for (const [page, selector] of pages) await create(page, selector)
    const queue = windows[pages.findIndex(([page]) => page === 'job-queue')]
    const queueText = await queue.webContents.executeJavaScript("document.querySelector('.queue').innerText")
    assert.match(queueText, /实时更新/)
    assert.match(queueText, /前方 1 项/)
    assert.match(queueText, /撤回任务/)
    for (const [id, scale] of [['dark', 1], ['light', 1.25], ['paper-white', 1.25], ['forest-night', 1], ['harbor', 1], ['dark', 1]] as const) {
      await windows[0].webContents.executeJavaScript(`(() => { const select = document.querySelector('.theme-settings select'); select.value = ${JSON.stringify(id)}; select.dispatchEvent(new Event('change', {bubbles:true})); })()`)
      await sleep(100)
      await windows[0].webContents.executeJavaScript(`(() => { const select = document.querySelectorAll('.theme-settings select')[1]; select.value = ${JSON.stringify(String(scale))}; select.dispatchEvent(new Event('change', {bubbles:true})); })()`)
      await sleep(350)
      const definition = themeDefinitions.themes[id], palette = definition.tokens
      const snapshots = await Promise.all(pages.map((page, index) => read(windows[index], page[1])))
      for (const [index, value] of snapshots.entries()) {
        assert.equal(value.theme, id, pages[index][0])
        assert.equal(value.scheme, definition.scheme, pages[index][0])
        assert.equal(value.fontSize, `${themeDefinitions.common['font-size-px'].base * scale}px`, pages[index][0])
        assert(value.fontFamily.includes('PingFang SC'), pages[index][0])
        if (['hello', 'pet'].includes(pages[index][0])) assert.equal(value.bodyBackground, 'rgba(0, 0, 0, 0)')
        else assert.equal(value.background, rgb(palette.bg), pages[index][0])
        if (['job-queue', 'pet-settings', 'agent-panel'].includes(pages[index][0])) assert.equal(value.padding, `${32 * scale}px`, pages[index][0] + ' page padding')
        if (pages[index][0] === 'pet-settings') assert.equal(value.gap, `${24 * scale}px`)
        if (pages[index][0] === 'hello') assert.equal(value.radius, '16px')
        if (pages[index][0] !== 'pet') assert.equal(value.color, rgb(palette.text), pages[index][0])
      }
      const panelPadding = await windows[4].webContents.executeJavaScript("getComputedStyle(document.querySelector('.panel-body')).paddingTop")
      assert.equal(panelPadding, `${16 * scale}px`)
      const infoButton = await windows[0].webContents.executeJavaScript(`(() => { const style = getComputedStyle(document.querySelector('.p-button-info')); return [style.backgroundColor, style.color]; })()`)
      assert.deepEqual(infoButton, [rgb(palette['info-soft']), rgb(palette.info)])
      writeFileSync(`/private/tmp/human-theme-${id}.png`, (await windows[1].webContents.capturePage()).toPNG())
      if (id === 'harbor') writeFileSync('/private/tmp/human-s6-harbor.png', (await queue.webContents.capturePage()).toPNG())
      console.log('THEME_SYNC_PASS=' + JSON.stringify({ id, scale, pages: snapshots.length }))
    }
    const agent = windows[pages.findIndex(([page]) => page === 'agent-panel')]
    agent.setSize(540, 700)
    const center = windows[pages.findIndex(([page]) => page === 'tool-center')]
    await center.webContents.executeJavaScript("document.querySelector('.tb-action-bar button[type=submit]').click()")
    await sleep(350)
    center.webContents.send('tools:refresh', true)
    await sleep(500)
    assert.match(await center.webContents.executeJavaScript("document.querySelector('.tc-root').innerText"), /示例工具结果/)
    const saved = await center.webContents.executeJavaScript("document.querySelector('.tb-kv-grid').innerText")
    for (const text of ['本地保存路径', '/tmp/测试 视频/example.mp4', '复制', '打开位置'])
      assert(saved.includes(text), text)
    const centerJs = (code: string) => center.webContents.executeJavaScript(code)
    const tab = (index: number) => centerJs(`document.querySelectorAll('.tc-tab')[${index}].click()`)
    assert.equal(await centerJs("document.querySelectorAll('.tc-tab').length"), 3)
    await tab(1)
    await sleep(250)
    assert.match(await centerJs("document.querySelector('.tc-tab.active').innerText"), /后台任务.*2/)
    await centerJs("document.querySelector('.queue header button[aria-expanded]').click()")
    await centerJs(`(() => {
      const field = document.querySelector('.queue input[type=search]')
      field.value = '保留条件'
      field.dispatchEvent(new Event('input', {bubbles:true}))
    })()`)
    await tab(2)
    assert(await centerJs("!!document.querySelector('.pm-shell').offsetHeight"))
    await tab(0)
    assert.equal(await centerJs("document.querySelector('.tb-kv-grid').innerText"), saved)
    await centerJs("document.querySelector('.tb-action-bar button[type=submit]').click()")
    await sleep(200)
    await centerJs("document.querySelector('.tb-action-bar .tb-secondary-btn').click()")
    await sleep(550)
    assert.equal(submissions, 2)
    assert.equal(await centerJs("document.querySelector('.queue input[type=search]').value"), '保留条件')
    assert.match(await centerJs("document.querySelector('.queue aside').innerText"), /Claude Code/)
    assert.match(await centerJs("document.querySelector('.tc-tab.active').innerText"), /后台任务/)
    console.log('WORK_CENTER_PASS=three tabs, result and filter retained, same job selected without resubmission')
    await panel.verify(agent)
    writeFileSync('/private/tmp/human-plan-dark.png', (await agent.webContents.capturePage()).toPNG())
    const spatialOverride = await windows[1].webContents.insertCSS(':root { --human-space-page: 48px !important; }')
    assert.equal((await read(windows[1], '.queue')).padding, '48px')
    await windows[1].webContents.removeInsertedCSS(spatialOverride)
    // Read computed layout at a small viewport and largest text size.
    theme.set({ id: 'paper-white', fontScale: 1.25 })
    windows[1].setSize(640, 640)
    await sleep(350)
    await panel.verifyLayout(agent)
    writeFileSync('/private/tmp/human-plan-light.png', (await agent.webContents.capturePage()).toPNG())
    console.log('THEME_PLAN_PANEL_PASS=two-step report, stale task, errors, dark and large light')
    const layout = await windows[1].webContents.executeJavaScript(`(() => {
      const root = document.querySelector('.queue'), card = document.querySelector('.queue aside');
      return { padding: getComputedStyle(card).paddingTop, radius: getComputedStyle(card).borderTopLeftRadius,
        direction: getComputedStyle(document.querySelector('.queue .columns')).flexDirection,
        width: root.scrollWidth, viewport: root.clientWidth };
    })()`)
    assert.equal(layout.padding, '30px'); assert.equal(layout.radius, '12px')
    assert.equal(layout.direction, 'column'); assert(layout.width <= layout.viewport, JSON.stringify(layout))
    writeFileSync('/private/tmp/human-theme-layout-narrow.png', (await windows[1].webContents.capturePage()).toPNG())
    console.log('THEME_LAYOUT_PASS=' + JSON.stringify(layout))
    settled = true
    queue.webContents.send('queue:refresh', true)
    const visible = async (selector: string, text: string) => {
      for (let i = 0; i < 60; i++) {
        if (await queue.webContents.executeJavaScript('document.querySelector(' + JSON.stringify(selector) + ')?.innerText.includes(' + JSON.stringify(text) + ')')) return
        await sleep(50)
      }
      throw Error('Queue did not display ' + text)
    }
    await visible('.queue footer', '查看结果')
    await queue.webContents.executeJavaScript("document.querySelector('.queue footer button').click()")
    await visible('.queue .output', '已保存的第一步')
    failedOutput = true
    await queue.webContents.executeJavaScript("document.querySelector('.queue footer button').click()")
    await visible('.queue .output', '工具执行失败')
    assert.doesNotMatch(await queue.webContents.executeJavaScript("document.querySelector('.queue .output').innerText"), /没有可展示/)
    await queue.webContents.executeJavaScript("Array.from(document.querySelectorAll('.queue .row')).find(b => b.innerText.includes('结果未知')).click()")
    await visible('.queue footer', '解除资源隔离')
    assert.match(await queue.webContents.executeJavaScript("document.querySelector('.queue aside').textContent"), /PID 43210/)
    await queue.webContents.executeJavaScript("Array.from(document.querySelectorAll('.queue .row')).find(b => b.innerText.includes('已完成')).click()")
    await visible('.queue footer', '查看结果')
    await queue.webContents.executeJavaScript("document.querySelector('.queue footer button').click()")
    await visible('.queue .output', '架构分析结论')
    await visible('.queue .output', '参考证据 · 1 处')
    assert.match(await queue.webContents.executeJavaScript("document.querySelector('.queue .output').textContent"), /apps\/backend\/src\/main\.ts:10-25/)
    const errors: string[] = []
    queue.webContents.on('console-message', (_event, _level, message) => errors.push(message))
    await queue.webContents.executeJavaScript("document.querySelector('.queue footer .delete').click()")
    await sleep(200)
    assert.deepEqual(historyAction, { jobId:'legacy' })
    await queue.webContents.executeJavaScript("document.querySelector('.record input[type=checkbox]').click()")
    await visible('.queue .history','删除已选')
    await queue.webContents.executeJavaScript("document.querySelector('.queue .history .delete').click()")
    await sleep(200)
    assert.deepEqual(historyAction, {ids:['sample']})
    await queue.webContents.executeJavaScript("document.querySelector('.queue header button[aria-expanded]').click()")
    await visible('.queue .filters','应用筛选')
    const filterLayout = () => queue.webContents.executeJavaScript(`(() => {
      const form = document.querySelector('.queue .filters')
      const rect = form.getBoundingClientRect()
      const controls = [...form.querySelectorAll('input,select,button')]
      return { height: rect.height, count: controls.length,
        fits: form.scrollHeight <= form.clientHeight + 1 && controls.every(control => {
          const box = control.getBoundingClientRect()
          return box.top >= rect.top && box.bottom <= rect.bottom && box.left >= rect.left && box.right <= rect.right
        }) }
    })()`)
    const basic = await filterLayout()
    assert(basic.fits, JSON.stringify(basic))
    await queue.webContents.executeJavaScript(`(() => {
      const period = document.querySelector('.filters select[aria-label="完成日期"]')
      period.value = 'custom'
      period.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
    const custom = await filterLayout()
    writeFileSync('/private/tmp/human-filter-expanded.png', (await queue.webContents.capturePage()).toPNG())
    assert(custom.fits && custom.count === basic.count + 2 && custom.height > basic.height, JSON.stringify(custom))
    console.log('THEME_FILTER_LAYOUT_PASS=' + JSON.stringify({basic,custom}))
    assert(await queue.webContents.executeJavaScript("document.querySelector('.queue .history .delete:last-child').disabled"))
    await queue.webContents.executeJavaScript("document.querySelector('.queue .filters button').click()")
    await sleep(300)
    await queue.webContents.executeJavaScript("document.querySelector('.queue .history .delete').click()")
    await sleep(200)
    assert.equal(await queue.webContents.executeJavaScript("document.querySelector('.filters select[aria-label=完成日期]')?.value"), 'custom')
    assert.deepEqual(historyAction, {state:'all',query:''})
    console.log('THEME_QUEUE_HISTORY_PASS=true')
    await queue.webContents.executeJavaScript("location.hash = '/hello'")
    for (let i = 0; i < 60 && !await read(queue, '.hello-content'); i++) await sleep(50)
    assert(await read(queue, '.hello-content'))
    await queue.webContents.executeJavaScript("location.hash = '/job-queue'")
    await visible('.queue header', '实时更新')
    assert.doesNotMatch(errors.join(' '), /off is not a function|unmounted hook/)
    console.log('THEME_QUEUE_REMOUNT_PASS=true')
    const settings = windows[0].webContents
    await settings.executeJavaScript("Array.from(document.querySelectorAll('.tab-button')).find(b => b.innerText.includes('Job 授权目录')).click()")
    for (let i=0;i<60 && !await read(windows[0], '.retention form');i++) await sleep(50)
    assert.match(await settings.executeJavaScript("document.querySelector('.retention').innerText"), /当前已关闭/)
    await settings.executeJavaScript("document.querySelector('.retention input[type=checkbox]').click()")
    await sleep(150)
    await settings.executeJavaScript("document.querySelector('.retention form').requestSubmit()")
    await sleep(200)
    assert.equal(retentionAction.enabled,true)
    assert.equal(retentionAction.keepFailures,true)
    assert.equal(retentionAction.days,30)
    assert.equal(retentionAction.limit,1000)
    assert.match(await settings.executeJavaScript("document.querySelector('.retention').innerText"), /原设置仍生效/)
    console.log('THEME_RETENTION_PASS=true')
    const before = theme.status()
    assert.throws(() => theme.set({ id: 'invalid', fontScale: 1 }))
    assert.deepEqual(theme.status(), before)
    theme.set({ id: 'paper-white', fontScale: 1.125 })
    const late = await create('job-queue', '.queue')
    assert.equal((await read(late, '.queue')).theme, 'paper-white')
    await late.webContents.reload()
    await sleep(400)
    assert.equal((await read(late, '.queue')).fontSize, '18px')
    console.log('THEME_INHERIT_PASS=' + JSON.stringify(theme.status()))
    app.exit(0)
  } catch (error) { console.error(error); app.exit(1) }
})
