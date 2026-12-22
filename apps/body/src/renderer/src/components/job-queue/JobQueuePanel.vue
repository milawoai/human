<script setup lang="ts">
import { computed, inject, onMounted, onUnmounted, ref } from 'vue'
import type { IpcProxy } from '@renderer/plugin/ipc'
import { groups, group, label, title, resourceStatus, waitReason, historyFilter, mergeQueuePage } from '@shared/jobQueue'
import { planError } from '@shared/planError'
import type { Snapshot, Job } from '@shared/jobQueue'
import {
  describeRuntimeState,
  formatDurationMs,
  invocationStateLabel,
  principalLabel,
  type InvocationRecord,
  type ToolActivitySnapshot,
} from '@shared/toolCenter'

const ipc = inject<IpcProxy>('ipc')!
const data = ref<Snapshot>()
const toolActivity = ref<ToolActivitySnapshot>({ invocations: [], approvals: [], runtimes: [] })
const liveDirectCalls = computed(() =>
  toolActivity.value.invocations.filter(
    item => !item.jobId && ['waiting', 'running', 'cancelling', 'timing_out'].includes(item.state),
  ),
)
const recentDirectCalls = computed(() =>
  toolActivity.value.invocations
    .filter(item => !item.jobId && !['waiting', 'running', 'cancelling', 'timing_out'].includes(item.state))
    .slice(0, 12),
)
const hasToolActivity = computed(
  () =>
    toolActivity.value.approvals.length > 0 ||
    liveDirectCalls.value.length > 0 ||
    toolActivity.value.runtimes.length > 0 ||
    recentDirectCalls.value.length > 0,
)
const selected = ref('')
const active = computed(() => data.value?.jobs.find(j => j.jobId === selected.value))
const sections = computed(() => groups.map((name, i) => ({
  name, items: data.value?.jobs.filter(j => group(j) === i) ?? []
})))
const error = ref('')
const feedback = ref('')
const busy = ref(false)
const filtersOpen = ref(false)
const state = ref('all')
const query = ref('')
const period = ref('all')
const start = ref('')
const end = ref('')
const draft = computed(() => [state.value, query.value, period.value, start.value, end.value])
const applied = ref(draft.value)
const pendingFilters = computed(() => draft.value.some((value, index) => value !== applied.value[index]))
const filter = ref(historyFilter('all', '', 'all', '', ''))
const checked = ref<string[]>([])
const notice = ref('')
const deletable = computed(() => new Set(data.value?.history?.deletable ?? []))
const loaded = computed(() => sections.value[4].items.length)
const total = computed(() => data.value?.history?.total ?? loaded.value)
const filtered = computed(() => filter.value.state !== 'all' || filter.value.query || filter.value.from != null || filter.value.before != null)
const unavailable = computed(() => busy.value || loading.value || !!error.value)

