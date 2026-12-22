<script setup lang="ts">
import { computed, inject, reactive, ref, watch } from 'vue'
import type { IpcProxy } from '@renderer/plugin/ipc'
import {
  categoryLabel,
  describeRuntimeState,
  formatDurationMs,
  invocationStateLabel,
  originLabel,
  principalLabel,
  riskInfo,
  type CapabilityGrantRecord,
  type DependencyCheck,
  type InvocationRecord,
  type PluginCapabilityInfo,
  type PluginDetail,
  type PluginSummary,
  type RuntimeStatusRecord,
} from '@shared/toolCenter'

const props = defineProps<{
  plugins: PluginSummary[]
  grants: CapabilityGrantRecord[]
  runtimes: RuntimeStatusRecord[]
  loading: boolean
}>()

const emit = defineEmits<{
  (e: 'changed'): void
}>()

const ipc = inject<IpcProxy>('ipc')!

const searchQuery = ref('')
const filterMode = ref<'all' | 'enabled' | 'disabled' | 'attention'>('all')
const registerOpen = ref(false)
const regForm = reactive({
  toolId: '',
  packageName: '',
  origin: 'bundled' as 'bundled' | 'installed',
})
const regNotice = ref('')
const regError = ref('')
const busy = ref(false)

const runtimeByTool = computed(() => {
  const map = new Map<string, RuntimeStatusRecord>()
  for (const rt of props.runtimes) {
    if (rt.id) map.set(rt.id, rt)
  }
  return map
})

function stateOf(plugin: PluginSummary) {
  const rt = runtimeByTool.value.get(plugin.id)
  return describeRuntimeState({
    enabled: plugin.enabled,
    loaded: rt?.loaded ?? plugin.loaded,
    status: rt?.status ?? plugin.status,
    fenced: rt?.fenced,
    paused: rt?.paused,
    ownership: rt?.ownership,
    resident: rt?.resident,
    activeCallCount: rt?.calls?.length ?? 0,
  })
}

const filteredPlugins = computed(() => {
  const q = searchQuery.value.trim().toLowerCase()
  return props.plugins.filter(p => {
    const rt = runtimeByTool.value.get(p.id)
    if (filterMode.value === 'enabled' && !p.enabled) return false
    if (filterMode.value === 'disabled' && p.enabled) return false
    if (
      filterMode.value === 'attention' &&
      !p.loaded &&
      !rt?.loaded &&
      !rt?.fenced &&
      !rt?.paused &&
      !(rt?.calls?.length)
    ) {
      return false
    }
    if (!q) return true
    return `${p.name} ${p.id}`.toLowerCase().includes(q)
  })
})

const selectedId = ref('')
const detail = ref<PluginDetail | null>(null)
const selectedRuntime = ref<RuntimeStatusRecord | null>(null)
const doctorChecks = ref<DependencyCheck[] | null>(null)
const detailError = ref('')
const actionFeedback = ref('')
const actionError = ref('')
const copiedCmd = ref('')

// Inline flow states (avoiding disruptive modals unless confirmation is needed)
const enableWizardOpen = ref(false)
const enableGrantDrafts = reactive<
  Record<
    string,
    {
      user: 'allow' | 'deny'
      agent: 'allow' | 'ask' | 'deny'
      automation: 'allow' | 'ask' | 'deny'
      directory: string
    }
  >
>({})

const removeConfirmOpen = ref(false)
const fenceConfirmOpen = ref(false)
const stopConflictCalls = ref<InvocationRecord[] | null>(null)

// Per-capability live grant edit drafts for already-enabled plugins
const grantDrafts = reactive<
  Record<
    string,
    {
      user: 'allow' | 'ask' | 'deny'
      agent: 'allow' | 'ask' | 'deny'
      automation: 'allow' | 'ask' | 'deny'
      directory: string
    }
  >
>({})

function syncGrantDrafts() {
  if (!detail.value) return
  for (const cap of detail.value.capabilities) {
    const key = `${detail.value.id}:${cap.name}`
    const existing = props.grants.find(
      g => g.toolId === detail.value!.id && g.capability === cap.name,
    )
    if (existing) {
      grantDrafts[key] = {
        user: existing.grants.user.mode,
        agent: existing.grants.agent.mode,
        automation: existing.grants.automation.mode,
        directory: existing.grants.agent.directory || existing.grants.automation.directory || '',
      }
    }
  }
}

watch(() => JSON.stringify(props.grants.filter(g => g.toolId === selectedId.value)), syncGrantDrafts)

async function loadSelectedDetail(id: string, clearFeedback = true) {
  if (!id) {
    detail.value = null
    selectedRuntime.value = null
    return
  }
  detailError.value = ''
  if (clearFeedback) {
    actionFeedback.value = ''
    actionError.value = ''
    enableWizardOpen.value = false
    removeConfirmOpen.value = false
    fenceConfirmOpen.value = false
    stopConflictCalls.value = null
    doctorChecks.value = null
  }
  const [detRes, rtRes] = await Promise.all([
    ipc.toolCenter.request('plugin-detail', id),
    ipc.toolCenter.request('runtime', id),
  ])
  if (selectedId.value !== id) return
  if (!detRes.success) {
    detailError.value = detRes.msg || '无法读取插件详情'
    detail.value = null
    return
  }
  const changed = detail.value?.id !== id || detail.value?.version !== detRes.data.version
  detail.value = detRes.data as PluginDetail
  selectedRuntime.value = rtRes.success ? (rtRes.data as RuntimeStatusRecord) : null
  if (changed || clearFeedback) syncGrantDrafts()
}

watch(
  () => props.plugins,
  list => {
    if (!list.length) {
      selectedId.value = ''
      detail.value = null
      return
    }
    if (!list.some(p => p.id === selectedId.value)) {
      selectedId.value = list[0].id
    } else {
      void loadSelectedDetail(selectedId.value, false)
    }
  },
  { immediate: true },
)

watch(selectedId, id => {
  if (id) void loadSelectedDetail(id, true)
}, { immediate: true })

