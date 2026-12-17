<script setup lang="ts">
import { computed, inject, onMounted, onUnmounted, ref } from 'vue'
import type { IpcProxy } from '@renderer/plugin/ipc'
import { groups, group, label, title, resourceStatus, waitReason } from '@shared/jobQueue'
import type { Snapshot, Job } from '@shared/jobQueue'

const ipc = inject<IpcProxy>('ipc')!
const data = ref<Snapshot>()
const selected = ref('')
const active = computed(() => data.value?.jobs.find(j => j.jobId === selected.value))
const sections = computed(() => groups.map((name, i) => ({
  name, items: data.value?.jobs.filter(j => group(j) === i) ?? []
})))
const error = ref('')
const feedback = ref('')
const busy = ref(false)
const online = ref(false)
const loading = ref(false)
const result = ref<{
  report?: string
  evidence?: { path: string; startLine?: number; endLine?: number }[]
  steps?: { stepId: string; playbackUrl?: string; outputs?: Record<string,unknown>; error?: {message:string} }[]
}>()
const time = (t: number) => new Date(t).toLocaleString('zh-CN', {hour12:false})
function select(id: string) {
  selected.value = id
  result.value = undefined
  feedback.value = ''
}
function subtitle(job: Job) {
  const index = job.steps?.findIndex(s => s.stepId === job.currentStepId) ?? -1
  const source = job.source === 'test' ? '工具测试' : job.source || job.agentId || '工作区'
  return source + (index < 0 ? '' : ' · 第 ' + (index+1) + '/' + job.steps!.length + ' 步')
}