function applyFilters(reset = false) {
  if (busy.value || loading.value) return
  if (reset) {
    state.value = period.value = 'all'
    query.value = start.value = end.value = ''
  }
  if (period.value === 'custom' && start.value && end.value && start.value > end.value) {
    notice.value = '开始日期不能晚于结束日期'
    return
  }
  filter.value = historyFilter(state.value, query.value, period.value, start.value, end.value)
  checked.value = []
  notice.value = ''
  applied.value = draft.value
  void refresh(false, true)
}
async function cleanup(scope: 'one' | 'checked' | 'all') {
  if (unavailable.value || !data.value?.history) return
  const request = scope === 'one' ? { jobId: selected.value } : scope === 'checked'
    ? { ids: [...checked.value] } : { ...filter.value }
  busy.value = true
  notice.value = ''
  try {
    const reply = await ipc.jobQueue.cleanHistory(request)
    if (!reply.success) throw Error(reply.msg || '清理未完成')
    if (reply.data.cancelled) return
    result.value = undefined
    checked.value = []
    notice.value = '已删除 ' + reply.data.deleted + ' 条记录。' +
      (reply.data.pending ? reply.data.pending + ' 个执行库待回收，重启后重试。' : '')
  } catch (e) {
    notice.value = e instanceof Error ? e.message : '清理状态未知，请刷新任务列表'
  } finally {
    busy.value = false
    schedule()
  }
}
const online = ref(false)
const loading = ref(false)
const result = ref<{
  invocations?: InvocationRecord[]
  report?: string
  evidence?: { path: string; startLine?: number; endLine?: number }[]
  steps?: { stepId: string; playbackUrl?: string; outputs?: Record<string,unknown>; error?: {code?:string; message:string} }[]
}>()
const time = (t: number) => new Date(t).toLocaleString('zh-CN', {hour12:false})
function select(id: string) {
  selected.value = id
  result.value = undefined
  feedback.value = ''
}
function subtitle(job: Job) {
  const index = job.steps?.findIndex(s => s.stepId === job.currentStepId) ?? -1
  const source = job.source === 'toolbox' ? '工具箱' : job.source === 'test' ? '工具测试' : job.source || job.agentId || '工作区'
  return source + (index < 0 ? '' : ' · 第 ' + (index+1) + '/' + job.steps!.length + ' 步')
}

let pending = false
let closed = false
let timer: ReturnType<typeof setTimeout> | undefined
let fallback: ReturnType<typeof setInterval>
async function refresh(more = false, reset = false) {
  if (closed) return
  if (loading.value) { pending = true; return }
  loading.value = true
  try {
    const [reply, activityReply] = await Promise.all([
      ipc.jobQueue.snapshot({
        filter: { ...filter.value }, offset: more ? loaded.value : 0, version: data.value?.history?.version
      }),
      ipc.toolCenter.request('activity-snapshot').catch(() => ({ success: false as const, data: undefined }))
    ])
    if (!reply.success) throw Error(reply.msg || '无法查询任务')
    if (activityReply?.success && activityReply.data) {
      toolActivity.value = activityReply.data as ToolActivitySnapshot
    }
    const snapshot: Snapshot = reply.data
    const changed = data.value?.history?.version !== snapshot.history?.version
    data.value = mergeQueuePage(reset ? undefined : data.value, snapshot)
    if (changed || reset) {
      checked.value = checked.value.filter(id => deletable.value.has(id))
      if (more && changed) notice.value = '历史记录有变化，已重新加载第一页。'
    }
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
  fallback = setInterval(() => { if (!document.hidden) schedule() }, 6000)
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
    if (action === 'result') {
      if (job.kind === 'execution-plan') {
        const reports = await ipc.toolCenter.request('job-reports', job.jobId).catch(() => null)
        if (selected.value !== job.jobId) return
        if (reports?.success) reply.data.invocations = reports.data
        if (job.source === 'toolbox') {
          for (const step of reply.data.steps ?? []) {
            const id = step.outputs?.invocationId
            if (!id) continue
            const output = await ipc.toolCenter.request('result', id).catch(() => null)
            if (selected.value !== job.jobId) return
            const stored = reply.data.invocations?.find((inv: InvocationRecord) => inv.invocationId === id)?.report
            step.outputs = output?.success ? output.data : stored?.output
            if (!output?.success) feedback.value = stored ? '完整结果已过期，以下为执行报告摘要' : '结果和执行报告已过期'
            step.playbackUrl = output?.data?.playbackUrl
          }
        }
      }
      result.value = reply.data
    }
  } catch (e) {
    if (selected.value === job.jobId) feedback.value = e instanceof Error ? e.message : '操作失败'
  } finally {
    busy.value = false
    schedule()
  }
}