const selectedState = computed(() => {
  if (!detail.value) return null
  return describeRuntimeState({
    enabled: detail.value.enabled,
    loaded: selectedRuntime.value?.loaded ?? detail.value.loaded,
    status: selectedRuntime.value?.status ?? detail.value.status,
    fenced: selectedRuntime.value?.fenced,
    paused: selectedRuntime.value?.paused,
    ownership: selectedRuntime.value?.ownership,
    resident: selectedRuntime.value?.resident,
    activeCallCount: selectedRuntime.value?.calls?.length ?? 0,
  })
})

const ytDlpNotRegistered = computed(() => !props.plugins.some(p => p.id === 'yt-dlp'))

function fillBundledYtDlp() {
  regForm.toolId = 'yt-dlp'
  regForm.packageName = '@human/yt-dlp-tool'
  regForm.origin = 'bundled'
  registerOpen.value = true
}

async function pickPackageDirectory() {
  regError.value = ''
  const reply = await ipc.toolCenter.pickPluginPackage()
  if (!reply.success) {
    regError.value = reply.msg || '无法解析所选插件包目录'
    return
  }
  if (!reply.data?.canceled) {
    regForm.toolId = reply.data.toolId || ''
    regForm.packageName = reply.data.packageName || ''
    regForm.origin = reply.data.origin === 'bundled' ? 'bundled' : 'installed'
  }
}

const preview = ref<{ root: string; id: string; name: string; version: string; entry: string; token: string; conflict: boolean }>()

async function development(action: 'preview' | 'register' | 'reload' | 'revoke') {
  if (busy.value) return
  busy.value = true
  regError.value = regNotice.value = actionError.value = actionFeedback.value = ''
  const registration = action === 'preview' || action === 'register'
  try {
    let value: unknown = selectedId.value
    if (action === 'preview') {
      preview.value = undefined
      const choice = await ipc.toolCenter.pickPath({ kind: 'directory' })
      if (!choice.success || choice.data?.canceled) return
      value = choice.data.path
    } else if (action === 'register') {
      if (!preview.value) return
      value = { token: preview.value.token, replace: preview.value.conflict }
      preview.value = undefined
    }
    const reply = await ipc.toolCenter.request('development-' + action, value)
    if (!reply.success) throw Error(reply.msg || '开发插件操作失败')
    if (action === 'preview') {
      preview.value = reply.data
      return
    }
    if (registration) {
      regNotice.value = '开发包已登记，默认禁用。请体检并确认权限。'
      selectedId.value = reply.data.id
    } else {
      actionFeedback.value = action === 'reload' ? '后端已重启，请重新启用。' : '已撤销源码授权。'
    }
    emit('changed')
  } catch (error) {
    const message = error instanceof Error ? error.message : '开发插件操作失败'
    if (registration) regError.value = message
    else actionError.value = message
  } finally {
    busy.value = false
  }
}

async function submitRegisterPlugin() {
  if (busy.value) return
  regError.value = ''
  regNotice.value = ''
  const toolId = regForm.toolId.trim()
  const packageName = regForm.packageName.trim()
  if (!toolId || !packageName) {
    regError.value = '请填写工具 ID 与插件包名称'
    return
  }
  busy.value = true
  try {
    const reply = await ipc.toolCenter.request('register-plugin', {
      toolId,
      packageName,
      origin: regForm.origin,
    })
    if (!reply.success) {
      regError.value = reply.msg || '插件预检或登记失败'
      return
    }
    regNotice.value = `已成功登记「${reply.data?.name || toolId}」（默认保持禁用，请先体检并确认权限后启用）`
    regForm.toolId = ''
    regForm.packageName = ''
    emit('changed')
    selectedId.value = toolId
  } finally {
    busy.value = false
  }
}

async function runDoctor(): Promise<boolean> {
  if (!detail.value || busy.value) return false
  busy.value = true
  actionError.value = ''
  try {
    const reply = await ipc.toolCenter.request('doctor', detail.value.id)
    if (!reply.success) {
      actionError.value = reply.msg || '依赖体检执行失败'
      return false
    }
    const list = Array.isArray(reply.data) ? (reply.data as DependencyCheck[]) : []
    doctorChecks.value = list
    const failedRequired = list.some(item => item.required && !item.ok)
    if (!list.length) {
      actionFeedback.value = '该工具无需外部命令行依赖，环境检查通过。'
    } else if (failedRequired) {
      actionError.value = '存在缺失或未就绪的必需运行依赖，请按下方安装命令安装后重新检测。'
    } else {
      actionFeedback.value = '全部必需运行依赖已就绪。'
    }
    return !failedRequired
  } finally {
    busy.value = false
  }
}

function defaultEnableDraftFor(cap: PluginCapabilityInfo) {
  const aud = cap.audience ?? ['user', 'agent', 'automation', 'system']
  const risk = cap.risk ?? 'public-read'
  const user: 'allow' | 'deny' =
    !aud.includes('user') || risk === 'internal' ? 'deny' : 'allow'
  const agent: 'allow' | 'ask' | 'deny' =
    !aud.includes('agent') || risk === 'internal' || risk === 'private-read' || risk === 'controlled-write'
      ? 'deny'
      : risk === 'bulk-write'
        ? 'ask'
        : 'allow'
  const automation: 'allow' | 'ask' | 'deny' =
    !aud.includes('automation') ||
    risk === 'internal' ||
    risk === 'private-read' ||
    risk === 'bulk-write' ||
    risk === 'controlled-write'
      ? 'deny'
      : 'allow'
  return { user, agent, automation, directory: '' }
}

async function prepareEnableWizard() {
  if (!detail.value || busy.value) return
  actionError.value = ''
  actionFeedback.value = ''
  if (detail.value.dependencies.length > 0) {
    const ok = await runDoctor()
    if (!ok) return
  }
  for (const cap of detail.value.capabilities) {
    const saved = detail.value.grants?.find(row => row.capability === cap.name)?.grants
    const roots = new Set([saved?.agent.directory, saved?.automation.directory].filter(Boolean))
    enableGrantDrafts[cap.name] = saved ? {
      user: saved.user.mode === 'allow' ? 'allow' : 'deny',
      agent: saved.agent.mode,
      automation: saved.automation.mode,
      directory: roots.size === 1 ? [...roots][0] || '' : '',
    } : defaultEnableDraftFor(cap)
  }
  enableWizardOpen.value = true
}

