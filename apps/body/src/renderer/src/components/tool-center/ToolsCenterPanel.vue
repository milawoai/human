<script setup lang="ts">
import { computed, inject, onMounted, onUnmounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import type { IpcProxy } from '@renderer/plugin/ipc'
import {
  principalLabel,
  type CapabilityGrantRecord,
  type DirectTool,
  type PendingApproval,
  type PluginSummary,
  type RuntimeStatusRecord,
} from '@shared/toolCenter'
import ToolboxView from './ToolboxView.vue'
import PluginManageView from './PluginManageView.vue'

const ipc = inject<IpcProxy>('ipc')!
const route = useRoute()

const tab = ref<'toolbox' | 'manage'>(route.query.tab === 'manage' ? 'manage' : 'toolbox')
const online = ref(false)
const loading = ref(false)
const error = ref('')
const approvalBusy = ref(false)
const approvalFeedback = ref('')

const catalog = ref<DirectTool[]>([])
const plugins = ref<PluginSummary[]>([])
const grants = ref<CapabilityGrantRecord[]>([])
const approvals = ref<PendingApproval[]>([])
const runtimes = ref<RuntimeStatusRecord[]>([])

const attentionCount = computed(() => {
  const fencedCount = runtimes.value.filter(r => r.fenced).length
  return approvals.value.length + fencedCount
})

let closed = false
let pendingRefresh = false
let refreshTimer: ReturnType<typeof setTimeout> | undefined
let fallbackTimer: ReturnType<typeof setInterval> | undefined

async function refresh() {
  if (closed) return
  if (loading.value) {
    pendingRefresh = true
    return
  }
  loading.value = true
  try {
    const [catRes, plugRes, grantRes, appRes, rtRes] = await Promise.all([
      ipc.toolCenter.request('catalog'),
      ipc.toolCenter.request('plugins'),
      ipc.toolCenter.request('grants'),
      ipc.toolCenter.request('approvals'),
      ipc.toolCenter.request('active-runtimes'),
    ])
    if (!plugRes.success) throw Error(plugRes.msg || '无法连接托管后端')
    catalog.value = catRes.success && Array.isArray(catRes.data) ? (catRes.data as DirectTool[]) : []
    plugins.value = Array.isArray(plugRes.data) ? (plugRes.data as PluginSummary[]) : []
    grants.value = grantRes.success && Array.isArray(grantRes.data) ? (grantRes.data as CapabilityGrantRecord[]) : []
    approvals.value = appRes.success && Array.isArray(appRes.data) ? (appRes.data as PendingApproval[]) : []
    runtimes.value = rtRes.success && Array.isArray(rtRes.data) ? (rtRes.data as RuntimeStatusRecord[]) : []
    error.value = ''
  } catch (e) {
    error.value = e instanceof Error ? e.message : '暂时无法连接桌面托管的后端'
  } finally {
    loading.value = false
    if (pendingRefresh) {
      pendingRefresh = false
      scheduleRefresh()
    }
  }
}

function scheduleRefresh() {
  if (!refreshTimer && !closed) {
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined
      void refresh()
    }, 120)
  }
}

async function decideApproval(id: string, allow: boolean) {
  if (approvalBusy.value) return
  approvalBusy.value = true
  approvalFeedback.value = ''
  try {
    const reply = await ipc.toolCenter.request('decide-approval', { id, allow })
    if (!reply.success) {
      approvalFeedback.value = reply.msg || '该审批已过期或已处理'
    } else {
      approvalFeedback.value = allow ? '已批准本次工具执行' : '已拒绝本次工具执行'
    }
    scheduleRefresh()
  } finally {
    approvalBusy.value = false
  }
}

let stopRefreshListener: (() => void) | undefined
let stopTabListener: (() => void) | undefined