async function cancelInvocation(inv: InvocationRecord) {
  if (busy.value || !inv.cancellable) return
  const verb = inv.state === 'waiting' ? '撤回排队中的' : '停止正在执行的'
  if (!window.confirm(`确认${verb}工具调用「${inv.toolId}.${inv.capability}」？已完成的操作不会自动回滚。`)) return
  busy.value = true
  notice.value = ''
  try {
    const reply = await ipc.toolCenter.request('cancel', inv.invocationId)
    if (!reply.success) throw Error(reply.msg || '停止调用未完成')
    notice.value = inv.principal === 'user' ? '已请求停止该工具调用。' : '已停止调用并写入本轮停止压制，防止自动重试。'
  } catch (e) {
    notice.value = e instanceof Error ? e.message : '停止调用失败'
  } finally {
    busy.value = false
    schedule()
  }
}

async function resumeSuppression(inv: InvocationRecord) {
  if (busy.value) return
  busy.value = true
  notice.value = ''
  try {
    const reply = await ipc.toolCenter.request('resume', inv.invocationId)
    if (!reply.success) throw Error(reply.msg || '解除停止压制失败')
    notice.value = '已解除该轮停止压制（不会自动重放此前操作）。'
  } catch (e) {
    notice.value = e instanceof Error ? e.message : '解除停止压制失败'
  } finally {
    busy.value = false
    schedule()
  }
}

async function decideToolApproval(id: string, allow: boolean) {
  if (busy.value) return
  busy.value = true
  notice.value = ''
  try {
    const reply = await ipc.toolCenter.request('decide-approval', { id, allow })
    if (!reply.success) throw Error(reply.msg || '审批已过期或不可用')
    notice.value = allow ? '已允许本次工具调用' : '已拒绝本次工具调用'
  } catch (e) {
    notice.value = e instanceof Error ? e.message : '处理审批失败'
  } finally {
    busy.value = false
    schedule()
  }
}

