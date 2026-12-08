<script setup lang="ts">
import { computed, inject, onMounted, onUnmounted, ref } from 'vue'
import type { IpcProxy } from '@renderer/plugin/ipc'
import type { JobWorkspaceCatalog } from '@shared/jobWorkspaceCatalog'

type Draft = { idempotencyKey: string; workspaceId: string; prompt: string }
const labels = {
  accepted: '等待执行', running: '正在执行', interrupted: '上次任务已中断',
  cancelling: '正在取消', cancelled: '已取消', succeeded: '已完成', failed: '执行失败', unknown: '执行状态未知'
}
type Snapshot = { jobId: string; seq: number; state: keyof typeof labels; reason?: string; error?: { message: string } }
type Saved = { jobId: string } | { draft: Draft }
const storageKey = 'human:agent:durable-job-test'
const ipc = inject<IpcProxy>('ipc')!
const catalog = ref<JobWorkspaceCatalog>()
const workspaceId = ref('')
const prompt = ref('')
const job = ref<Snapshot>()
const jobId = ref('')
const draft = ref<Draft>()
const report = ref('')
const error = ref('')
const queryError = ref('')
const notFound = ref(false)
const busy = ref(false)
const terminal = computed(() => !!job.value && ['succeeded', 'failed', 'cancelled', 'unknown'].includes(job.value.state))
const canCancel = computed(() => !!job.value && ['accepted', 'running', 'interrupted'].includes(job.value.state))
let disposed = false
let polling = false
let timer: ReturnType<typeof setTimeout> | undefined

function save(value: Saved) {
  localStorage.setItem(storageKey, JSON.stringify(value))
}

function applyCatalog(value: JobWorkspaceCatalog) {
  catalog.value = value
  if (!workspaceId.value || !value.workspaces.some(item => item.id === workspaceId.value)) {
    workspaceId.value = value.defaultWorkspaceId ?? ''
  }
}

async function refresh() {
  const id = jobId.value
  if (!id || disposed || polling || busy.value) return
  polling = true
  clearTimeout(timer)
  try {
    const result = await ipc.sense.getAgentDelegationJob(id)
    if (disposed || id !== jobId.value) return
    notFound.value = result.code === 'JOB_NOT_FOUND'
    if (!result.success) throw new Error(result.msg || '无法读取任务状态')
    job.value = result.data
    if (job.value?.state === 'succeeded' && !report.value) {
      const outcome = await ipc.sense.getAgentDelegationResult(id)
      if (disposed || id !== jobId.value) return
      if (!outcome.success) throw new Error(outcome.msg || '无法读取任务结果')
      report.value = outcome.data?.report ?? ''
    }
    queryError.value = ''
  } catch (cause) {
    if (!disposed) queryError.value = cause instanceof Error ? cause.message : '无法读取任务状态'
  } finally {
    polling = false
    if (!disposed && id === jobId.value && !notFound.value && (!terminal.value || queryError.value)) {
      timer = setTimeout(() => void refresh(), 1500)
    }
  }
}

async function submit() {
  if (busy.value || jobId.value || (!draft.value && (!prompt.value.trim() || !workspaceId.value))) return
  busy.value = true
  error.value = ''
  try {
    const input = draft.value ?? { idempotencyKey: crypto.randomUUID(), workspaceId: workspaceId.value, prompt: prompt.value.trim() }
    save({ draft: input })
    draft.value = input
    const response = await ipc.agent.submitDurableJob(input)
    if (!response.success || !response.data?.jobId) {
      if (['JOB_INVALID_INPUT', 'JOB_EXECUTOR_UNAVAILABLE', 'JOB_BUSY', 'JOB_WORKSPACE_DENIED',
        'JOB_IDEMPOTENCY_CONFLICT', 'JOB_CAPACITY'].includes(response.code ?? '')) {
        localStorage.removeItem(storageKey)
        draft.value = undefined
      }
      throw new Error(response.code === 'JOB_EXECUTOR_UNAVAILABLE'
        ? '当前后端未启用恢复测试。请用 yarn start:electron 重新启动 Human，并确认正在使用本次启动托管的后端。'
        : response.msg || '提交状态未确认，可以用原请求重试')
    }
    save({ jobId: response.data.jobId })
    if (disposed) return
    jobId.value = response.data.jobId
    job.value = response.data
    draft.value = undefined
    prompt.value = ''
  } catch (cause) {
    if (!disposed) error.value = cause instanceof Error ? cause.message : '无法提交任务'
  } finally {
    busy.value = false
    void refresh()
  }
}

async function act(action: 'continue' | 'cancel') {
  if (busy.value || !job.value) return
  busy.value = true
  error.value = ''
  try {
    const response = action === 'continue'
      ? await ipc.agent.continueDurableJob({ jobId: job.value.jobId, seq: job.value.seq })
      : await ipc.sense.cancelAgentDelegationJob(job.value.jobId)
    if (disposed) return
    if (!response.success) throw new Error(response.code === 'JOB_BUSY'
      ? '另一个 Job 正在执行，槽位释放后可以再次继续。'
      : response.msg || '任务操作失败')
    job.value = action === 'cancel' ? response.data.job : response.data
  } catch (cause) {
    if (!disposed) error.value = cause instanceof Error ? cause.message : '任务操作失败'
  } finally {
    busy.value = false
    void refresh()
  }
}

