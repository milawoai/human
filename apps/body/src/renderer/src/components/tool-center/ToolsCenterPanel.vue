<script setup lang="ts">
import { computed, inject, onMounted, onUnmounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import type { IpcProxy } from '@renderer/plugin/ipc'
import {
  type CapabilityGrantRecord,
  type DirectTool,
  type ToolActivitySnapshot,
  type PluginSummary,
  type RuntimeStatusRecord,
} from '@shared/toolCenter'
import JobQueuePanel from '../job-queue/JobQueuePanel.vue'
import ToolboxView from './ToolboxView.vue'
import PluginManageView from './PluginManageView.vue'

const ipc = inject<IpcProxy>('ipc')!
const route = useRoute()

type Tab = 'toolbox' | 'queue' | 'manage'
const tab = ref<Tab>(route.query.tab === 'manage' || route.query.tab === 'queue' ? route.query.tab : 'toolbox')
const queue = ref<InstanceType<typeof JobQueuePanel>>()
const online = ref(false)
const loading = ref(false)
const error = ref('')
const managed = ref(0)
const approvalCount = ref(0)
const catalog = ref<DirectTool[]>([])
const plugins = ref<PluginSummary[]>([])
const grants = ref<CapabilityGrantRecord[]>([])
const runtimes = ref<RuntimeStatusRecord[]>([])
const attentionCount = computed(() => runtimes.value.filter(r => r.fenced).length)

function onActivity(snapshot: ToolActivitySnapshot) {
  runtimes.value = snapshot.runtimes
  approvalCount.value = snapshot.approvals.length
}
function openQueue(jobId?: string) {
  tab.value = 'queue'
  queue.value?.showJob(jobId)
}
function refreshAll() {
  scheduleRefresh()
  queue.value?.schedule()
}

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
    const [catRes, plugRes, grantRes] = await Promise.all([
      ipc.toolCenter.request('catalog'),
      ipc.toolCenter.request('plugins'),
      ipc.toolCenter.request('grants'),
    ])
    if (!plugRes.success) throw Error(plugRes.msg || '无法连接托管后端')
    catalog.value = catRes.success && Array.isArray(catRes.data) ? (catRes.data as DirectTool[]) : []
    plugins.value = Array.isArray(plugRes.data) ? (plugRes.data as PluginSummary[]) : []
    grants.value = grantRes.success && Array.isArray(grantRes.data) ? (grantRes.data as CapabilityGrantRecord[]) : []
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

let stopRefreshListener: (() => void) | undefined
let stopTabListener: (() => void) | undefined

onMounted(() => {
  stopRefreshListener = window.electron.ipcRenderer.on('tools:refresh', (_: unknown, connected?: boolean) => {
    if (connected !== undefined) online.value = connected
    scheduleRefresh()
  })
  stopTabListener = window.electron.ipcRenderer.on('tools:tab', (_: unknown, nextTab?: string) => {
    if (nextTab === 'queue') openQueue()
    else if (nextTab === 'toolbox' || nextTab === 'manage') tab.value = nextTab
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
  <main class="tc-root" :class="{ 'tc-queue': tab === 'queue' }">
    <header class="tc-header">
      <div class="tc-brand">
        <h1>工作中心</h1>
        <small v-if="tab !== 'queue'" role="status">
          {{ error ? '连接异常' : online ? '实时同步' : '定时同步' }}
        </small>
      </div>

      <nav class="tc-tabs" role="tablist" aria-label="工作中心视图切换">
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
          :aria-selected="tab === 'queue'"
          :class="{ active: tab === 'queue' }"
          @click="openQueue()"
        >
          后台任务 ({{ managed }})
          <span v-if="approvalCount" class="tc-alert-pill">{{ approvalCount }} 待审批</span>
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

      <button type="button" class="tc-btn" :disabled="loading" @click="refreshAll()">刷新</button>
    </header>

    <p v-if="error && tab !== 'queue'" class="tc-error-banner" role="alert">
      {{ error }}。请确认由本次桌面应用托管启动后端服务。
    </p>

    <ToolboxView
      v-show="tab === 'toolbox'"
      @show-job="openQueue"
      :tools="catalog"
      :loading="loading"
      @open-manage="tab = 'manage'"
      @activity-changed="refreshAll"
    />
    <JobQueuePanel
      v-show="tab === 'queue'"
      ref="queue"
      @count="managed = $event"
      @activity="onActivity"
      @open-manage="tab = 'manage'"
    />
    <PluginManageView
      v-show="tab === 'manage'"
      :plugins="plugins"
      :grants="grants"
      :runtimes="runtimes"
      :loading="loading"
      @changed="refreshAll"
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
.tc-queue {
  padding: 0;
  gap: 0;
  overflow: hidden;
}
.tc-queue .tc-header {
  padding: var(--human-space-page) var(--human-space-page) 0;
}
.tc-header, .tc-brand, .tc-tabs {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--human-space-related);
}
.tc-header {
  justify-content: space-between;
  flex-shrink: 0;
}
h1 {
  margin: 0;
  font-size: var(--human-text-title);
}
p {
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
.tc-btn {
  cursor: pointer;
  font: inherit;
  border-radius: var(--human-radius-control);
  padding: var(--human-space-control-y) var(--human-space-control-x);
  border: 1px solid var(--human-border);
  background: var(--human-surface-raised);
  color: var(--human-text);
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
@media (max-width: 850px) {
  .tc-tabs { order: 1; width: 100%; box-sizing: border-box; }
  .tc-tab { flex: 1; justify-content: center; }
}
</style>
