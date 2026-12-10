<script setup lang="ts">
import { inject, onMounted, ref } from 'vue'
import type { IpcProxy } from '@renderer/plugin/ipc'

const ipc = inject<IpcProxy>('ipc')!
const text = ref('')
const id = ref('')
const error = ref('')
const busy = ref(false)
const report = ref('')
const status = ref<{ state: string; steps?: Array<{ stepId: string; state: string }> }>()
const storageKey = 'human:agent:plan-job'
const labels: Record<string, string> = {
  accepted: '等待执行', pending: '未开始', running: '正在执行', succeeded: '已完成',
  failed: '执行失败', unknown: '状态未知', skipped: '已跳过', needs_reconciliation: '待核对'
}
const stepLabels: Record<string, string> = { count: '统计字符数', report: '生成报告' }

async function perform(action: 'submit' | 'status' | 'result') {
  if (busy.value || (action === 'submit' ? !text.value.trim() : !id.value)) return
  busy.value = true
  error.value = ''
  try {
    const request = action === 'submit' ? {
      schemaVersion: 1,
      idempotencyKey: crypto.randomUUID(),
      steps: [
        { id: 'count', toolId: 'text.count', version: '1', inputs: { text: { literal: text.value } } },
        { id: 'report', toolId: 'text.report', version: '1', inputs: {
          text: { template: ['输入文本共有 ', { stepId: 'count', key: 'count' }, ' 个字符。'] }
        } }
      ]
    } : id.value
    const response = await ipc.agent.requestPlanJob(action, request)
    if (!response.success) throw new Error(response.msg || '通用 Job 请求失败')
    status.value = response.data
    if (action === 'submit') {
      id.value = response.data.jobId
      try { localStorage.setItem(storageKey, id.value) } catch { /* The visible task ID is still usable. */ }
      report.value = ''
    } else if (action === 'result') {
      report.value = response.data.steps.flatMap(step =>
        typeof step.outputs?.report === 'string' ? [step.outputs.report] : []
      ).join('\n')
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '通用 Job 请求失败'
  } finally { busy.value = false }
}

onMounted(() => {
  try { id.value = localStorage.getItem(storageKey) ?? '' } catch { return }
  if (id.value) void perform('status')
})
</script>

<template>
  <section class="plan-panel" aria-label="通用 Job">
    <form class="plan-panel" @submit.prevent="perform('submit')">
      <label for="plan-text">统计文本字符数并生成报告</label>
      <textarea id="plan-text" v-model="text" maxlength="16000" rows="4" :disabled="busy" />
      <div class="plan-actions">
        <button type="submit" :disabled="busy || !text.trim()">提交任务</button>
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
    <p v-if="report">{{ report }}</p>
    <p v-if="error" class="plan-error" role="alert">{{ error }}</p>
  </section>
</template>

<style scoped>
.plan-panel { display: flex; flex-direction: column; gap: var(--human-space-related); overflow: auto; }
.plan-actions { display: flex; flex-wrap: wrap; gap: var(--human-space-related); }
button, textarea { font: inherit; color: inherit; background: var(--human-surface); border: 1px solid var(--human-border); border-radius: var(--human-radius-control); padding: var(--human-space-control-y) var(--human-space-control-x); }
button[type="submit"] { color: var(--human-on-accent); background: var(--human-accent-strong); }
button:disabled { opacity: .45; }
:focus-visible { outline: 2px solid var(--human-accent); }
p, ul { margin: 0; overflow-wrap: anywhere; }
ul { padding-inline-start: var(--human-space-panel); }
.plan-error { color: var(--human-danger); }
</style>
