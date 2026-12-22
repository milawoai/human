<script setup lang="ts">
import { computed, inject, onMounted, ref } from 'vue'
import { planError } from '@shared/planError'
import type { IpcProxy } from '@renderer/plugin/ipc'

const ipc = inject<IpcProxy>('ipc')!

type Step = {
  stepId: string
  state: string
  playbackUrl?: string
  error?: { code: string }
  outputs?: Record<string, string | number>
}

const text = ref('')
const id = ref('')
const error = ref('')
const busy = ref(false)
const report = ref('')
const status = ref<{ state: string; steps?: Step[]; error?: { code: string } }>()
const validation = computed(() => (!text.value.trim() ? '请输入待调试样本文本' : ''))

function stepsForSubmit() {
  return [
    { id: 'count', toolId: 'text.count', version: '1', inputs: { text: { literal: text.value } } },
    {
      id: 'report',
      toolId: 'text.report',
      version: '1',
      inputs: {
        text: { template: ['输入文本共有 ', { stepId: 'count', key: 'count' }, ' 个字符。'] },
      },
    },
  ]
}

const storageKey = 'human:agent:plan-job'
const labels: Record<string, string> = {
  accepted: '等待执行',
  pending: '未开始',
  running: '正在执行',
  succeeded: '已完成',
  cancelled: '已取消',
  cancelling: '正在取消',
  timing_out: '正在停止超时任务',
  failed: '执行失败',
  unknown: '状态未知',
  skipped: '已跳过',
  needs_reconciliation: '待核对',
}
const stepLabels: Record<string, string> = {
  count: '步骤 1 · 统计字符数 (text.count)',
  report: '步骤 2 · 模板引用生成报告 (text.report)',
}

async function perform(action: 'submit' | 'status' | 'result', restoring = false) {
  if (busy.value || (action === 'submit' ? !!validation.value : !id.value)) return
  busy.value = true
  error.value = ''
  try {
    const request =
      action === 'submit'
        ? {
            schemaVersion: 1,
            idempotencyKey: crypto.randomUUID(),
            steps: stepsForSubmit(),
          }
        : id.value
    const response = await ipc.agent.requestPlanJob(action, request)
    if (!response.success) {
      if (response.code === 'JOB_NOT_FOUND') {
        const staleId = id.value
        id.value = ''
        status.value = undefined
        try {
          if (localStorage.getItem(storageKey) === staleId) localStorage.removeItem(storageKey)
        } catch {
          /* Storage may be unavailable. */
        }
        if (restoring) {
          error.value = '上次调试任务已失效，可能已清理或重启托管后端，请重新提交。'
          return
        }
      }
      error.value = planError(response.code)
      return
    }
    status.value = response.data
    const failure = status.value?.steps?.find(step => step.error)?.error ?? status.value?.error
    if (failure) error.value = planError(failure.code)
    if (action === 'submit') {
      id.value = response.data.jobId
      try {
        localStorage.setItem(storageKey, id.value)
      } catch {
        /* The visible task ID is still usable. */
      }
      report.value = ''
    } else if (action === 'result') {
      const steps: Step[] = response.data.steps
      report.value = steps
        .flatMap(step => (typeof step.outputs?.report === 'string' ? [step.outputs.report] : []))
        .join('\n')
    }
  } catch {
    error.value = '通用 Job 请求失败，请检查托管后端。'
  } finally {
    busy.value = false
  }
}

onMounted(() => {
  try {
    id.value = localStorage.getItem(storageKey) ?? ''
  } catch {
    return
  }
  if (id.value) void perform('status', true)
})
</script>

<template>
  <section class="plan-panel" aria-label="多步 ExecutionPlan 协议调试">
    <div class="plan-redirect-banner">
      <div>
        <strong>日常工具与插件管理已独立迁至「工作中心」</strong>
        <small>
          视频信息提取、语音合成等工具直调以及插件登记、体检、授权与运行体控制，请前往正式的「工作中心」窗口操作。本页仅保留多步 ExecutionPlan 协议联调。
        </small>
      </div>
      <button type="button" class="plan-open-tools" @click="ipc.toolCenter.openCenter({ tab: 'toolbox' })">
        打开工作中心
      </button>
    </div>

    <form class="plan-panel" @submit.prevent="perform('submit')">
      <label for="plan-text">两步计划联调文本（text.count → text.report 输出引用）</label>
      <textarea
        id="plan-text"
        v-model="text"
        maxlength="16000"
        rows="4"
        placeholder="输入任意测试文本，验证两步顺序计划提交、状态查询与结果提取…"
        :disabled="busy"
      />
      <small v-if="validation && text.length" aria-live="polite">{{ validation }}</small>
      <div class="plan-actions">
        <button type="submit" :disabled="busy || !!validation">提交两步调试计划</button>
        <button type="button" :disabled="busy || !id" @click="perform('status')">查询状态</button>
        <button type="button" :disabled="busy || !id" @click="perform('result')">获取结果</button>
      </div>
    </form>

    <p v-if="id">调试任务编号：{{ id }}</p>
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
.plan-panel {
  display: flex;
  flex-direction: column;
  gap: var(--human-space-related);
  overflow: auto;
}
.plan-redirect-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--human-spacing-3);
  padding: var(--human-space-panel);
  border-radius: var(--human-radius-card);
  background: var(--human-info-soft);
  border: 1px solid var(--human-info);
}
.plan-redirect-banner small {
  display: block;
  margin-top: var(--human-spacing-1);
}
.plan-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--human-space-related);
}
small {
  color: var(--human-text-muted);
  font-size: var(--human-text-sm);
}
label,
small {
  overflow-wrap: anywhere;
}
button,
textarea {
  font: inherit;
  color: inherit;
  background: var(--human-surface);
  border: 1px solid var(--human-border);
  border-radius: var(--human-radius-control);
  padding: var(--human-space-control-y) var(--human-space-control-x);
}
button {
  cursor: pointer;
}
button[type='submit'],
.plan-open-tools {
  color: var(--human-on-accent);
  background: var(--human-accent-strong);
  border-color: var(--human-accent-strong);
}
button:disabled {
  opacity: 0.45;
  cursor: default;
}
:focus-visible {
  outline: 2px solid var(--human-accent);
}
p,
ul {
  margin: 0;
  overflow-wrap: anywhere;
}
ul {
  padding-inline-start: var(--human-space-panel);
}
.plan-error {
  color: var(--human-danger);
}
</style>