function actorAllowedInPolicy(cap: PluginCapabilityInfo, actor: 'user' | 'agent' | 'automation') {
  const aud = cap.audience ?? ['user', 'agent', 'automation', 'system']
  if (!aud.includes(actor)) return false
  const risk = cap.risk ?? 'public-read'
  if (risk === 'internal') return false
  if (risk === 'private-read' && actor !== 'user') return false
  if (risk === 'bulk-write' && actor === 'automation') return false
  return true
}

async function pickDirectoryForDraft(target: { directory: string }) {
  const reply = await ipc.toolCenter.pickPath({
    kind: 'directory',
    defaultPath: target.directory || undefined,
  })
  if (reply.success && !reply.data?.canceled && typeof reply.data?.path === 'string') {
    target.directory = reply.data.path
  }
}

async function confirmEnableAndAuthorize() {
  const d = detail.value
  if (!d || busy.value) return
  for (const cap of d.capabilities) {
    const draft = enableGrantDrafts[cap.name]
    if (
      cap.risk === 'controlled-write' &&
      (draft?.agent !== 'deny' || draft?.automation !== 'deny') &&
      !draft?.directory
    ) {
      actionError.value = `能力「${cap.name}」为受控目录写入，允许 Agent 或自动化调用前必须选择授权目录。`
      return
    }
  }
  busy.value = true
  actionError.value = ''
  try {
    const grants = d.capabilities.map(cap => ({
      capability: cap.name,
      ...enableGrantDrafts[cap.name],
    }))
    const enableRes = await ipc.toolCenter.request('enable', { toolId: d.id, version: d.version, grants })
    if (!enableRes.success) {
      actionError.value = enableRes.msg || '启用失败，请复核权限与目录'
      return
    }
    enableWizardOpen.value = false
    actionFeedback.value = `「${d.name}」已启用并应用各主体授权。`
    emit('changed')
    await loadSelectedDetail(d.id, false)
  } finally {
    busy.value = false
  }
}

async function disablePlugin() {
  if (!detail.value || busy.value) return
  busy.value = true
  actionError.value = ''
  actionFeedback.value = ''
  try {
    const reply = await ipc.toolCenter.request('disable', detail.value.id)
    if (!reply.success) {
      actionError.value = reply.msg || '禁用工具失败'
      return
    }
    actionFeedback.value = `已禁用「${detail.value.name}」，新调用已收回且运行体已释放。`
    emit('changed')
    await loadSelectedDetail(detail.value.id, false)
  } finally {
    busy.value = false
  }
}

async function confirmRemovePlugin() {
  const d = detail.value
  if (!d || busy.value || d.removable === false) return
  busy.value = true
  actionError.value = ''
  try {
    const reply = await ipc.toolCenter.request('remove', d.id)
    if (!reply.success) {
      actionError.value = reply.msg || '移除登记失败'
      return
    }
    removeConfirmOpen.value = false
    actionFeedback.value = `已移除「${d.name}」登记（本机已安装软件与历史记录已保留）。`
    emit('changed')
  } finally {
    busy.value = false
  }
}

async function saveCapabilityGrants(cap: PluginCapabilityInfo) {
  const d = detail.value
  if (!d || busy.value) return
  const key = `${d.id}:${cap.name}`
  const draft = grantDrafts[key]
  if (!draft) return
  if (
    cap.risk === 'controlled-write' &&
    (draft.agent !== 'deny' || draft.automation !== 'deny') &&
    !draft.directory
  ) {
    actionError.value = `能力「${cap.name}」授权给 Agent 或自动化前必须选择已存在的受控目录。`
    return
  }
  busy.value = true
  actionError.value = ''
  actionFeedback.value = ''
  try {
    for (const principal of ['user', 'agent', 'automation'] as const) {
      if (!actorAllowedInPolicy(cap, principal)) continue
      const mode = draft[principal]
      const needsDir = cap.risk === 'controlled-write' && principal !== 'user' && mode !== 'deny'
      const reply = await ipc.toolCenter.request('set-grant', {
        toolId: d.id,
        version: d.version,
        capability: cap.name,
        principal,
        mode,
        ...(needsDir ? { directory: draft.directory } : {}),
      })
      if (!reply.success) {
        actionError.value = reply.msg || `更新 ${principalLabel(principal)} 权限失败`
        return
      }
    }
    actionFeedback.value = `已更新能力「${cap.name}」的使用权限，排队中的请求在执行前也会按新权限复核。`
    emit('changed')
  } finally {
    busy.value = false
  }
}

async function stopOrReleaseRuntime(mode?: 'drain' | 'cancel', confirm = false) {
  const d = detail.value
  if (!d || busy.value) return
  busy.value = true
  actionError.value = ''
  actionFeedback.value = ''
  try {
    const reply = await ipc.toolCenter.request('runtime-stop', {
      toolId: d.id,
      ...(mode ? { mode } : {}),
      ...(confirm ? { confirm: true } : {}),
    })
    if (!reply.success) {
      const activeCalls = (reply.data as { calls?: InvocationRecord[] } | undefined)?.calls
      if (reply.code === 'TOOL_BUSY' && Array.isArray(activeCalls) && activeCalls.length > 0) {
        stopConflictCalls.value = activeCalls
        return
      }
      actionError.value = reply.msg || '停止运行体未完成'
      return
    }
    stopConflictCalls.value = null
    actionFeedback.value =
      selectedRuntime.value?.ownership === 'attached'
        ? '已断开外部服务连接，外部进程本身保持运行。'
        : '运行体已安全停止并释放占用资源。'
    emit('changed')
    await loadSelectedDetail(d.id, false)
  } finally {
    busy.value = false
  }
}

async function resumeStoppedRuntime() {
  const d = detail.value
  if (!d || busy.value) return
  busy.value = true
  actionError.value = ''
  actionFeedback.value = ''
  try {
    const reply = await ipc.toolCenter.request('runtime-start', { toolId: d.id, force: false })
    if (!reply.success) {
      actionError.value = reply.msg || '恢复运行体失败'
      return
    }
    actionFeedback.value = `「${d.name}」已解除手动暂停，恢复可用。`
    emit('changed')
    await loadSelectedDetail(d.id, false)
  } finally {
    busy.value = false
  }
}