onMounted(() => {
  stopRefreshListener = window.electron.ipcRenderer.on('tools:refresh', (_: unknown, connected?: boolean) => {
    if (connected !== undefined) online.value = connected
    scheduleRefresh()
  })
  stopTabListener = window.electron.ipcRenderer.on('tools:tab', (_: unknown, nextTab?: string) => {
    if (nextTab === 'toolbox' || nextTab === 'manage') tab.value = nextTab
  })
  window.electron.ipcRenderer.send('tools:ready')
  window.addEventListener('focus', scheduleRefresh)
  fallbackTimer = setInterval(() => {
    // Pending policy decisions can precede motor.tool.started.
    if (!document.hidden) scheduleRefresh()
  }, 4000)
  void refresh()
})

onUnmounted(() => {
  closed = true
  clearTimeout(refreshTimer)
  clearInterval(fallbackTimer)
  window.removeEventListener('focus', scheduleRefresh)
  stopRefreshListener?.()
  stopTabListener?.()
})
</script>

<template>
  <main class="tc-root">
    <header class="tc-header">
      <div class="tc-brand">
        <h1>工具中心</h1>
        <small role="status">
          {{ error ? '连接异常' : online ? '实时同步' : '定时同步' }}
        </small>
      </div>

      <nav class="tc-tabs" role="tablist" aria-label="工具中心视图切换">
        <button
          type="button"
          role="tab"
          class="tc-tab"
          :aria-selected="tab === 'toolbox'"
          :class="{ active: tab === 'toolbox' }"
          @click="tab = 'toolbox'"
        >
          工具箱 ({{ catalog.length }})
        </button>
        <button
          type="button"
          role="tab"
          class="tc-tab"
          :aria-selected="tab === 'manage'"
          :class="{ active: tab === 'manage' }"
          @click="tab = 'manage'"
        >
          插件管理 ({{ plugins.length }})
          <span v-if="attentionCount" class="tc-alert-pill">{{ attentionCount }}</span>
        </button>
      </nav>

      <div class="tc-actions">
        <button type="button" class="tc-btn" @click="ipc.jobQueue.openQueue()">
          后台任务
        </button>
        <button type="button" class="tc-btn" :disabled="loading" @click="refresh()">
          刷新
        </button>
      </div>
    </header>

    <p v-if="error" class="tc-error-banner" role="alert">
      {{ error }}。请确认由本次桌面应用托管启动后端服务。
    </p>

    <section v-if="approvals.length" class="tc-approvals" aria-label="待确认单次工具调用审批">
      <div class="tc-app-header">
        <strong>待你确认的工具调用请求（{{ approvals.length }}）</strong>
        <small>单次审批绑定当前规范化参数，60 秒未确认自动拒绝。</small>
      </div>
      <div v-for="item in approvals" :key="item.id" class="tc-app-card">
        <div class="tc-app-info">
          <div>
            <strong>{{ principalLabel(item.caller.principal) }}</strong>
            申请调用
            <code class="tc-mono">{{ item.toolId }}.{{ item.capability }}</code>
            <span v-if="item.directory" class="tc-mono">（目录：{{ item.directory }}）</span>
          </div>
          <details>
            <summary>查看本次参数明细</summary>
            <pre class="tc-mono">{{ JSON.stringify(item.params, null, 2) }}</pre>
          </details>
        </div>
        <div class="tc-app-btns">
          <button
            type="button"
            class="tc-primary-btn"
            :disabled="approvalBusy"
            @click="decideApproval(item.id, true)"
          >
            允许本次执行
          </button>
          <button
            type="button"
            class="tc-danger-btn"
            :disabled="approvalBusy"
            @click="decideApproval(item.id, false)"
          >
            拒绝
          </button>
        </div>
      </div>
      <small v-if="approvalFeedback" role="status">{{ approvalFeedback }}</small>
    </section>

    <ToolboxView
      v-if="tab === 'toolbox'"
      :tools="catalog"
      :loading="loading"
      @open-manage="tab = 'manage'"
      @activity-changed="scheduleRefresh"
    />
    <PluginManageView
      v-else
      :plugins="plugins"
      :grants="grants"
      :runtimes="runtimes"
      :loading="loading"
      @changed="scheduleRefresh"
    />
  </main>
