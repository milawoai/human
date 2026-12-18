<script setup lang="ts">
import { computed, inject, onMounted, ref, watch } from 'vue'
import { planError } from '@shared/planError'
import type { IpcProxy } from '@renderer/plugin/ipc'

const ipc = inject<IpcProxy>('ipc')!
type Tool = {
  toolId: string
  version: string
  name: string
  description?: string
  inputs: Record<string, 'string' | 'number'>
  inputMeta?: Record<string, { label?: string; description?: string; placeholder?: string }>
}
type Step = {
  stepId: string
  state: string
  playbackUrl?: string
  error?: { code: string }
  outputs?: Record<string, string | number>
}

const tools = ref<Tool[]>([])
const toolKey = (tool: Tool) => JSON.stringify([tool.toolId, tool.version])
const speech = (tool: Tool) => tool.toolId === 'qwen3-mlx.tts.synthesize'
const selection = ref('')
const selected = computed(() => tools.value.find(tool => toolKey(tool) === selection.value))
const generic = computed(() => selected.value && !speech(selected.value) ? selected.value : undefined)
const fields = computed(() => Object.entries(generic.value?.inputs ?? {}).map(([key, type]) => ({
  key, type, meta: generic.value?.inputMeta?.[key]
})))
const values = ref<Record<string, string>>(Object.create(null))
watch(selection, () => { values.value = Object.create(null) })
const rows = ref<[string, string | number][]>([])
const audio = ref('')
const discoveryError = ref('')
const loading = ref(false)

async function discover() {
  loading.value = true
  discoveryError.value = ''
  try {
    const response = await ipc.agent.requestPlanJob('tools', null)
    if (!response.success) throw new Error(response.msg || "查询失败")
    tools.value = response.data
    if (selection.value && !selected.value) {
      selection.value = ''
      discoveryError.value = '所选工具已不可用，请重新选择。'
    }
  } catch {
    discoveryError.value = '无法查询工具，请检查托管后端'
  } finally { loading.value = false }
}

const text = ref('')
const id = ref('')
const error = ref('')
const busy = ref(false)
const report = ref('')
const status = ref<{ state: string; steps?: Step[]; error?: { code: string } }>()
const validation = computed(() => {
  if (!generic.value) return !text.value.trim() ? '请输入文本' : selected.value && text.value.length > 2000 ? '合成文本最多 2000 字符' : ''
  for (const { key, type, meta } of fields.value) {
    const value = values.value[key]?.trim()
    const label = meta?.label || key
    if (!value) return '请填写' + label
    if (type === 'number' && !Number.isFinite(Number(value))) return label + '必须是有限数字'
  }
  return ''
})

function stepsForSubmit() {
  const tool = generic.value
  if (tool) {
    const inputs = Object.fromEntries(fields.value.map(({ key, type }) => [
      key, { literal: type === 'number' ? Number(values.value[key]) : values.value[key] }
    ]))
    return [{ id: 'run', toolId: tool.toolId, version: tool.version, inputs }]
  }
  if (selected.value) return [{
    id: 'speech', toolId: selected.value.toolId, version: selected.value.version,
    inputs: { text: { literal: text.value } }
  }]
  return [
    { id: 'count', toolId: 'text.count', version: '1', inputs: { text: { literal: text.value } } },
    { id: 'report', toolId: 'text.report', version: '1', inputs: {
      text: { template: ['输入文本共有 ', { stepId: 'count', key: 'count' }, ' 个字符。'] }
    } }
  ]
}
const storageKey = 'human:agent:plan-job'
const labels: Record<string, string> = {
  accepted: '等待执行', pending: '未开始', running: '正在执行', succeeded: '已完成',
  cancelled: '已取消', cancelling: '正在取消', timing_out: '正在停止超时任务', failed: '执行失败', unknown: '状态未知', skipped: '已跳过', needs_reconciliation: '待核对'
}
const stepLabels: Record<string, string> = { run: '执行工具', speech: '合成语音', count: '统计字符数', report: '生成报告' }

async function perform(action: 'submit' | 'status' | 'result', restoring = false) {
  if (busy.value || (action === 'submit' ? loading.value || !!validation.value : !id.value)) return
  busy.value = true
  error.value = ''
  try {
    const request = action === 'submit' ? {
      schemaVersion: 1,
      idempotencyKey: crypto.randomUUID(),
      steps: stepsForSubmit()
    } : id.value
    const response = await ipc.agent.requestPlanJob(action, request)
    if (!response.success) {
      if (response.code === 'JOB_NOT_FOUND') {
        const staleId = id.value
        id.value = ''
        status.value = undefined
        try {
          if (localStorage.getItem(storageKey) === staleId) localStorage.removeItem(storageKey)
        } catch { /* Storage may be unavailable. */ }
        if (restoring) return
      }
      error.value = planError(response.code)
      return
    }
    status.value = response.data
    const failure = status.value?.steps?.find(step => step.error)?.error ?? status.value?.error
    if (failure) error.value = planError(failure.code)
    if (action === 'submit') {
      id.value = response.data.jobId
      try { localStorage.setItem(storageKey, id.value) } catch { /* The visible task ID is still usable. */ }
      audio.value = ''
      report.value = ''
      rows.value = []
    } else if (action === 'result') {
      const steps: Step[] = response.data.steps
      audio.value = steps.find(step => step.playbackUrl)?.playbackUrl ?? ''
      rows.value = steps.flatMap(step => step.stepId === 'run' && !step.playbackUrl
        ? Object.entries(step.outputs ?? {}).filter(([key, value]) => key !== 'report' || typeof value !== 'string')
        : [])
      report.value = steps.flatMap(step =>
        typeof step.outputs?.report === 'string' ? [step.outputs.report] : []
      ).join('\n')
    }
  } catch {
    error.value = '通用 Job 请求失败，请检查托管后端。'
  } finally { busy.value = false }
}