async function acknowledgeRuntimeFence() {
  const d = detail.value
  if (!d || busy.value) return
  busy.value = true
  actionError.value = ''
  try {
    const reply = await ipc.toolCenter.request('runtime-acknowledge', {
      toolId: d.id,
      confirm: true,
    })
    if (!reply.success) {
      actionError.value = reply.msg || '原进程可能仍在运行，暂时无法解除资源隔离'
      return
    }
    fenceConfirmOpen.value = false
    actionFeedback.value = '已确认外部状态并解除运行体隔离围栏，不会自动重放此前未确认的调用。'
    emit('changed')
    await loadSelectedDetail(d.id, false)
  } finally {
    busy.value = false
  }
}

async function copyInstallCmd(cmd: string) {
  try {
    await navigator.clipboard.writeText(cmd)
    copiedCmd.value = cmd
    setTimeout(() => {
      if (copiedCmd.value === cmd) copiedCmd.value = ''
    }, 2200)
  } catch {
    actionError.value = '复制命令失败，请手动选中文本复制'
  }
}

const allConflictCallsCancellable = computed(
  () => Boolean(stopConflictCalls.value?.length && stopConflictCalls.value.every(c => c.cancellable)),
)
</script>

<template>
  <div class="pm-shell">
    <section class="pm-register-bar">
      <div class="pm-reg-top">
        <div>
          <strong>插件包登记与治理</strong>
          <small>已落位插件经过静态安全预检后登记进目录，强制默认禁用且零代码执行。</small>
        </div>
        <div class="pm-reg-actions">
          <button
            v-if="ytDlpNotRegistered"
            type="button"
            class="pm-secondary-btn"
            @click="fillBundledYtDlp"
          >
            快速填入随仓 yt-dlp 插件
          </button>
          <button
            type="button"
            class="pm-secondary-btn"
            :aria-expanded="registerOpen"
            @click="registerOpen = !registerOpen"
          >
            {{ registerOpen ? '收起登记面板' : '登记新插件包' }}
          </button>
        </div>
      </div>

      <form v-if="registerOpen" class="pm-reg-form" @submit.prevent="submitRegisterPlugin">
        <div class="pm-reg-fields">
          <label>
            <span>工具 ID</span>
            <input v-model="regForm.toolId" type="text" placeholder="例如 yt-dlp" required />
          </label>
          <label>
            <span>插件包名称（packageName）</span>
            <input v-model="regForm.packageName" type="text" placeholder="例如 @human/yt-dlp-tool" required />
          </label>
          <label>
            <span>包来源</span>
            <select v-model="regForm.origin">
              <option value="bundled">随仓插件（bundled）</option>
              <option value="installed">外部受管目录（installed）</option>
            </select>
          </label>
        </div>
        <div class="pm-reg-btns">
          <button type="button" class="pm-secondary-btn" :disabled="busy" @click="pickPackageDirectory">
            从目录自动识别包信息…
          </button>
          <button type="submit" class="pm-primary-btn" :disabled="busy">
            执行静态预检并登记（默认禁用）
          </button>
        </div>
        <div class="pm-reg-btns">
          <button type="button" class="pm-secondary-btn" :disabled="busy" @click="development('preview')">选择本地开发包…</button>
        </div>
        <section v-if="preview" class="pm-callout tone-info">
          <strong>{{ preview.name }} · {{ preview.version }} · {{ preview.id }}</strong>
          <p>{{ preview.root }} / {{ preview.entry }}</p>
          <p>启用后将以本机权限运行源码及其依赖。只信任你审核过的目录。确认有效期为两分钟。</p>
          <button type="button" class="pm-primary-btn" :disabled="busy" @click="development('register')">
            {{ preview.conflict ? '备份并替换同名登记，保持禁用' : '信任此目录并登记，保持禁用' }}
          </button>
          <button type="button" class="pm-secondary-btn" @click="preview = undefined">取消</button>
        </section>
        <p v-if="regNotice"  class="pm-feedback-ok" role="status">{{ regNotice }}</p>
        <p v-if="regError" class="pm-feedback-err" role="alert">{{ regError }}</p>
      </form>
    </section>

    <div class="pm-columns">
      <aside class="pm-list-pane" aria-label="已登记插件列表">
        <input
          v-model="searchQuery"
          type="search"
          maxlength="80"
          placeholder="搜索插件名称或 ID…"
          aria-label="搜索插件"
        />
        <div class="pm-filter-tabs" role="group" aria-label="按插件状态筛选">
          <button
            type="button"
            class="pm-pill"
            :class="{ active: filterMode === 'all' }"
            @click="filterMode = 'all'"
          >
            全部 ({{ plugins.length }})
          </button>
          <button
            type="button"
            class="pm-pill"
            :class="{ active: filterMode === 'enabled' }"
            @click="filterMode = 'enabled'"
          >
            已启用
          </button>
          <button
            type="button"
            class="pm-pill"
            :class="{ active: filterMode === 'disabled' }"
            @click="filterMode = 'disabled'"
          >
            已禁用
          </button>
          <button
            type="button"
            class="pm-pill"
            :class="{ active: filterMode === 'attention' }"
            @click="filterMode = 'attention'"
          >
            驻留/待处理
          </button>
        </div>

        <p v-if="!filteredPlugins.length" class="pm-empty">没有符合筛选条件的插件登记。</p>

        <ul v-else class="pm-plugin-list">
          <li v-for="item in filteredPlugins" :key="item.id">
            <button
              type="button"
              class="pm-plugin-row"
              :class="{ selected: item.id === selectedId }"
              @click="selectedId = item.id"
            >
              <div class="pm-row-head">
                <strong>{{ item.name }}</strong>
                <code class="pm-mono">{{ item.id }}</code>
              </div>
              <div class="pm-state-badges">
                <span class="pm-badge" :class="item.enabled ? 'tone-info' : 'tone-neutral'">
                  {{ stateOf(item).expectedLabel }}
                </span>
                <span class="pm-badge" :class="'tone-' + stateOf(item).tone">
                  {{ stateOf(item).actualLabel }}
                </span>
              </div>
            </button>
          </li>
        </ul>
      </aside>

      <section v-if="detail && selectedState" class="pm-detail-pane" aria-label="插件治理详情">
        <header class="pm-detail-head">
          <div>
            <div class="pm-title-row">
              <h2>{{ detail.name }}</h2>
              <code class="pm-mono">v{{ detail.version }}</code>
              <span class="pm-badge tone-neutral">{{ originLabel(detail.origin) }}</span>
              <span v-if="detail.category" class="pm-badge tone-neutral">
                {{ categoryLabel(detail.category) }}
              </span>
            </div>
            <p v-if="detail.description" class="pm-desc">{{ detail.description }}</p>
          </div>

          <div class="pm-head-actions">
            <template v-if="detail.origin === 'development'">
              <button type="button" class="pm-secondary-btn" :disabled="busy" @click="development('reload')">重载开发包…</button>
              <button type="button" class="pm-secondary-btn" :disabled="busy" @click="development('revoke')">撤销源码授权…</button>
            </template>
            <button
              v-if="!detail.enabled"
              type="button"
              class="pm-primary-btn"
              :disabled="busy"
              @click="prepareEnableWizard"
            >
              启用并确认授权…
            </button>
            <button
              v-else
              type="button"
              class="pm-secondary-btn"
              :disabled="busy"
              @click="disablePlugin"
            >
              禁用工具
            </button>

            <button
              type="button"
              class="pm-danger-btn"
              :disabled="busy || detail.removable === false"
              :title="detail.removable === false ? '核心内置工具受保护，不可移除' : '移除此插件登记'"
              @click="removeConfirmOpen = true"
            >
              {{ detail.removable === false ? '核心工具不可移除' : '移除登记' }}
            </button>
          </div>
        </header>

        <div class="pm-status-banner" :class="'tone-' + selectedState.tone">
          <div class="pm-state-badges">
            <strong>{{ selectedState.expectedLabel }}</strong>
            <span>·</span>
            <strong>{{ selectedState.actualLabel }}</strong>
          </div>
          <small>{{ selectedState.detail }}</small>
        </div>

        <p v-if="actionFeedback" class="pm-feedback-ok" role="status">{{ actionFeedback }}</p>
        <p v-if="actionError" class="pm-feedback-err" role="alert">{{ actionError }}</p>

        <section v-if="removeConfirmOpen" class="pm-callout tone-danger" role="region" aria-label="确认移除插件登记">
          <strong>确认移除「{{ detail.name }}」（{{ detail.id }}）？</strong>
          <p>
            仅移除 Human 内的工具登记与本地配置文件，<strong>保留你系统中已安装的软件（如 brew 安装的命令）以及过往调用与任务历史记录</strong>。若工具正在运行则会拒绝移除。
          </p>
          <div class="pm-reg-btns">
            <button type="button" class="pm-danger-btn" :disabled="busy" @click="confirmRemovePlugin">
              确认移除登记
            </button>
            <button type="button" class="pm-secondary-btn" :disabled="busy" @click="removeConfirmOpen = false">
              取消
            </button>
          </div>
        </section>

        <section v-if="enableWizardOpen" class="pm-callout tone-info" role="region" aria-label="启用即授权确认">
          <strong>启用即授权 · 请确认各调用主体默认权限</strong>
          <small>打开工具总开关的同时为各主体设定能力级使用许可，后续随时可在下方调整。</small>
          <div v-for="cap in detail.capabilities" :key="'wiz:' + cap.name" class="pm-grant-card">
            <div class="pm-row-head">
              <strong>{{ cap.description || cap.name }}</strong>
              <code class="pm-mono">{{ cap.name }}</code>
              <span class="pm-badge" :class="'tone-' + riskInfo(cap.risk).tone">
                {{ riskInfo(cap.risk).label }}
              </span>
            </div>
            <div v-if="enableGrantDrafts[cap.name]" class="pm-grant-controls">
              <label v-if="actorAllowedInPolicy(cap, 'user')">
                <span>用户直接使用</span>
                <select v-model="enableGrantDrafts[cap.name].user">
                  <option value="allow">允许</option>
                  <option value="deny">禁止</option>
                </select>
              </label>
              <label v-if="actorAllowedInPolicy(cap, 'agent')">
                <span>Agent 自主调用</span>
                <select v-model="enableGrantDrafts[cap.name].agent">
                  <option v-if="cap.risk !== 'bulk-write'" value="allow">允许</option>
                  <option value="ask">每次需人工确认</option>
                  <option value="deny">禁止</option>
                </select>
              </label>
              <label v-if="actorAllowedInPolicy(cap, 'automation')">
                <span>自动化规则</span>
                <select v-model="enableGrantDrafts[cap.name].automation">
                  <option value="allow">允许</option>
                  <option value="ask">每次需人工确认</option>
                  <option value="deny">禁止</option>
                </select>
              </label>
            </div>
            <div
              v-if="
                cap.risk === 'controlled-write' &&
                enableGrantDrafts[cap.name] &&
                (enableGrantDrafts[cap.name].agent !== 'deny' || enableGrantDrafts[cap.name].automation !== 'deny')
              "
              class="pm-dir-row"
            >
              <input
                v-model="enableGrantDrafts[cap.name].directory"
                type="text"
                readonly
                placeholder="必须选择已存在的受控写入目录…"
              />
              <button
                type="button"
                class="pm-secondary-btn"
                @click="pickDirectoryForDraft(enableGrantDrafts[cap.name])"
              >
                选择授权目录…
              </button>
            </div>
          </div>
          <div class="pm-reg-btns">
            <button type="button" class="pm-primary-btn" :disabled="busy" @click="confirmEnableAndAuthorize">
              确认授权并立即启用
            </button>
            <button type="button" class="pm-secondary-btn" :disabled="busy" @click="enableWizardOpen = false">
              暂不启用
            </button>
          </div>
        </section>

        <section class="pm-section" aria-label="外部依赖体检">
          <div class="pm-sec-head">
            <h3>外部依赖体检（Doctor）</h3>
            <button type="button" class="pm-secondary-btn" :disabled="busy" @click="runDoctor">
              {{ doctorChecks ? '重新检测依赖' : '运行依赖体检' }}
            </button>
          </div>
          <p v-if="!detail.dependencies.length" class="pm-muted">
            该插件无外部命令行二进制依赖。
          </p>
          <ul v-else class="pm-dep-list">
            <li v-for="dep in detail.dependencies" :key="dep.id" class="pm-dep-card">
              <div class="pm-row-head">
                <strong class="pm-mono">{{ dep.command }}</strong>
                <span class="pm-badge tone-neutral">{{ dep.required ? '必需依赖' : '可选依赖' }}</span>
                <span v-if="dep.minVersion" class="pm-mono">最低版本 ≥ {{ dep.minVersion }}</span>
                <template v-if="doctorChecks?.find(c => c.id === dep.id)">
                  <span
                    class="pm-badge"
                    :class="doctorChecks.find(c => c.id === dep.id)?.ok ? 'tone-success' : 'tone-danger'"
                  >
                    {{ doctorChecks.find(c => c.id === dep.id)?.ok ? '检测通过' : '未就绪' }}
                  </span>
                </template>
              </div>
              <template v-if="doctorChecks?.find(c => c.id === dep.id)">
                <div v-for="chk in [doctorChecks.find(c => c.id === dep.id)!]" :key="chk.id" class="pm-dep-result">
                  <small v-if="chk.ok">
                    已识别版本 <code class="pm-mono">{{ chk.detectedVersion }}</code> · 路径
                    <code class="pm-mono">{{ chk.resolvedPath }}</code>
                  </small>
                  <small v-else class="pm-err-text">{{ chk.message }}</small>
                  <div v-if="!chk.ok && (chk.hintCommands?.install || chk.hintCommands?.upgrade)" class="pm-cmd-row">
                    <code class="pm-mono pm-cmd-code">
                      {{ chk.hintCommands?.install || chk.hintCommands?.upgrade }}
                    </code>
                    <button
                      type="button"
                      class="pm-mini-btn"
                      @click="copyInstallCmd((chk.hintCommands?.install || chk.hintCommands?.upgrade)!)"
                    >
                      {{
                        copiedCmd === (chk.hintCommands?.install || chk.hintCommands?.upgrade)
                          ? '已复制命令'
                          : '一键复制安装命令'
                      }}
                    </button>
                  </div>
                </div>
              </template>
              <small v-else>点击右上角【运行依赖体检】只读探测本机安装状态与版本号。</small>
            </li>
          </ul>
        </section>

        <section class="pm-section" aria-label="能力级主体权限">
          <div class="pm-sec-head">
            <h3>能力与主体权限矩阵</h3>
            <small v-if="!detail.enabled">启用工具后即可在此按能力精细调整各调用方权限。</small>
          </div>

          <div v-for="cap in detail.capabilities" :key="cap.name" class="pm-grant-card">
            <div class="pm-row-head">
              <strong>{{ cap.description || cap.name }}</strong>
              <code class="pm-mono">{{ cap.name }}</code>
              <span class="pm-badge" :class="'tone-' + riskInfo(cap.risk).tone">
                {{ riskInfo(cap.risk).label }}
              </span>
            </div>

            <template v-if="detail.enabled && grantDrafts[detail.id + ':' + cap.name]">
              <div class="pm-grant-controls">
                <label>
                  <span>用户直接使用</span>
                  <select
                    v-model="grantDrafts[detail.id + ':' + cap.name].user"
                    :disabled="busy || !actorAllowedInPolicy(cap, 'user')"
                  >
                    <option value="allow">允许</option>
                    <option value="deny">禁止</option>
                  </select>
                </label>

                <label>
                  <span>Agent 自主调用</span>
                  <select
                    v-model="grantDrafts[detail.id + ':' + cap.name].agent"
                    :disabled="busy || !actorAllowedInPolicy(cap, 'agent')"
                  >
                    <option v-if="cap.risk !== 'bulk-write'" value="allow">允许</option>
                    <option value="ask">每次需人工确认</option>
                    <option value="deny">禁止（对模型隐藏且不可调）</option>
                  </select>
                </label>

                <label>
                  <span>自动化规则</span>
                  <select
                    v-model="grantDrafts[detail.id + ':' + cap.name].automation"
                    :disabled="busy || !actorAllowedInPolicy(cap, 'automation')"
                  >
                    <option value="allow">允许</option>
                    <option value="ask">每次需人工确认</option>
                    <option value="deny">禁止</option>
                  </select>
                </label>

                <button
                  type="button"
                  class="pm-secondary-btn pm-save-grant-btn"
                  :disabled="busy"
                  @click="saveCapabilityGrants(cap)"
                >
                  保存权限
                </button>
              </div>

              <div
                v-if="
                  cap.risk === 'controlled-write' &&
                  (grantDrafts[detail.id + ':' + cap.name].agent !== 'deny' ||
                    grantDrafts[detail.id + ':' + cap.name].automation !== 'deny')
                "
                class="pm-dir-row"
              >
                <input
                  v-model="grantDrafts[detail.id + ':' + cap.name].directory"
                  type="text"
                  readonly
                  placeholder="必须选择已存在的受控写入目录…"
                />
                <button
                  type="button"
                  class="pm-secondary-btn"
                  :disabled="busy"
                  @click="pickDirectoryForDraft(grantDrafts[detail.id + ':' + cap.name])"
                >
                  选择授权目录…
                </button>
              </div>
            </template>
            <small v-else>
              适用主体：{{ (cap.audience ?? ['user', 'agent', 'automation', 'system']).map(principalLabel).join('、') }}
            </small>
          </div>
        </section>

        <section v-if="detail.enabled && selectedRuntime" class="pm-section" aria-label="运行体与资源控制">
          <div class="pm-sec-head">
            <h3>运行体状态与资源控制</h3>
            <div class="pm-reg-btns">
              <button
                v-if="selectedRuntime.paused || selectedRuntime.status === 'stopped'"
                type="button"
                class="pm-primary-btn"
                :disabled="busy || selectedRuntime.fenced"
                @click="resumeStoppedRuntime"
              >
                恢复运行体
              </button>
              <button
                v-else-if="selectedRuntime.loaded || selectedRuntime.calls.length"
                type="button"
                class="pm-secondary-btn"
                :disabled="busy || selectedRuntime.fenced"
                @click="stopOrReleaseRuntime()"
              >
                {{
                  selectedRuntime.ownership === 'attached'
                    ? '断开外部服务连接'
                    : selectedRuntime.calls.length
                      ? '停止运行体…'
                      : '立即释放空闲运行体'
                }}
              </button>
              <button
                v-if="selectedRuntime.fenced"
                type="button"
                class="pm-danger-btn"
                :disabled="busy"
                @click="fenceConfirmOpen = true"
              >
                核实并解除隔离围栏…
              </button>
            </div>
          </div>

          <div class="pm-runtime-meta">
            <span>
              归属类型：
              <strong>
                {{
                  selectedRuntime.ownership === 'attached'
                    ? '外部自启服务（仅断开连接，不杀进程）'
                    : selectedRuntime.owned
                      ? 'Human 托管子进程（PID ' + selectedRuntime.owned.pid + '）'
                      : '宿主按需实例'
                }}
              </strong>
            </span>
            <span v-if="!selectedRuntime.resident">
              空闲回收时限：<code class="pm-mono">{{ Math.round((selectedRuntime.idleTtlMs ?? 300000) / 1000) }}s</code>
            </span>
            <span v-else>常驻类型：事件源 / 保活服务</span>
          </div>

          <div v-if="stopConflictCalls?.length" class="pm-callout tone-warning" role="region" aria-label="共享运行体停止确认">
            <strong>当前有 {{ stopConflictCalls.length }} 条活动或排队调用正在使用该工具</strong>
            <ul class="pm-call-list">
              <li v-for="call in stopConflictCalls" :key="call.invocationId">
                <span>{{ principalLabel(call.principal) }} · {{ call.capability }}</span>
                <span class="pm-mono">
                  {{ invocationStateLabel(call.state) }} · {{ formatDurationMs(call.elapsedMs) }}
                </span>
              </li>
            </ul>
            <div class="pm-reg-btns">
              <button
                type="button"
                class="pm-secondary-btn"
                :disabled="busy"
                @click="stopOrReleaseRuntime('drain')"
              >
                排空后停止（等待在途完成，拒绝新请求）
              </button>
              <button
                v-if="allConflictCallsCancellable"
                type="button"
                class="pm-danger-btn"
                :disabled="busy"
                @click="stopOrReleaseRuntime('cancel', true)"
              >
                强制取消全部在途调用并停止
              </button>
              <button type="button" class="pm-mini-btn" @click="stopConflictCalls = null">
                暂不停止
              </button>
            </div>
          </div>

          <div v-if="fenceConfirmOpen && selectedRuntime.fenced" class="pm-callout tone-danger" role="region" aria-label="解除运行体隔离确认">
            <strong>请先核实外部进程与写入副作用已彻底结束</strong>
            <p v-if="selectedRuntime.owned">
              记录的旧进程：PID <code class="pm-mono">{{ selectedRuntime.owned.pid }}</code> · PGID
              <code class="pm-mono">{{ selectedRuntime.owned.pgid }}</code> · 启动时间
              <code class="pm-mono">{{ selectedRuntime.owned.startTime }}</code>
              （若原进程仍存活，系统将拒绝解除隔离）。
            </p>
            <p v-if="selectedRuntime.pending.length">
              关联 {{ selectedRuntime.pending.length }} 条未确认退出的历史调用，解除隔离不会自动重放这些调用。
            </p>
            <div class="pm-reg-btns">
              <button type="button" class="pm-danger-btn" :disabled="busy" @click="acknowledgeRuntimeFence">
                我已核实外部进程与副作用结束，解除隔离
              </button>
              <button type="button" class="pm-secondary-btn" :disabled="busy" @click="fenceConfirmOpen = false">
                取消
              </button>
            </div>
          </div>

          <div v-if="selectedRuntime.calls.length" class="pm-active-calls">
            <strong>当前活动调用（{{ selectedRuntime.calls.length }}）</strong>
            <ul class="pm-call-list">
              <li v-for="call in selectedRuntime.calls" :key="call.invocationId">
                <span>
                  <strong>{{ principalLabel(call.principal) }}</strong> · {{ call.capability }}
                </span>
                <span class="pm-mono">
                  {{ invocationStateLabel(call.state) }} · {{ formatDurationMs(call.elapsedMs) }}
                  <template v-if="call.completed != null && call.total != null">
                    · {{ call.completed }}/{{ call.total }}
                  </template>
                </span>
              </li>
            </ul>
          </div>
        </section>
      </section>

      <section v-else class="pm-detail-pane pm-empty">
        <p v-if="detailError">{{ detailError }}</p>
        <p v-else>请从左侧列表选择一个插件查看体检、权限与运行体状态。</p>
      </section>
    </div>
  </div>