let pending = false
let closed = false
let timer: ReturnType<typeof setTimeout> | undefined
let fallback: ReturnType<typeof setInterval>
async function refresh() {
  if (closed) return
  if (loading.value) { pending = true; return }
  loading.value = true
  try {
    const reply = await ipc.jobQueue.snapshot()
    if (!reply.success) throw Error(reply.msg || '无法查询任务')
    const snapshot: Snapshot = reply.data
    data.value = snapshot
    if (!active.value) select(snapshot.jobs[0]?.jobId || '')
    error.value = ''
  } catch (e) {
    error.value = e instanceof Error ? e.message : '无法连接托管后端'
  } finally {
    loading.value = false
    if (pending) { pending = false; schedule() }
  }
}
function schedule() {
  if (!timer && !closed) timer = setTimeout(() => { timer = undefined; void refresh() }, 120)
}
function notify(_: unknown, connected?: boolean) {
  if (connected !== undefined) online.value = connected
  schedule()
}
let stopRefresh: (() => void) | undefined
onMounted(() => {
  stopRefresh = window.electron.ipcRenderer.on('queue:refresh', notify)
  window.electron.ipcRenderer.send('queue:ready')
  window.addEventListener('focus', schedule)
  fallback = setInterval(() => { if (!online.value || error.value) schedule() }, 6000)
  void refresh()
})
onUnmounted(() => {
  closed = true
  clearTimeout(timer)
  clearInterval(fallback)
  window.removeEventListener('focus', schedule)
  stopRefresh?.()
})
async function act(action: 'cancel'|'continue'|'result'|'clear-fence') {
  const job = active.value
  if (!job || busy.value || error.value) return
  if (action === 'cancel') {
    const verb = job.capabilities?.canWithdraw ? '撤回' : '取消'
    if (!window.confirm('确认' + verb + '「' + title(job) + '」？')) return
  }
  if (action === 'clear-fence') {
    if (!job.fence) return
    const target = job.fence.resourceKeys.join('、')
    if (!window.confirm('请确认外部进程或模型调用已完全停止，再解除「' + target + '」的资源隔离。确认继续？')) return
  }
  busy.value = true
  feedback.value = ''
  try {
    const reply = action === 'clear-fence'
      ? await ipc.jobQueue.clearFence(job.jobId)
      : action === 'continue'
        ? await ipc.agent.continueDurableJob({jobId:job.jobId,seq:job.seq})
        : job.kind === 'execution-plan'
          ? await ipc.agent.requestPlanJob(action, job.jobId)
          : action === 'result' ? await ipc.sense.getAgentDelegationResult(job.jobId)
            : await ipc.sense.cancelAgentDelegationJob(job.jobId)
    if (selected.value !== job.jobId) return
    if (!reply.success) throw Error(reply.msg || '操作未完成')
    if (action === 'result') result.value = reply.data
  } catch (e) {
    if (selected.value === job.jobId) feedback.value = e instanceof Error ? e.message : '操作失败'
  } finally {
    busy.value = false
    schedule()
  }
}
</script>
<template>
  <main class="queue">
    <header>
      <h1>后台任务</h1>
      <small role="status">{{ error ? '连接异常' : online ? '实时更新' : '定时刷新' }}</small>
      <button :disabled="loading" @click="refresh">刷新</button>
    </header>
    <p v-if="error" class="warn" role="alert">{{ error }}。请检查桌面托管的后端。{{ data ? '当前显示上次快照。' : '' }}</p>
    <template v-if="data">
      <section class="strip">
        <strong>执行中 {{ data.limits.runningCount }} / {{ data.limits.running }}</strong>
        <span>排队 {{ sections[1].items.length }}</span>
        <span>需处理 {{ sections[2].items.length }}</span>
        <span>在管 {{ data.limits.managedCount }} / {{ data.limits.managed }}</span>
        <details v-if="data.resources.length">
          <summary>资源占用 · {{ data.resources.length }}</summary>
          <p v-for="r in data.resources" :key="r.key">
            {{ r.key }}　{{ r.activeCount + r.drainingCount }} / {{ r.capacity }} · {{ resourceStatus(r) }}
          </p>
        </details>
      </section>
      <div v-if="!data.jobs.length" class="empty">暂无后台任务。提交任务后，可在这里查看进度和结果。</div>
      <div v-else class="columns">
        <section class="list" aria-label="任务列表">
          <template v-for="section in sections" :key="section.name">
            <h3 v-if="section.items.length">{{ section.name }}　{{ section.items.length }}</h3>
            <button v-for="job in section.items" :key="job.jobId" class="row"
              :aria-pressed="job.jobId === selected" @click="select(job.jobId)">
              <span><strong>{{ title(job) }}</strong><small>{{ subtitle(job) }} · {{ group(job)===1 ? waitReason(job,data.resources) : time(job.finishedAt || job.createdAt) }}</small></span>
              <b :class="{alert: [1,2,3].includes(group(job)), failed: job.state==='failed'}">{{ group(job)===1 ? '排队中' : label(job.state) }}</b>
            </button>
          </template>
        </section>
        <aside v-if="active" :key="active.jobId" aria-label="任务详情">
          <small>{{ subtitle(active) }}</small>
          <h2>{{ title(active) }}</h2>
          <div :class="{warn: group(active)!==4 && group(active)!==0}">
            {{ waitReason(active,data.resources) }}
            <small v-if="group(active)===1">自 {{ time(active.waiting?.since ?? active.enqueuedAt) }} 起等待 · 预计耗时未知</small>
          </div>
          <h3 v-if="active.steps?.length">执行步骤</h3>
          <ol v-if="active.steps?.length">
            <li v-for="step in active.steps" :key="step.stepId">
              {{ step.toolName || step.toolId || step.stepId }} · {{ label(step.state) }}
            </li>
          </ol>
          <details><summary>任务信息</summary>
            <p>提交于 {{ time(active.createdAt) }}</p>
            <p v-if="active.timeoutRequestedAt">超时于 {{ time(active.timeoutRequestedAt) }}</p>
            <p v-if="active.fence">隔离资源：{{ active.fence.resourceKeys.join('、') }}</p>
            <p v-if="active.fence">隔离于 {{ time(active.fence.fencedAt) }}<template v-if="active.fence.pid"> · PID {{ active.fence.pid }}</template></p>
            <small>{{ active.jobId }}</small>
          </details>
          <footer>
            <button v-if="active.fence" :disabled="busy || !!error" @click="act('clear-fence')">解除资源隔离</button>
            <button v-if="active.capabilities?.canContinue" :disabled="busy || !!error" @click="act('continue')">继续</button>
            <button v-if="active.capabilities?.canWithdraw || active.capabilities?.canCancel" :disabled="busy || !!error" @click="act('cancel')">
              {{ active.capabilities.canWithdraw ? '撤回' : '取消' }}任务
            </button>
            <button v-if="group(active)===4 || (active.kind==='execution-plan' && active.state==='unknown')" :disabled="busy || !!error" @click="act('result')">查看结果</button>
          </footer>
          <p v-if="feedback" role="alert">{{ feedback }}</p>
          <section v-if="result" class="output">
            <h3>执行结果</h3>
            <p v-if="result.report">{{ result.report }}</p>
            <details v-if="result.evidence?.length">
              <summary>参考证据 · {{ result.evidence.length }} 处</summary>
              <ul>
                <li v-for="(item, idx) in result.evidence" :key="item.path + ':' + idx">
                  {{ item.path }}<template v-if="item.startLine">:{{ item.startLine }}<template v-if="item.endLine && item.endLine !== item.startLine">-{{ item.endLine }}</template></template>
                </li>
              </ul>
            </details>
            <template v-for="step in result.steps" :key="step.stepId">
              <p v-if="step.error">{{ step.error.message }}</p>
              <audio v-if="step.playbackUrl" controls :src="step.playbackUrl" @error="feedback='音频已过期或无法播放'" />
              <p v-else-if="step.outputs">{{ Object.values(step.outputs).join(' · ') }}</p>
            </template>
            <p v-if="!result.report && !result.evidence?.length && !result.steps?.some(s => s.outputs || s.error || s.playbackUrl)">没有可展示的输出。</p>
          </section>
        </aside>
      </div>
    </template>
    <p v-else-if="loading">正在读取后台任务…</p>
  </main>