async function controlRuntime(toolId: string, op: 'release' | 'drain' | 'resume' | 'acknowledge', attached = false) {
  if (busy.value) return
  if (op === 'acknowledge') {
    if (!window.confirm(`请先核实「${toolId}」关联的外部进程与写入副作用已完全结束，再解除运行体隔离。确认继续？`)) return
  }
  busy.value = true
  notice.value = ''
  try {
    const reply =
      op === 'resume'
        ? await ipc.toolCenter.request('runtime-start', { toolId, force: false })
        : op === 'acknowledge'
          ? await ipc.toolCenter.request('runtime-acknowledge', { toolId, confirm: true })
          : await ipc.toolCenter.request('runtime-stop', {
              toolId,
              ...(op === 'drain' ? { mode: 'drain' } : {}),
            })
    if (!reply.success) throw Error(reply.msg || '运行体操作未完成')
    notice.value =
      op === 'resume'
        ? `已恢复「${toolId}」运行体`
        : op === 'acknowledge'
          ? `已解除「${toolId}」运行体隔离`
          : attached
            ? `已断开「${toolId}」外部连接`
            : `已停止并释放「${toolId}」运行体`
  } catch (e) {
    notice.value = e instanceof Error ? e.message : '运行体操作失败'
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
      <button type="button" @click="ipc.toolCenter.openCenter()">工具中心</button>
      <button :aria-expanded="filtersOpen" @click="filtersOpen = !filtersOpen">{{ filtered ? '已筛选' : '筛选历史' }}</button>
      <button :disabled="loading" @click="refresh()">刷新</button>
    </header>
    <p v-if="error" class="warn" role="alert">{{ error }}。请检查桌面托管的后端。{{ data ? '当前显示上次快照。' : '' }}</p>
    <form v-if="filtersOpen" class="strip filters" @submit.prevent="applyFilters()">
      <input v-model="query" type="search" maxlength="128" placeholder="任务名称或编号" aria-label="搜索任务名称或编号">
      <select v-model="state" aria-label="任务状态">
        <option value="all">全部已结束</option><option value="succeeded">已完成</option>
        <option value="failed">失败</option><option value="cancelled">已取消</option>
      </select>
      <select v-model="period" aria-label="完成日期">
        <option value="all">全部日期</option><option value="1">今天</option>
        <option value="7">最近 7 天</option><option value="30">最近 30 天</option><option value="custom">自定义日期</option>
      </select>
      <template v-if="period === 'custom'">
        <label>从 <input v-model="start" type="date"></label>
        <label>至 <input v-model="end" type="date"></label>
      </template>
      <button :disabled="busy || loading">应用筛选</button>
      <button type="button" :disabled="busy || loading" @click="applyFilters(true)">重置</button>
    </form>
    <p v-if="notice" role="status">{{ notice }}</p>
    <template v-if="data">
      <section class="strip resources">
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

      <section v-if="hasToolActivity" class="tool-activity" aria-label="工具直调与驻留运行体">
        <div class="tool-act-head">
          <strong>
            工具活动与驻留运行体
            · 活动调用 {{ liveDirectCalls.length }}
            · 运行体 {{ toolActivity.runtimes.length }}
          </strong>
          <button type="button" @click="ipc.toolCenter.openCenter({ tab: 'manage' })">在插件管理中查看</button>
        </div>

        <div v-if="toolActivity.approvals.length" class="tool-subblock warn">
          <strong>待确认单次工具审批（{{ toolActivity.approvals.length }}）</strong>
          <div v-for="app in toolActivity.approvals" :key="app.id" class="tool-act-row">
            <span>
              <strong>{{ principalLabel(app.caller.principal) }}</strong>
              申请调用 {{ app.toolId }}.{{ app.capability }}
              <small v-if="app.directory">受控目录：{{ app.directory }}</small>
            </span>
            <div class="tool-act-btns">
              <button type="button" :disabled="busy" @click="decideToolApproval(app.id, true)">允许本次</button>
              <button type="button" class="delete" :disabled="busy" @click="decideToolApproval(app.id, false)">拒绝</button>
            </div>
          </div>
        </div>

        <div v-if="liveDirectCalls.length" class="tool-subblock">
          <strong>正在执行或排队的工具调用（{{ liveDirectCalls.length }}）</strong>
          <div v-for="inv in liveDirectCalls" :key="inv.invocationId" class="tool-act-row">
            <span>
              <strong>{{ inv.toolId }}.{{ inv.capability }}</strong>
              <small>
                {{ principalLabel(inv.principal) }}
                · {{ invocationStateLabel(inv.state) }}
                · {{ formatDurationMs(inv.elapsedMs) }}
                <template v-if="inv.completed != null && inv.total != null">
                  · 进度 {{ inv.completed }} / {{ inv.total }}
                </template>
              </small>
            </span>
            <button
              v-if="inv.cancellable"
              type="button"
              class="delete"
              :disabled="busy"
              @click="cancelInvocation(inv)"
            >
              {{ inv.state === 'waiting' ? '撤回排队' : '停止调用' }}
            </button>
            <small v-else>执行中不可中断</small>
          </div>
        </div>

        <div v-if="toolActivity.runtimes.length" class="tool-subblock">
          <strong>驻留 / 暂停 / 隔离运行体（{{ toolActivity.runtimes.length }}）</strong>
          <div v-for="rt in toolActivity.runtimes" :key="rt.id" class="tool-act-row">
            <span>
              <strong>{{ rt.name || rt.id }}</strong>
              <small>
                {{
                  describeRuntimeState({
                    enabled: true,
                    loaded: rt.loaded,
                    status: rt.status,
                    fenced: rt.fenced,
                    paused: rt.paused,
                    ownership: rt.ownership,
                    resident: rt.resident,
                    activeCallCount: rt.calls.length,
                  }).actualLabel
                }}
                <template v-if="rt.owned"> · PID {{ rt.owned.pid }}</template>
                <template v-else-if="rt.ownership === 'attached'"> · 外部服务连接</template>
              </small>
            </span>
            <div class="tool-act-btns">
              <button
                v-if="rt.fenced && rt.id"
                type="button"
                class="delete"
                :disabled="busy"
                @click="controlRuntime(rt.id, 'acknowledge')"
              >
                核实解除隔离
              </button>
              <button
                v-else-if="(rt.paused || rt.status === 'stopped') && rt.id"
                type="button"
                :disabled="busy"
                @click="controlRuntime(rt.id, 'resume')"
              >
                恢复运行体
              </button>
              <button
                v-else-if="rt.loaded && rt.calls.length > 0 && rt.id"
                type="button"
                :disabled="busy"
                @click="controlRuntime(rt.id, 'drain', rt.ownership === 'attached')"
              >
                排空后停止
              </button>
              <button
                v-else-if="rt.loaded && rt.id"
                type="button"
                :disabled="busy"
                @click="controlRuntime(rt.id, 'release', rt.ownership === 'attached')"
              >
                {{ rt.ownership === 'attached' ? '断开连接' : '释放运行体' }}
              </button>
            </div>
          </div>
        </div>

        <details v-if="recentDirectCalls.length" class="tool-recent">
          <summary>近期直接与 Agent 工具调用记录 · {{ recentDirectCalls.length }}</summary>
          <div v-for="inv in recentDirectCalls" :key="inv.invocationId" class="tool-act-row">
            <span>
              <strong>{{ inv.toolId }}.{{ inv.capability }}</strong>
              <small>
                {{ principalLabel(inv.principal) }}
                · {{ invocationStateLabel(inv.state) }}
                · {{ formatDurationMs(inv.elapsedMs) }}
                <template v-if="inv.completed != null && inv.total != null">
                  · 已完成 {{ inv.completed }} / {{ inv.total }}
                </template>
                <template v-if="inv.errorCode"> · {{ planError(inv.errorCode) }}</template>
              </small>
            </span>
            <button
              v-if="inv.errorCode === 'USER_STOPPED'"
              type="button"
              :disabled="busy"
              @click="resumeSuppression(inv)"
            >
              解除停止压制
            </button>
          </div>
        </details>
      </section>
      <section v-if="data.history" class="history">
        <strong>{{ filtered ? '匹配记录' : '已结束' }} {{ loaded }} / {{ total }}</strong>
        <button v-if="filtered" :disabled="busy || loading" @click="applyFilters(true)">清除筛选</button>
        <button v-if="deletable.size" :disabled="unavailable" @click="checked = checked.length === deletable.size ? [] : [...deletable]">{{ checked.length === deletable.size ? '取消全选' : '全选已加载' }}</button>
        <button v-if="checked.length" class="delete" :disabled="unavailable" @click="cleanup('checked')">删除已选（{{ checked.length }}）</button>
        <button v-if="total" class="delete" :disabled="unavailable || (filtersOpen && pendingFilters)" @click="cleanup('all')">{{ filtered ? '清理全部匹配' : '清理全部已结束' }}</button>
      </section>
      <div v-if="!data.jobs.length && filtered" class="empty">没有符合条件的记录。</div>
      <div v-else-if="!data.jobs.length" class="empty">暂无持久化后台 Job。日常单次工具调用可直接前往「工具中心」一步运行。</div>
      <div v-else class="columns">
        <section class="list" aria-label="任务列表">
          <template v-for="section in sections" :key="section.name">
            <h3 v-if="section.items.length">{{ section.name }}　{{ section.items.length }}</h3>
            <div v-for="job in section.items" :key="job.jobId" class="record">
              <input v-if="deletable.has(job.jobId)" v-model="checked" type="checkbox" :value="job.jobId"
                :disabled="unavailable" :aria-label="'选择 ' + title(job) + ' ' + job.jobId">
              <button class="row"
              :aria-pressed="job.jobId === selected" @click="select(job.jobId)">
              <span><strong>{{ title(job) }}</strong><small>{{ subtitle(job) }} · {{ group(job)===1 ? waitReason(job,data.resources) : time(job.finishedAt || job.createdAt) }}</small></span>
              <b :class="{alert: [1,2,3].includes(group(job)), failed: job.state==='failed'}">{{ group(job)===1 ? '排队中' : label(job.state) }}</b>
              </button>
            </div>
          </template>
          <button v-if="loaded < total" class="more" :disabled="unavailable" @click="refresh(true)">加载更多（{{ loaded }} / {{ total }}）</button>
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
            <button v-if="deletable.has(active.jobId)" class="delete" :disabled="unavailable" @click="cleanup('one')">删除记录</button>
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
            <div v-for="inv in result.invocations" :key="inv.invocationId">
              <strong>{{ inv.toolId }} · {{ inv.stepId }} · {{ formatDurationMs(inv.elapsedMs) }}</strong>
              <p v-if="inv.report?.detail">{{ inv.report.detail }}</p>
              <button v-if="inv.report?.path" @click="ipc.file.openFolder(inv.report.path)">打开执行报告位置</button>
              <small v-else>报告未保存或已清理</small>
            </div>
            <template v-for="step in result.steps" :key="step.stepId">
              <p v-if="step.error">{{ active.kind === 'execution-plan' ? planError(step.error.code ?? 'EXECUTION_ERROR') : step.error.message }}</p>
              <audio v-if="step.playbackUrl" controls :src="step.playbackUrl" @error="feedback='音频已过期或无法播放'" />
              <p v-else-if="step.outputs">{{ Object.values(step.outputs).join(' · ') }}</p>
            </template>
            <p v-if="!result.report && !result.invocations?.length && !result.evidence?.length && !result.steps?.some(s => s.outputs || s.error || s.playbackUrl)">没有可展示的输出。</p>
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
  overflow-y: auto;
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
.history, .filters, .record { display: flex; align-items: center; gap: var(--human-spacing-2); }
.history, .filters, header { flex-wrap: wrap; }
.history { margin-bottom: var(--human-spacing-3); }
.history strong { margin-right: auto; }
.filters input, .filters select { box-sizing: border-box; max-width: 100%; color: var(--human-text); background: var(--human-surface-raised); font: inherit; border-radius: var(--human-radius-control); padding: var(--human-space-control-y) var(--human-space-control-x); }
.record .row { min-width: 0; flex: 1; }
.more { width: 100%; }
.delete { color: var(--human-danger); }
button:hover { background: var(--human-surface-hover); }
button:disabled { cursor: default; opacity: .6; }
.strip, aside, .row, .empty { background: var(--human-surface); border-radius: var(--human-radius-card); padding: var(--human-space-panel); }
.strip { flex-wrap: wrap; gap: var(--human-spacing-4); flex: none; }
.resources { max-height: 22vh; overflow: auto; }
.strip details { margin-left: auto; }
.strip details[open] { width: 100%; }
.columns { min-height: min(45vh, 20rem); display: grid; grid-template-columns: minmax(0,1.3fr) minmax(0,1fr); gap: var(--human-spacing-4); }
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
.tool-activity {
  background: var(--human-surface);
  border-radius: var(--human-radius-card);
  padding: var(--human-space-panel);
  margin-bottom: var(--human-spacing-4);
  display: flex;
  flex-direction: column;
  gap: var(--human-spacing-3);
}
.tool-act-head, .tool-act-row, .tool-act-btns {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--human-spacing-2);
}
.tool-subblock, .tool-recent {
  display: flex;
  flex-direction: column;
  gap: var(--human-spacing-2);
  padding-top: var(--human-spacing-2);
  border-top: 1px solid var(--human-border);
}
@media (max-width: 800px) {

  .columns { display: flex; flex-direction: column; gap: var(--human-spacing-2); }
  .row { align-items: start; flex-direction: column; gap: var(--human-spacing-1); }
  aside { width: 100%; flex: 1 1 54%; min-height: 0; }
  .list { flex: 1 1 46%; min-height: 0; }
}
</style>