</template>

<style scoped>
.pm-shell {
  display: flex;
  flex-direction: column;
  gap: var(--human-space-section);
  min-height: 0;
  flex: 1;
}
.pm-register-bar,
.pm-list-pane,
.pm-detail-pane {
  background: var(--human-surface);
  border: 1px solid var(--human-border);
  border-radius: var(--human-radius-card);
  padding: var(--human-space-panel);
}
.pm-columns {
  display: grid;
  grid-template-columns: minmax(270px, 340px) minmax(0, 1fr);
  gap: var(--human-space-section);
  min-height: 0;
  flex: 1;
}
@media (max-width: 840px) {
  .pm-columns {
    grid-template-columns: 1fr;
  }
}
.pm-list-pane,
.pm-detail-pane {
  display: flex;
  flex-direction: column;
  gap: var(--human-spacing-3);
  min-width: 0;
  overflow-y: auto;
}
.pm-detail-pane {
  padding: var(--human-space-card);
  gap: var(--human-space-stack);
}
.pm-reg-top,
.pm-detail-head,
.pm-sec-head,
.pm-row-head,
.pm-title-row,
.pm-state-badges,
.pm-reg-actions,
.pm-reg-btns,
.pm-head-actions,
.pm-runtime-meta,
.pm-cmd-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--human-spacing-2);
}
.pm-reg-top,
.pm-detail-head,
.pm-sec-head {
  justify-content: space-between;
}
.pm-reg-form {
  margin-top: var(--human-spacing-3);
  padding-top: var(--human-spacing-3);
  border-top: 1px solid var(--human-border);
  display: flex;
  flex-direction: column;
  gap: var(--human-spacing-3);
}
.pm-reg-fields,
.pm-grant-controls {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: var(--human-spacing-2);
  align-items: end;
}
.pm-reg-fields label,
.pm-grant-controls label {
  display: flex;
  flex-direction: column;
  gap: var(--human-spacing-1);
  font-size: var(--human-text-xs);
  color: var(--human-text-muted);
}
input,
select {
  box-sizing: border-box;
  width: 100%;
  font: inherit;
  font-size: var(--human-text-sm);
  color: var(--human-text);
  background: var(--human-input);
  border: 1px solid var(--human-border);
  border-radius: var(--human-radius-control);
  padding: var(--human-space-control-y) var(--human-space-control-x);
}
.pm-filter-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: var(--human-spacing-1);
}
.pm-pill {
  cursor: pointer;
  font: inherit;
  font-size: var(--human-text-xs);
  color: var(--human-text-muted);
  background: var(--human-surface-raised);
  border: 1px solid var(--human-border);
  border-radius: var(--human-radius-pill);
  padding: var(--human-space-compact-y) var(--human-space-compact-x);
}
.pm-pill.active {
  color: var(--human-accent);
  background: var(--human-accent-soft);
  border-color: var(--human-accent);
}
.pm-plugin-list,
.pm-dep-list,
.pm-call-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--human-spacing-2);
}
.pm-plugin-row {
  width: 100%;
  text-align: left;
  cursor: pointer;
  font: inherit;
  color: inherit;
  background: var(--human-surface-raised);
  border: 1px solid var(--human-border);
  border-radius: var(--human-radius-control);
  padding: var(--human-space-control-y) var(--human-space-control-x);
  display: flex;
  flex-direction: column;
  gap: var(--human-spacing-2);
}
.pm-plugin-row.selected {
  border-color: var(--human-accent);
  background: var(--human-accent-soft);
}
.pm-badge {
  font-size: var(--human-text-xs);
  border-radius: var(--human-radius-pill);
  padding: var(--human-spacing-half) var(--human-space-compact-x);
  background: var(--human-surface-raised);
  color: var(--human-text-muted);
}
.pm-badge.tone-info {
  color: var(--human-info);
  background: var(--human-info-soft);
}
.pm-badge.tone-success {
  color: var(--human-success);
  background: var(--human-success-soft);
}
.pm-badge.tone-warning {
  color: var(--human-warning);
  background: var(--human-warning-soft);
}
.pm-badge.tone-danger {
  color: var(--human-danger);
  background: var(--human-danger-soft);
}
.pm-status-banner,
.pm-callout,
.pm-grant-card,
.pm-dep-card {
  border-radius: var(--human-radius-control);
  padding: var(--human-space-panel);
  border: 1px solid var(--human-border);
  background: var(--human-surface-raised);
  display: flex;
  flex-direction: column;
  gap: var(--human-spacing-2);
}
.pm-status-banner.tone-success {
  background: var(--human-success-soft);
  border-color: var(--human-success);
}
.pm-status-banner.tone-info,
.pm-callout.tone-info {
  background: var(--human-info-soft);
  border-color: var(--human-info);
}
.pm-status-banner.tone-warning,
.pm-callout.tone-warning {
  background: var(--human-warning-soft);
  border-color: var(--human-warning);
}
.pm-status-banner.tone-danger,
.pm-callout.tone-danger {
  background: var(--human-danger-soft);
  border-color: var(--human-danger);
}
.pm-section {
  border-top: 1px solid var(--human-border);
  padding-top: var(--human-space-stack);
  display: flex;
  flex-direction: column;
  gap: var(--human-spacing-3);
}
.pm-dir-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: var(--human-spacing-2);
}
.pm-call-list li {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: var(--human-spacing-2);
  padding: var(--human-space-compact-y) var(--human-space-compact-x);
  border-radius: var(--human-radius-control);
  background: var(--human-surface);
  border: 1px solid var(--human-border);
}
.pm-cmd-code {
  background: var(--human-input);
  border: 1px solid var(--human-border);
  border-radius: var(--human-radius-control);
  padding: var(--human-space-compact-y) var(--human-space-compact-x);
}
.pm-primary-btn,
.pm-secondary-btn,
.pm-danger-btn,
.pm-mini-btn {
  cursor: pointer;
  font: inherit;
  border-radius: var(--human-radius-control);
  padding: var(--human-space-control-y) var(--human-space-control-x);
  border: 1px solid var(--human-border);
  background: var(--human-surface-raised);
  color: var(--human-text);
}
.pm-primary-btn {
  background: var(--human-accent-strong);
  border-color: var(--human-accent-strong);
  color: var(--human-on-accent);
  font-weight: 600;
}
.pm-danger-btn {
  background: var(--human-danger-soft);
  border-color: var(--human-danger);
  color: var(--human-danger);
}
.pm-mini-btn {
  font-size: var(--human-text-xs);
  padding: var(--human-space-compact-y) var(--human-space-compact-x);
}
button:disabled,
select:disabled {
  opacity: 0.45;
  cursor: default;
}
h2,
h3,
p {
  margin: 0;
}
h2 {
  font-size: var(--human-text-xl);
}
h3 {
  font-size: var(--human-text-md);
}
small {
  display: block;
  color: var(--human-text-muted);
  font-size: var(--human-text-xs);
}
.pm-desc,
.pm-muted {
  color: var(--human-text-muted);
  font-size: var(--human-text-sm);
}
.pm-feedback-ok {
  color: var(--human-success);
  font-size: var(--human-text-sm);
}
.pm-feedback-err,
.pm-err-text {
  color: var(--human-danger);
  font-size: var(--human-text-sm);
}
.pm-empty {
  color: var(--human-text-muted);
}
.pm-mono {
  font-family: var(--human-font-mono);
  font-size: var(--human-text-xs);
  font-variant-numeric: tabular-nums;
}
</style>