</template>

<style scoped>
.tc-root {
  box-sizing: border-box;
  height: 100vh;
  display: flex;
  flex-direction: column;
  gap: var(--human-space-section);
  padding: var(--human-space-page);
  background: var(--human-bg);
  color: var(--human-text);
  font: var(--human-text-sm) / var(--human-line-height) var(--human-font-body);
  overflow-y: auto;
  overflow-wrap: anywhere;
}
.tc-header,
.tc-brand,
.tc-tabs,
.tc-actions,
.tc-app-header,
.tc-app-card,
.tc-app-btns {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--human-spacing-3);
}
.tc-header,
.tc-app-header,
.tc-app-card {
  justify-content: space-between;
}
h1 {
  margin: 0;
  font-size: var(--human-text-title);
}
p,
pre {
  margin: 0;
}
small {
  color: var(--human-text-muted);
  font-size: var(--human-text-xs);
}
.tc-tabs {
  gap: var(--human-spacing-1);
  background: var(--human-surface);
  border: 1px solid var(--human-border);
  border-radius: var(--human-radius-control);
  padding: var(--human-spacing-1);
}
.tc-tab {
  cursor: pointer;
  font: inherit;
  font-weight: 600;
  color: var(--human-text-muted);
  background: none;
  border: 1px solid transparent;
  border-radius: var(--human-radius-control);
  padding: var(--human-space-control-y) var(--human-space-control-x);
  display: inline-flex;
  align-items: center;
  gap: var(--human-spacing-2);
}
.tc-tab.active {
  color: var(--human-accent);
  background: var(--human-accent-soft);
  border-color: var(--human-accent);
}
.tc-alert-pill {
  font-size: var(--human-text-xs);
  border-radius: var(--human-radius-pill);
  padding: var(--human-spacing-half) var(--human-space-compact-x);
  background: var(--human-warning-soft);
  color: var(--human-warning);
  font-variant-numeric: tabular-nums;
}
.tc-btn,
.tc-primary-btn,
.tc-danger-btn {
  cursor: pointer;
  font: inherit;
  border-radius: var(--human-radius-control);
  padding: var(--human-space-control-y) var(--human-space-control-x);
  border: 1px solid var(--human-border);
  background: var(--human-surface-raised);
  color: var(--human-text);
}
.tc-primary-btn {
  background: var(--human-accent-strong);
  border-color: var(--human-accent-strong);
  color: var(--human-on-accent);
}
.tc-danger-btn {
  background: var(--human-danger-soft);
  border-color: var(--human-danger);
  color: var(--human-danger);
}
button:disabled {
  opacity: 0.45;
  cursor: default;
}
.tc-error-banner {
  border-radius: var(--human-radius-control);
  padding: var(--human-space-control-y) var(--human-space-control-x);
  background: var(--human-danger-soft);
  border: 1px solid var(--human-danger);
  color: var(--human-danger);
}
.tc-approvals {
  border-radius: var(--human-radius-card);
  padding: var(--human-space-panel);
  background: var(--human-warning-soft);
  border: 1px solid var(--human-warning);
  display: flex;
  flex-direction: column;
  gap: var(--human-spacing-2);
}
.tc-app-card {
  border-radius: var(--human-radius-control);
  padding: var(--human-space-control-y) var(--human-space-control-x);
  background: var(--human-surface);
  border: 1px solid var(--human-border);
}
.tc-app-info details {
  margin-top: var(--human-spacing-1);
}
.tc-app-info summary {
  cursor: pointer;
  color: var(--human-accent);
  font-size: var(--human-text-xs);
}
.tc-app-info pre {
  margin-top: var(--human-spacing-1);
  padding: var(--human-space-compact-y) var(--human-space-compact-x);
  background: var(--human-input);
  border-radius: var(--human-radius-control);
  white-space: pre-wrap;
}
.tc-mono {
  font-family: var(--human-font-mono);
  font-size: var(--human-text-xs);
  font-variant-numeric: tabular-nums;
}
</style>