onMounted(() => {
  void discover()
  try { id.value = localStorage.getItem(storageKey) ?? '' } catch { return }
  if (id.value) void perform('status', true)
})
</script>

<template>
  <section class="plan-panel" aria-label="通用 Job">
    <form class="plan-panel" @submit.prevent="perform('submit')">
      <div class="plan-actions">
        <select v-model="selection" aria-label="执行工具" :disabled="busy || loading">
          <option value="">统计文本字符数并生成报告</option>
          <option v-for="tool in tools" :key="toolKey(tool)" :value="toolKey(tool)">
            {{ speech(tool) ? '合成语音 · ' + tool.name : tool.name + ' · v' + tool.version }}
          </option>
        </select>
        <button type="button" :disabled="busy || loading" @click="discover">刷新工具</button>
      </div>
      <p v-if="discoveryError">{{ discoveryError }}</p>
      <small v-else-if="!loading">刷新只读取运行中的工具。若通过命令行更改了启用状态，请先重启托管后端，再刷新。</small>
      <template v-if="generic">
        <p v-if="generic.description">{{ generic.description }}</p>
        <div v-for="({ key, type, meta }, index) in fields" :key="selection + key" class="plan-field">
          <label :for="'plan-field-' + index">{{ meta?.label || key }}</label>
          <small v-if="meta?.description" :id="'plan-hint-' + index">{{ meta.description }}</small>
          <input :id="'plan-field-' + index" :type="type === 'number' ? 'number' : 'text'"
            :step="type === 'number' ? 'any' : undefined" :placeholder="meta?.placeholder"
            :aria-describedby="meta?.description ? 'plan-hint-' + index : undefined"
            :value="values[key] ?? ''" @input="values[key] = ($event.target as HTMLInputElement).value"
            required :disabled="busy || loading" />
        </div>
      </template>
      <template v-else>
        <label for="plan-text">{{ selected ? '合成文本（最多 2000 字符）' : '输入文本' }}</label>
        <textarea id="plan-text" v-model="text" maxlength="16000" rows="4" :disabled="busy" />
      </template>
      <small v-if="validation && (generic || text.length)" aria-live="polite">{{ validation }}</small>
      <div class="plan-actions">
        <button type="submit" :disabled="busy || loading || !!validation">提交任务</button>
        <button type="button" :disabled="busy || !id" @click="perform('status')">查询状态</button>
        <button type="button" :disabled="busy || !id" @click="perform('result')">获取结果</button>
      </div>
    </form>
    <p v-if="id">任务 {{ id }}</p>
    <div v-if="status" role="status">
      <strong>{{ labels[status.state] || status.state }}</strong>
      <ul v-if="status.steps">
        <li v-for="step in status.steps" :key="step.stepId">
          {{ stepLabels[step.stepId] || step.stepId }} · {{ labels[step.state] || step.state }}
        </li>
      </ul>
    </div>
    <audio v-if="audio" :src="audio" controls @error="error = '音频不可用，请检查后端连接或缓存'" />
    <p v-if="report">{{ report }}</p>
    <dl v-if="rows.length" aria-label="执行结果">
      <div v-for="[key, value] in rows" :key="key">
        <dt>{{ key }}</dt>
        <dd>{{ value }}</dd>
      </div>
    </dl>
    <p v-if="error" class="plan-error" role="alert">{{ error }}</p>
  </section>
</template>

<style scoped>
.plan-panel { display: flex; flex-direction: column; gap: var(--human-space-related); overflow: auto; }
.plan-actions { display: flex; flex-wrap: wrap; gap: var(--human-space-related); }
select, input { box-sizing: border-box; min-width: 0; max-width: 100%; }
.plan-field, dl { display: grid; gap: var(--human-space-related); min-width: 0; }
dl { margin: 0; background: var(--human-surface); border-radius: var(--human-radius-card); padding: var(--human-space-panel); }
dt, small { color: var(--human-text-muted); font-size: var(--human-text-sm); }
dt, dd, label, small { overflow-wrap: anywhere; }
dd { margin: 0; white-space: pre-wrap; }
button, input, textarea, select { font: inherit; color: inherit; background: var(--human-surface); border: 1px solid var(--human-border); border-radius: var(--human-radius-control); padding: var(--human-space-control-y) var(--human-space-control-x); }
button[type="submit"] { color: var(--human-on-accent); background: var(--human-accent-strong); }
button:disabled { opacity: .45; }
:focus-visible { outline: 2px solid var(--human-accent); }
p, ul { margin: 0; overflow-wrap: anywhere; }
ul { padding-inline-start: var(--human-space-panel); }
.plan-error { color: var(--human-danger); }
</style>