</template>
<style scoped>
.queue {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  height: 100vh;
  padding: var(--human-space-page);
  background: var(--human-bg);
  color: var(--human-text);
  font: var(--human-text-sm)/1.6 var(--human-font-body);
  overflow-wrap: anywhere;
}
header, footer, .strip, .row { display: flex; align-items: center; gap: var(--human-spacing-3); }
header, .strip { margin-bottom: var(--human-spacing-4); }
h1 { margin: 0 auto 0 0; font-size: var(--human-text-title); }
h2 { margin: var(--human-spacing-2) 0 var(--human-spacing-4); font-size: var(--human-text-xl); }
h3 { margin: var(--human-spacing-4) 0 var(--human-spacing-2); font-size: var(--human-text-sm); }
.list h3:first-child { margin-top: 0; }
small { display: block; color: var(--human-text-muted); font-size: var(--human-text-xs); }
button, summary { cursor: pointer; color: var(--human-accent); font: inherit; }
button { background: var(--human-surface-raised); border: none; border-radius: var(--human-radius-control); padding: var(--human-space-control-y) var(--human-space-control-x); }
button:hover { background: var(--human-surface-hover); }
button:disabled { cursor: default; opacity: .6; }
.strip, aside, .row, .empty { background: var(--human-surface); border-radius: var(--human-radius-card); padding: var(--human-space-panel); }
.strip { flex-wrap: wrap; gap: var(--human-spacing-4); max-height: 22vh; overflow: auto; }
.strip details { margin-left: auto; }
.strip details[open] { width: 100%; }
.columns { min-height: 0; display: grid; grid-template-columns: minmax(0,1.3fr) minmax(0,1fr); gap: var(--human-spacing-4); }
.list, aside { overflow: auto; }
aside { align-self: start; box-sizing: border-box; max-height: 100%; padding: var(--human-space-card); }
.row { width: 100%; text-align: left; justify-content: space-between; color: var(--human-text); margin-bottom: var(--human-spacing-1); }
.row[aria-pressed=true] { background: var(--human-accent-soft); box-shadow: inset var(--human-spacing-1) 0 var(--human-accent); }
.row b { white-space: nowrap; color: var(--human-accent); font-size: var(--human-text-xs); }
.row .alert, .warn { color: var(--human-warning); }
.row .failed, [role=alert] { color: var(--human-danger); }
.warn { background: var(--human-warning-soft); padding: var(--human-spacing-3); border-radius: var(--human-radius-sm); }
aside details, footer { margin-top: var(--human-spacing-4); }
footer { justify-content: flex-end; flex-wrap: wrap; }
.output { white-space: pre-wrap; }
audio { max-width: 100%; }
li { padding-block: var(--human-spacing-1); }
@media (max-width: 800px) {

  .columns { display: flex; flex-direction: column; gap: var(--human-spacing-2); }
  .row { align-items: start; flex-direction: column; gap: var(--human-spacing-1); }
  aside { width: 100%; flex: 1 1 54%; min-height: 0; }
  .list { flex: 1 1 46%; min-height: 0; }
}
</style>