async function addWorkspace() {
  busy.value = true
  error.value = ''
  try {
    const response = await ipc.jobWorkspaces.addDirectory()
    if (!response.success) throw new Error(response.msg || '无法授权工作区')
    if (disposed || !response.data?.catalog) return
    const previous = new Set(catalog.value?.workspaces.map(item => item.id))
    applyCatalog(response.data.catalog)
    if (response.data.outcome === 'added') {
      const selected = catalog.value?.workspaces.find(item => !previous.has(item.id))
      if (selected) workspaceId.value = selected.id
    }
  } catch (cause) {
    if (!disposed) error.value = cause instanceof Error ? cause.message : '无法授权工作区'
  } finally { busy.value = false }
}

function reset() {
  try { localStorage.removeItem(storageKey) } catch { error.value = '无法清除本地任务记录'; return }
  clearTimeout(timer)
  jobId.value = ''
  job.value = undefined
  error.value = ''
  queryError.value = ''
  notFound.value = false
  report.value = ''
}

onMounted(async () => {
  try {
    const stored = localStorage.getItem(storageKey)
    if (stored) {
      const saved = JSON.parse(stored) as Saved
      if ('jobId' in saved && typeof saved.jobId === 'string') jobId.value = saved.jobId
      if ('draft' in saved && saved.draft) {
        draft.value = saved.draft
        workspaceId.value = saved.draft.workspaceId
        prompt.value = saved.draft.prompt
      }
    }
    void refresh()
    const response = await ipc.jobWorkspaces.getSettings()
    if (!response.success) throw new Error(response.msg || '无法读取授权工作区')
    if (!disposed) applyCatalog(response.data)
  } catch (cause) {
    if (!disposed) error.value = cause instanceof Error ? cause.message : '无法加载测试状态'
  }
})
onUnmounted(() => { disposed = true; clearTimeout(timer) })
</script>

<template>
  <section class="durable-test" aria-label="Durable Job 恢复测试">
    <div v-if="jobId" class="flow">
      <p role="status"><strong>{{ job ? labels[job.state] : '正在查询任务' }}</strong></p>
      <p v-if="job?.reason || job?.error?.message">{{ job.error?.message || job.reason }}</p>
      <p class="muted">任务 {{ jobId }}</p>
      <div class="actions">
        <button v-if="job?.state === 'interrupted'" type="button" :disabled="busy" @click="act('continue')">继续任务</button>
        <button v-if="canCancel" type="button" :disabled="busy" @click="act('cancel')">取消任务</button>
        <button type="button" :disabled="busy" @click="refresh">刷新状态</button>
        <button v-if="terminal || notFound" type="button" :disabled="busy" @click="reset">新建测试任务</button>
      </div>
      <pre v-if="report" aria-label="任务报告">{{ report }}</pre>
    </div>
    <form v-else class="flow" @submit.prevent="submit">
      <p class="muted">任务可读取授权工作区中的文件。退出 Human 后，重新打开此处可以手动继续。</p>
      <label class="flow">授权工作区
        <select v-model="workspaceId" :disabled="busy || !!draft">
          <option value="" disabled>请选择工作区</option>
          <option v-for="item in catalog?.workspaces" :key="item.id" :value="item.id">{{ item.label }} · {{ item.path }}</option>
        </select>
      </label>
      <div class="actions"><button type="button" :disabled="busy || !!draft" @click="addWorkspace">授权目录</button></div>
      <label class="flow">只读任务
        <textarea v-model="prompt" maxlength="32000" rows="4" :disabled="busy || !!draft" placeholder="例如，读取 README.md 并总结工程结构" />
      </label>
      <div class="actions">
        <button type="submit" :disabled="busy || (!draft && (!workspaceId || !prompt.trim()))">
          {{ busy ? '处理中…' : draft ? '重试原提交' : '发起测试任务' }}
        </button>
      </div>
    </form>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="queryError" class="muted" role="status">{{ queryError }}</p>
  </section>
</template>

<style scoped>
.durable-test { overflow: auto; min-height: 0; flex: 1; }
.flow { display: flex; flex-direction: column; gap: var(--human-space-related); }
.actions { display: flex; flex-wrap: wrap; gap: var(--human-space-related); }
p, pre { margin: 0; overflow-wrap: anywhere; }
pre { font: inherit; white-space: pre-wrap; padding: var(--human-space-card); border-radius: var(--human-radius-card); background: var(--human-surface); }
.muted { color: var(--human-text-muted); }
.error { color: var(--human-danger); }
button, select, textarea { font: inherit; color: inherit; background: var(--human-surface); border: 1px solid var(--human-border); border-radius: var(--human-radius-control); padding: var(--human-space-control-y) var(--human-space-control-x); }
button[type=submit] { color: var(--human-on-accent); background: var(--human-accent-strong); }
button:disabled { opacity: .45; }
select, textarea { max-width: 100%; }
textarea { resize: vertical; }
:focus-visible { outline: 2px solid var(--human-accent); outline-offset: 2px; }
</style>
