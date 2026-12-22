<script setup lang="ts">
import { computed, inject, onUnmounted, ref, watch } from 'vue'
import type { IpcProxy } from '@renderer/plugin/ipc'
import { planError } from '@shared/planError'
import {
  buildInitialToolValues,
  categoryLabel,
  extractPersistablePreferences,
  formatDurationMs,
  invocationStateLabel,
  partitionToolFields,
  riskInfo,
  validateDirectToolForm,
  type DirectTool,
  type InvocationRecord,
  type ToolPreset,
} from '@shared/toolCenter'

const props = defineProps<{
  tools: DirectTool[]
  loading: boolean
}>()

const emit = defineEmits<{
  (e: 'open-manage'): void
  (e: 'activity-changed'): void
}>()

const ipc = inject<IpcProxy>('ipc')!

const FAVORITES_KEY = 'human:tools:favorites'
const PREF_PREFIX = 'human:tools:prefs:'
const PRESET_PREFIX = 'human:tools:presets:'

function readFavorites(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(FAVORITES_KEY) || '[]')
    return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

const favorites = ref<string[]>(readFavorites())
function toggleFavorite(toolId: string) {
  const set = new Set(favorites.value)
  if (set.has(toolId)) set.delete(toolId)
  else set.add(toolId)
  favorites.value = [...set]
  try {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(favorites.value))
  } catch {
    /* Optional local convenience state */
  }
}

const searchQuery = ref('')
const activeCategory = ref('all')

const categories = computed(() => {
  const names = new Set<string>()
  for (const tool of props.tools) names.add(categoryLabel(tool.category))
  return [...names]
})

const filteredTools = computed(() => {
  const q = searchQuery.value.trim().toLowerCase()
  const favSet = new Set(favorites.value)
  return [...props.tools]
    .filter(tool => {
      if (activeCategory.value === 'favorites' && !favSet.has(tool.toolId)) return false
      if (
        activeCategory.value !== 'all' &&
        activeCategory.value !== 'favorites' &&
        categoryLabel(tool.category) !== activeCategory.value
      ) {
        return false
      }
      if (!q) return true
      const haystack = [tool.name, tool.description, tool.toolGroupName, categoryLabel(tool.category)]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      return haystack.includes(q)
    })
    .sort((a, b) => Number(favSet.has(b.toolId)) - Number(favSet.has(a.toolId)))
})

const selectedId = ref('')
const selectedTool = computed(
  () =>
    props.tools.find(t => `${t.toolId}@${t.version}` === selectedId.value) ??
    filteredTools.value[0] ??
    props.tools[0],
)

watch(
  () => props.tools,
  list => {
    if (!list.length) {
      selectedId.value = ''
      return
    }
    if (!list.some(t => `${t.toolId}@${t.version}` === selectedId.value)) {
      selectedId.value = `${list[0].toolId}@${list[0].version}`
    }
  },
  { immediate: true },
)

const formValues = ref<Record<string, string | boolean>>(Object.create(null))
const presets = ref<ToolPreset[]>([])
const newPresetName = ref('')
const copyFeedback = ref('')

function readSavedPrefs(toolId: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(PREF_PREFIX + toolId) || 'null')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function readPresets(toolId: string): ToolPreset[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(PRESET_PREFIX + toolId) || '[]')
    return Array.isArray(parsed)
      ? parsed.filter(item => item && typeof item.name === 'string' && typeof item.values === 'object')
      : []
  } catch {
    return []
  }
}

function persistCurrentPrefs(tool: DirectTool) {
  const clean = extractPersistablePreferences(tool, formValues.value)
  try {
    if (Object.keys(clean).length) {
      localStorage.setItem(PREF_PREFIX + tool.toolId, JSON.stringify(clean))
    } else {
      localStorage.removeItem(PREF_PREFIX + tool.toolId)
    }
  } catch {
    /* Optional preference persistence */
  }
}

const activeInvocation = ref<InvocationRecord | null>(null)
const directOutput = ref<Record<string, unknown> | null>(null)
const runError = ref('')
const backgroundJobId = ref('')
const submitting = ref(false)
let pollHandle: ReturnType<typeof setTimeout> | undefined
let disposed = false

function clearPoll() {
  if (pollHandle) {
    clearTimeout(pollHandle)
    pollHandle = undefined
  }
}

watch(
  () => selectedTool.value && JSON.stringify([selectedTool.value.toolId, selectedTool.value.version,
    selectedTool.value.inputs, selectedTool.value.inputMeta]),
  () => {
    const tool = selectedTool.value
    clearPoll()
    activeInvocation.value = null
    directOutput.value = null
    runError.value = ''
    backgroundJobId.value = ''
    copyFeedback.value = ''
    if (!tool) {
      formValues.value = Object.create(null)
      presets.value = []
      return
    }
    selectedId.value = `${tool.toolId}@${tool.version}`
    formValues.value = buildInitialToolValues(tool, readSavedPrefs(tool.toolId))
    presets.value = readPresets(tool.toolId)
  },
  { immediate: true },
)

onUnmounted(() => {
  disposed = true
  clearPoll()
})

const partitioned = computed(() =>
  selectedTool.value
    ? partitionToolFields(selectedTool.value)
    : { allFields: [], perRunFields: [], persistFields: [] },
)

const risk = computed(() => riskInfo(selectedTool.value?.risk))
const validation = computed(() =>
  selectedTool.value ? validateDirectToolForm(selectedTool.value, formValues.value) : { ok: false as const, message: '' },
)

const isRunningInvocation = computed(() =>
  Boolean(
    activeInvocation.value &&
      ['waiting', 'running', 'cancelling', 'timing_out'].includes(activeInvocation.value.state),
  ),
)

async function pasteToField(key: string) {
  try {
    const text = await navigator.clipboard.readText()
    if (text) formValues.value[key] = text.trim()
  } catch {
    runError.value = '无法读取剪贴板，请直接手动粘贴'
  }
}

async function browsePathField(key: string, kind: 'file' | 'directory') {
  const current = typeof formValues.value[key] === 'string' ? (formValues.value[key] as string) : ''
  const reply = await ipc.toolCenter.pickPath({ kind, defaultPath: current || undefined })
  if (!reply.success) {
    runError.value = reply.msg || '选择路径失败'
    return
  }
  if (!reply.data?.canceled && typeof reply.data?.path === 'string') {
    formValues.value[key] = reply.data.path
    if (selectedTool.value) persistCurrentPrefs(selectedTool.value)
  }
}

function savePreset() {
  const tool = selectedTool.value
  const name = newPresetName.value.trim()
  if (!tool || !name) return
  const values = extractPersistablePreferences(tool, formValues.value)
  const next = [
    { name, values },
    ...presets.value.filter(item => item.name !== name),
  ].slice(0, 5)
  presets.value = next
  newPresetName.value = ''
  try {
    localStorage.setItem(PRESET_PREFIX + tool.toolId, JSON.stringify(next))
  } catch {
    /* Optional preset persistence */
  }
}

function applyPreset(preset: ToolPreset) {
  const tool = selectedTool.value
  if (!tool) return
  const merged = buildInitialToolValues(tool, preset.values)
  for (const field of partitioned.value.persistFields) {
    formValues.value[field.key] = merged[field.key]
  }
  persistCurrentPrefs(tool)
}

function deletePreset(name: string) {
  const tool = selectedTool.value
  if (!tool) return
  presets.value = presets.value.filter(item => item.name !== name)
  try {
    localStorage.setItem(PRESET_PREFIX + tool.toolId, JSON.stringify(presets.value))
  } catch {
    /* Optional preset persistence */
  }
}

function resetPreferences() {
  const tool = selectedTool.value
  if (!tool) return
  try {
    localStorage.removeItem(PREF_PREFIX + tool.toolId)
  } catch {
    /* ignore */
  }
  const defaults = buildInitialToolValues(tool, null)
  for (const field of partitioned.value.persistFields) {
    formValues.value[field.key] = defaults[field.key]
  }
}

async function pollInvocation(invocationId: string) {
  if (disposed) return
  const statusRes = await ipc.toolCenter.request('invocation', invocationId)
  if (disposed || activeInvocation.value?.invocationId !== invocationId) return
  if (!statusRes.success) {
    runError.value = statusRes.msg || '无法查询工具调用状态'
    return
  }
  const inv = statusRes.data as InvocationRecord
  activeInvocation.value = inv
  if (['waiting', 'running', 'cancelling', 'timing_out'].includes(inv.state)) {
    pollHandle = setTimeout(() => {
      void pollInvocation(invocationId)
    }, 350)
    return
  }
  emit('activity-changed')
  if (inv.state === 'succeeded') {
    const resultRes = await ipc.toolCenter.request('result', invocationId)
    if (disposed || activeInvocation.value?.invocationId !== invocationId) return
    if (resultRes.success && resultRes.data && typeof resultRes.data === 'object') {
      directOutput.value = resultRes.data as Record<string, unknown>
    } else {
      runError.value = resultRes.msg || '结果已过期或无法读取'
    }
    return
  }
  runError.value = inv.report?.detail || planError(inv.errorCode ?? (inv.state === 'cancelled' ? 'CANCELLED' : 'EXECUTION_ERROR'))
}

async function runDirectly() {
  const tool = selectedTool.value
  if (!tool || submitting.value || isRunningInvocation.value) return
  const checked = validateDirectToolForm(tool, formValues.value)
  if (!checked.ok) {
    runError.value = checked.message
    return
  }
  persistCurrentPrefs(tool)
  clearPoll()
  activeInvocation.value = null
  submitting.value = true
  runError.value = ''
  directOutput.value = null
  backgroundJobId.value = ''
  copyFeedback.value = ''
  try {
    const reply = await ipc.toolCenter.request('submit', {
      toolId: tool.toolId,
      version: tool.version,
      inputs: checked.inputs,
    })
    if (disposed || selectedId.value !== `${tool.toolId}@${tool.version}`) return
    if (!reply.success || !reply.data?.invocationId) {
      runError.value = reply.code ? planError(reply.code) : reply.msg || '工具调用未能启动'
      return
    }
    const invocationId = String(reply.data.invocationId)
    activeInvocation.value = {
      invocationId,
      principal: 'user',
      toolId: tool.toolGroupId || tool.toolId,
      capability: tool.capability || tool.toolId,
      sessionId: invocationId,
      runId: null,
      ruleId: null,
      toolCallId: null,
      jobId: null,
      stepId: null,
      state: 'waiting',
      startedAt: Date.now(),
      finishedAt: null,
      completed: null,
      total: null,
      errorCode: null,
      elapsedMs: 0,
      cancellable: true,
    }
    emit('activity-changed')
    await pollInvocation(invocationId)
  } finally {
    submitting.value = false
  }
}

async function cancelCurrentRun() {
  const inv = activeInvocation.value
  if (!inv || (inv.state !== 'waiting' && !inv.cancellable)) return
  const reply = await ipc.toolCenter.request('cancel', inv.invocationId)
  if (!reply.success) {
    runError.value = reply.msg || '当前阶段不支持单独停止'
    return
  }
  if (activeInvocation.value?.invocationId !== inv.invocationId) return
  activeInvocation.value = reply.data as InvocationRecord
  emit('activity-changed')
}

async function runInBackground() {
  const tool = selectedTool.value
  if (!tool || !tool.planSupported || submitting.value) return
  const checked = validateDirectToolForm(tool, formValues.value)
  if (!checked.ok) {
    runError.value = checked.message
    return
  }
  persistCurrentPrefs(tool)
  activeInvocation.value = null
  submitting.value = true
  runError.value = ''
  backgroundJobId.value = ''
  try {
    const stepInputs = Object.fromEntries(
      Object.entries(checked.inputs).map(([k, v]) => [k, { literal: v }]),
    )
    const reply = await ipc.agent.requestPlanJob('submit', {
      schemaVersion: 1,
      idempotencyKey: crypto.randomUUID(),
      steps: [
        {
          id: tool.toolId === 'qwen3-mlx.tts.synthesize' ? 'speech' : 'run',
          toolId: tool.toolId,
          version: tool.version,
          inputs: stepInputs,
        },
      ],
    })
    if (!reply.success || !reply.data?.jobId) {
      runError.value = reply.code ? planError(reply.code) : reply.msg || '提交后台任务失败'
      return
    }
    backgroundJobId.value = String(reply.data.jobId)
    emit('activity-changed')
  } finally {
    submitting.value = false
  }
}

const audioPlaybackUrl = computed(() =>
  typeof directOutput.value?.playbackUrl === 'string' ? directOutput.value.playbackUrl : '',
)

const outputEntries = computed(() => {
  if (!directOutput.value) return []
  return Object.entries(directOutput.value).filter(([key]) => key !== 'playbackUrl' && key !== 'artifactKind')
})

function isLocalPathValue(val: unknown): val is string {
  return typeof val === 'string' && (val.startsWith('/') || /^[A-Za-z]:\\/.test(val)) && !val.startsWith('/tts-cache/')
}

function isHttpUrl(val: unknown): val is string {
  return typeof val === 'string' && /^https?:\/\/\S+$/i.test(val)
}

async function copyText(text: string, hint = '已复制') {
  try {
    await navigator.clipboard.writeText(text)
    copyFeedback.value = hint
    setTimeout(() => {
      if (copyFeedback.value === hint) copyFeedback.value = ''
    }, 2000)
  } catch {
    copyFeedback.value = '复制失败'
  }
}

function copyAllOutputs() {
  if (!outputEntries.value.length) return
  const formatted = outputEntries.value.map(([k, v]) => `${k}: ${String(v)}`).join('\n')
  void copyText(formatted, '已复制全部结果')
}
</script>

<template>
  <div class="tb-layout">
    <aside class="tb-sidebar" aria-label="可用工具导航">
      <div class="tb-search-box">
        <input
          v-model="searchQuery"
          type="search"
          maxlength="100"
          placeholder="搜索工具名称或用途…"
          aria-label="搜索可用工具"
        />
      </div>

      <div class="tb-filter-pills" role="group" aria-label="按分类筛选">
        <button
          type="button"
          class="tb-pill"
          :class="{ active: activeCategory === 'all' }"
          @click="activeCategory = 'all'"
        >
          全部 ({{ tools.length }})
        </button>
        <button
          v-if="favorites.length"
          type="button"
          class="tb-pill"
          :class="{ active: activeCategory === 'favorites' }"
          @click="activeCategory = 'favorites'"
        >
          常用收藏 ({{ favorites.length }})
        </button>
        <button
          v-for="cat in categories"
          :key="cat"
          type="button"
          class="tb-pill"
          :class="{ active: activeCategory === cat }"
          @click="activeCategory = cat"
        >
          {{ cat }}
        </button>
      </div>

      <div v-if="!tools.length && !loading" class="tb-empty-list">
        <p>当前没有已启用且对用户开放的工具。</p>
        <small>新登记的插件默认处于禁用状态，请先在「插件管理」完成依赖体检并启用。</small>
        <button type="button" class="tb-primary-btn" @click="emit('open-manage')">
          前往插件管理启用工具
        </button>
      </div>

      <div v-else-if="!filteredTools.length" class="tb-empty-list">
        <p>没有匹配当前筛选条件的工具。</p>
        <button type="button" class="tb-ghost-btn" @click="searchQuery = ''; activeCategory = 'all'">
          清除筛选条件
        </button>
      </div>

      <ul v-else class="tb-tool-list" role="listbox" aria-label="工具列表">
        <li
          v-for="tool in filteredTools"
          :key="tool.toolId + '@' + tool.version"
          class="tb-tool-item"
          :class="{ selected: selectedTool?.toolId === tool.toolId && selectedTool?.version === tool.version }"
        >
          <button
            type="button"
            class="tb-tool-select"
            :aria-selected="selectedTool?.toolId === tool.toolId"
            @click="selectedId = tool.toolId + '@' + tool.version"
          >
            <div class="tb-tool-item-head">
              <strong>{{ tool.name }}</strong>
              <span class="tb-cat-chip">{{ categoryLabel(tool.category) }}</span>
            </div>
            <small v-if="tool.description">{{ tool.description }}</small>
          </button>
          <button
            type="button"
            class="tb-fav-btn"
            :class="{ faved: favorites.includes(tool.toolId) }"
            :aria-label="favorites.includes(tool.toolId) ? '取消收藏 ' + tool.name : '收藏 ' + tool.name"
            @click.stop="toggleFavorite(tool.toolId)"
          >
            {{ favorites.includes(tool.toolId) ? '已收藏' : '收藏' }}
          </button>
        </li>
      </ul>
    </aside>

    <section v-if="selectedTool" class="tb-workspace" aria-label="工具运行面板">
      <header class="tb-work-header">
        <div>
          <div class="tb-work-title-row">
            <h2>{{ selectedTool.name }}</h2>
            <span class="tb-cat-chip">{{ categoryLabel(selectedTool.category) }}</span>
            <span class="tb-risk-chip" :class="'tone-' + risk.tone">{{ risk.label }}</span>
          </div>
          <p v-if="selectedTool.description" class="tb-desc">{{ selectedTool.description }}</p>
        </div>
      </header>

      <p v-if="risk.outboundHint" class="tb-notice" :class="'tone-' + risk.tone">
        {{ risk.outboundHint }}
      </p>

      <form class="tb-form" @submit.prevent="runDirectly">
        <div v-if="!partitioned.allFields.length" class="tb-no-inputs">
          该工具无需填写输入参数，点击下方【立即运行】即可执行。
        </div>

        <div v-if="partitioned.perRunFields.length" class="tb-field-group">
          <div
            v-for="field in partitioned.perRunFields"
            :key="selectedTool.toolId + ':' + field.key"
            class="tb-field"
          >
            <div class="tb-field-label-row">
              <label :for="'tb-in-' + field.key">
                {{ field.meta?.label || field.key }}
                <span v-if="field.meta?.required !== false" class="tb-req">必填</span>
                <span v-if="field.sensitive" class="tb-sens">敏感项（不保存）</span>
              </label>
              <div class="tb-field-tools">
                <button
                  v-if="field.type === 'string' && !field.meta?.options && !field.meta?.pathKind"
                  type="button"
                  class="tb-mini-btn"
                  :disabled="isRunningInvocation || submitting"
                  @click="pasteToField(field.key)"
                >
                  粘贴剪贴板
                </button>
                <button
                  v-if="field.meta?.pathKind"
                  type="button"
                  class="tb-mini-btn"
                  :disabled="isRunningInvocation || submitting"
                  @click="browsePathField(field.key, field.meta.pathKind)"
                >
                  {{ field.meta.pathKind === 'file' ? '选择文件…' : '选择目录…' }}
                </button>
              </div>
            </div>
            <small v-if="field.meta?.description">{{ field.meta.description }}</small>

            <label v-if="field.type === 'boolean'" class="tb-checkbox-row">
              <input
                :id="'tb-in-' + field.key"
                type="checkbox"
                :checked="Boolean(formValues[field.key])"
                :disabled="isRunningInvocation || submitting"
                @change="formValues[field.key] = ($event.target as HTMLInputElement).checked"
              />
              <span>启用此项</span>
            </label>

            <select
              v-else-if="field.meta?.options?.length"
              :id="'tb-in-' + field.key"
              :value="String(formValues[field.key] ?? '')"
              :disabled="isRunningInvocation || submitting"
              @change="formValues[field.key] = ($event.target as HTMLSelectElement).value"
            >
              <option value="" disabled>请选择…</option>
              <option v-for="opt in field.meta.options" :key="opt" :value="opt">{{ opt }}</option>
            </select>

            <div v-else-if="selectedTool.toolId === 'qwen3-mlx.tts.synthesize' && field.key === 'text'" class="tb-textarea-wrap">
              <textarea
                :id="'tb-in-' + field.key"
                rows="4"
                maxlength="2000"
                :placeholder="field.meta?.placeholder || '请输入要转换的文字…'"
                :value="String(formValues[field.key] ?? '')"
                :disabled="isRunningInvocation || submitting"
                @input="formValues[field.key] = ($event.target as HTMLTextAreaElement).value"
              />
              <small class="tb-char-count">{{ String(formValues[field.key] ?? '').length }} / 2000</small>
            </div>

            <input
              v-else
              :id="'tb-in-' + field.key"
              :type="field.sensitive ? 'password' : field.type === 'number' ? 'number' : 'text'"
              :step="field.type === 'number' ? 'any' : undefined"
              :placeholder="field.meta?.placeholder"
              :value="String(formValues[field.key] ?? '')"
              :disabled="isRunningInvocation || submitting"
              @input="formValues[field.key] = ($event.target as HTMLInputElement).value"
            />
          </div>
        </div>

        <details
          v-if="partitioned.persistFields.length"
          :key="selectedTool.toolId"
          class="tb-persist-box"
          :open="partitioned.persistFields.some(field => field.meta?.required && field.meta.pathKind)"
        >
          <summary>
            常用偏好设置（自动记住 · {{ partitioned.persistFields.length }} 项）
          </summary>
          <div class="tb-persist-body">
            <div class="tb-preset-bar">
              <template v-if="presets.length">
                <span class="tb-preset-hint">已存预设：</span>
                <div v-for="preset in presets" :key="preset.name" class="tb-preset-chip">
                  <button type="button" class="tb-mini-btn" @click="applyPreset(preset)">
                    {{ preset.name }}
                  </button>
                  <button
                    type="button"
                    class="tb-mini-btn danger-text"
                    :aria-label="'删除预设 ' + preset.name"
                    @click="deletePreset(preset.name)"
                  >
                    移除
                  </button>
                </div>
              </template>
              <div class="tb-preset-save">
                <input
                  v-model="newPresetName"
                  type="text"
                  maxlength="24"
                  placeholder="新预设名称…"
                  aria-label="新预设名称"
                />
                <button
                  type="button"
                  class="tb-mini-btn"
                  :disabled="!newPresetName.trim()"
                  @click="savePreset"
                >
                  保存预设
                </button>
                <button type="button" class="tb-mini-btn" @click="resetPreferences">
                  恢复默认
                </button>
              </div>
            </div>

            <div
              v-for="field in partitioned.persistFields"
              :key="selectedTool.toolId + ':pref:' + field.key"
              class="tb-field"
            >
              <div class="tb-field-label-row">
                <label :for="'tb-pref-' + field.key">{{ field.meta?.label || field.key }}</label>
                <button
                  v-if="field.meta?.pathKind"
                  type="button"
                  class="tb-mini-btn"
                  :disabled="isRunningInvocation || submitting"
                  @click="browsePathField(field.key, field.meta.pathKind)"
                >
                  {{ field.meta.pathKind === 'file' ? '选择文件…' : '选择目录…' }}
                </button>
              </div>
              <small v-if="field.meta?.description">{{ field.meta.description }}</small>

              <label v-if="field.type === 'boolean'" class="tb-checkbox-row">
                <input
                  :id="'tb-pref-' + field.key"
                  type="checkbox"
                  :checked="Boolean(formValues[field.key])"
                  :disabled="isRunningInvocation || submitting"
                  @change="
                    formValues[field.key] = ($event.target as HTMLInputElement).checked;
                    persistCurrentPrefs(selectedTool)
                  "
                />
                <span>启用此偏好</span>
              </label>

              <select
                v-else-if="field.meta?.options?.length"
                :id="'tb-pref-' + field.key"
                :value="String(formValues[field.key] ?? '')"
                :disabled="isRunningInvocation || submitting"
                @change="
                  formValues[field.key] = ($event.target as HTMLSelectElement).value;
                  persistCurrentPrefs(selectedTool)
                "
              >
                <option value="">默认</option>
                <option v-for="opt in field.meta.options" :key="opt" :value="opt">{{ opt }}</option>
              </select>

              <input
                v-else
                :id="'tb-pref-' + field.key"
                :type="field.type === 'number' ? 'number' : 'text'"
                :step="field.type === 'number' ? 'any' : undefined"
                :placeholder="field.meta?.placeholder"
                :value="String(formValues[field.key] ?? '')"
                :disabled="isRunningInvocation || submitting"
                @input="
                  formValues[field.key] = ($event.target as HTMLInputElement).value;
                  persistCurrentPrefs(selectedTool)
                "
              />
            </div>
          </div>
        </details>

        <div class="tb-action-bar">
          <button
            type="submit"
            class="tb-primary-btn"
            :disabled="submitting || isRunningInvocation || !validation.ok"
          >
            {{ isRunningInvocation ? '正在运行…' : submitting ? '启动中…' : '立即运行' }}
          </button>

          <button
            v-if="isRunningInvocation && (activeInvocation?.state === 'waiting' || activeInvocation?.cancellable)"
            type="button"
            class="tb-danger-btn"
            @click="cancelCurrentRun"
          >
            {{ activeInvocation?.state === 'waiting' ? '撤回排队调用' : '停止本次运行' }}
          </button>

          <button
            v-if="selectedTool.planSupported && !isRunningInvocation"
            type="button"
            class="tb-secondary-btn"
            :disabled="submitting || !validation.ok"
            @click="runInBackground"
          >
            转入后台运行
          </button>

          <button v-if="isRunningInvocation" type="button" class="tb-secondary-btn" @click="ipc.jobQueue.openQueue()">
            在后台任务中查看
          </button>
          <small v-if="!validation.ok && partitioned.allFields.length" class="tb-hint-muted">
            {{ validation.message }}
          </small>
        </div>
      </form>

      <div v-if="backgroundJobId" class="tb-bg-banner" role="status">
        <div>
          <strong>已转入后台任务队列</strong>
          <small>任务编号：<code class="tb-mono">{{ backgroundJobId }}</code></small>
        </div>
        <button type="button" class="tb-secondary-btn" @click="ipc.jobQueue.openQueue()">
          在后台任务中查看进度
        </button>
      </div>

      <div v-if="activeInvocation" class="tb-live-status" role="status">
        <div class="tb-live-head">
          <strong>{{ invocationStateLabel(activeInvocation.state) }}</strong>
          <span class="tb-mono">耗时 {{ formatDurationMs(activeInvocation.elapsedMs) }}</span>
          <span v-if="activeInvocation.completed != null && activeInvocation.total != null" class="tb-mono">
            进度 {{ activeInvocation.completed }} / {{ activeInvocation.total }}
          </span>
        </div>
        <small v-if="isRunningInvocation && !activeInvocation.cancellable">
          该工具已开始执行，底层引擎不支持中途强制打断，请等待本次运行完成。
        </small>
        <small v-else-if="isRunningInvocation">
          你也可以直接前往「后台任务」窗口统一查看或干预当前活动调用。
        </small>
      </div>

      <div v-if="runError" class="tb-error-card" role="alert">
        <strong>执行未完成</strong>
        <p>{{ runError }}</p>
        <small v-if="activeInvocation?.completed != null && activeInvocation?.total != null">
          停止前已完成 {{ activeInvocation.completed }} / {{ activeInvocation.total }} 项；已完成的操作不会自动回滚。
        </small>
      </div>

      <details v-if="activeInvocation?.report" class="tb-report">
        <summary>查看下载执行报告</summary>
        <p>调用编号 {{ activeInvocation.invocationId }}</p>
        <p v-if="activeInvocation.errorCode">{{ activeInvocation.errorCode }} · {{ activeInvocation.report.detail }}</p>
        <template v-if="activeInvocation.report.path">
          <p>本机保留最近 100 份报告</p>
          <button type="button" class="tb-mini-btn" @click="ipc.file.openFolder(activeInvocation.report.path)">
            打开报告位置
          </button>
          <p class="tb-mono">{{ activeInvocation.report.path }}</p>
          <button type="button" class="tb-mini-btn" @click="copyText(activeInvocation.report.path, '已复制报告路径')">
            复制报告路径
          </button>
          <span v-if="copyFeedback === '已复制报告路径' || copyFeedback === '复制失败'">{{ copyFeedback }}</span>
        </template>
        <p v-else>报告未保存到本机</p>
      </details>

      <section v-if="directOutput" class="tb-result-card" aria-label="本次执行结果">
        <header class="tb-result-head">
          <strong>执行结果</strong>
          <div class="tb-result-actions">
            <span v-if="copyFeedback" class="tb-copy-ok">{{ copyFeedback }}</span>
            <button v-if="outputEntries.length" type="button" class="tb-mini-btn" @click="copyAllOutputs">
              复制全部结果
            </button>
          </div>
        </header>

        <div v-if="audioPlaybackUrl" class="tb-audio-box">
          <audio
            controls
            :src="audioPlaybackUrl"
            @error="runError = '音频文件已过期或无法读取，请重新运行合成'"
          />
        </div>

        <dl v-if="outputEntries.length" class="tb-kv-grid">
          <div v-for="[key, val] in outputEntries" :key="key" class="tb-kv-row">
            <dt>{{ key === 'filePath' ? '本地保存路径' : key === 'sizeBytes' ? '文件大小（字节）' : key }}</dt>
            <dd>
              <a
                v-if="isHttpUrl(val)"
                :href="val"
                target="_blank"
                rel="noopener noreferrer"
                class="tb-link"
              >
                {{ val }}
              </a>
              <span v-else class="tb-val-text" :class="{ 'tb-mono': typeof val === 'number' || isLocalPathValue(val) }">
                {{ typeof val === 'boolean' ? (val ? '是' : '否') : val }}
              </span>
              <div class="tb-kv-actions">
                <button type="button" class="tb-mini-btn" @click="copyText(String(val), '已复制 ' + key)">
                  复制
                </button>
                <button
                  v-if="isLocalPathValue(val)"
                  type="button"
                  class="tb-mini-btn"
                  @click="ipc.file.openFolder(val)"
                >
                  打开位置
                </button>
              </div>
            </dd>
          </div>
        </dl>
      </section>
    </section>

    <section v-else class="tb-workspace tb-empty-work">
      <h2>选择一个工具开始使用</h2>
      <p>无需经过大模型对话，直接填写参数即可在本地立即运行并获得结果。</p>
      <button v-if="!tools.length" type="button" class="tb-primary-btn" @click="emit('open-manage')">
        前往插件管理启用工具
      </button>
    </section>
  </div>
</template>

<style scoped>
.tb-layout {
  display: grid;
  grid-template-columns: minmax(260px, 330px) minmax(0, 1fr);
  gap: var(--human-space-section);
  min-height: 0;
  flex: 1;
}
@media (max-width: 820px) {
  .tb-layout {
    grid-template-columns: 1fr;
  }
}
.tb-sidebar,
.tb-workspace {
  background: var(--human-surface);
  border: 1px solid var(--human-border);
  border-radius: var(--human-radius-card);
  padding: var(--human-space-panel);
  display: flex;
  flex-direction: column;
  gap: var(--human-spacing-3);
  min-width: 0;
  overflow-y: auto;
}
.tb-workspace {
  padding: var(--human-space-card);
  gap: var(--human-space-stack);
}
.tb-empty-work {
  align-items: flex-start;
  justify-content: center;
}
.tb-search-box input,
.tb-field input[type="text"],
.tb-field input[type="number"],
.tb-field input[type="password"],
.tb-field select,
.tb-field textarea,
.tb-preset-save input {
  box-sizing: border-box;
  width: 100%;
  font: inherit;
  color: var(--human-text);
  background: var(--human-input);
  border: 1px solid var(--human-border);
  border-radius: var(--human-radius-control);
  padding: var(--human-space-control-y) var(--human-space-control-x);
}
.tb-preset-save input {
  width: auto;
  min-width: 130px;
  padding: var(--human-space-compact-y) var(--human-space-compact-x);
  font-size: var(--human-text-xs);
}
.tb-field textarea {
  resize: vertical;
}
.tb-textarea-wrap {
  display: flex;
  flex-direction: column;
  gap: var(--human-spacing-1);
}
.tb-char-count {
  align-self: flex-end;
  font-variant-numeric: tabular-nums;
}
.tb-filter-pills {
  display: flex;
  flex-wrap: wrap;
  gap: var(--human-spacing-1);
}
.tb-pill {
  cursor: pointer;
  font: inherit;
  font-size: var(--human-text-xs);
  color: var(--human-text-muted);
  background: var(--human-surface-raised);
  border: 1px solid var(--human-border);
  border-radius: var(--human-radius-pill);
  padding: var(--human-space-compact-y) var(--human-space-compact-x);
}
.tb-pill.active {
  color: var(--human-accent);
  background: var(--human-accent-soft);
  border-color: var(--human-accent);
}
.tb-tool-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--human-spacing-2);
}
.tb-tool-item {
  display: flex;
  align-items: stretch;
  gap: var(--human-spacing-1);
  border: 1px solid var(--human-border);
  border-radius: var(--human-radius-control);
  background: var(--human-surface-raised);
  padding: var(--human-spacing-1);
}
.tb-tool-item.selected {
  border-color: var(--human-accent);
  background: var(--human-accent-soft);
}
.tb-tool-select {
  flex: 1;
  min-width: 0;
  text-align: left;
  cursor: pointer;
  background: none;
  border: none;
  color: inherit;
  padding: var(--human-space-compact-y) var(--human-space-compact-x);
  display: flex;
  flex-direction: column;
  gap: var(--human-spacing-1);
}
.tb-tool-item-head,
.tb-work-title-row,
.tb-field-label-row,
.tb-action-bar,
.tb-result-head,
.tb-live-head,
.tb-bg-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--human-spacing-2);
}
.tb-field-label-row,
.tb-result-head,
.tb-bg-banner {
  justify-content: space-between;
}
.tb-fav-btn {
  cursor: pointer;
  align-self: flex-start;
  font: inherit;
  font-size: var(--human-text-xs);
  color: var(--human-text-subtle);
  background: none;
  border: 1px solid transparent;
  border-radius: var(--human-radius-control);
  padding: var(--human-space-compact-y) var(--human-space-compact-x);
}
.tb-fav-btn.faved {
  color: var(--human-accent);
  border-color: var(--human-accent);
}
.tb-cat-chip,
.tb-risk-chip,
.tb-req,
.tb-sens {
  font-size: var(--human-text-xs);
  border-radius: var(--human-radius-pill);
  padding: var(--human-spacing-half) var(--human-space-compact-x);
  background: var(--human-surface-raised);
  color: var(--human-text-muted);
}
.tb-req {
  color: var(--human-accent);
  background: var(--human-accent-soft);
}
.tb-sens {
  color: var(--human-warning);
  background: var(--human-warning-soft);
}
.tb-risk-chip.tone-info {
  color: var(--human-info);
  background: var(--human-info-soft);
}
.tb-risk-chip.tone-warning {
  color: var(--human-warning);
  background: var(--human-warning-soft);
}
.tb-risk-chip.tone-danger {
  color: var(--human-danger);
  background: var(--human-danger-soft);
}
.tb-notice {
  margin: 0;
  font-size: var(--human-text-xs);
  border-radius: var(--human-radius-control);
  padding: var(--human-space-control-y) var(--human-space-control-x);
  background: var(--human-surface-raised);
  color: var(--human-text-muted);
}
.tb-notice.tone-info {
  background: var(--human-info-soft);
  color: var(--human-info);
}
.tb-notice.tone-warning {
  background: var(--human-warning-soft);
  color: var(--human-warning);
}
.tb-notice.tone-danger {
  background: var(--human-danger-soft);
  color: var(--human-danger);
}
h2 {
  margin: 0;
  font-size: var(--human-text-xl);
}
p {
  margin: 0;
}
small {
  color: var(--human-text-muted);
  font-size: var(--human-text-xs);
}
.tb-desc {
  margin-top: var(--human-spacing-1);
  color: var(--human-text-muted);
  font-size: var(--human-text-sm);
}
.tb-form,
.tb-field-group,
.tb-persist-body {
  display: flex;
  flex-direction: column;
  gap: var(--human-spacing-3);
}
.tb-field {
  display: flex;
  flex-direction: column;
  gap: var(--human-spacing-1);
}
.tb-field label {
  font-weight: 600;
  font-size: var(--human-text-sm);
  display: inline-flex;
  align-items: center;
  gap: var(--human-spacing-1);
}
.tb-checkbox-row {
  cursor: pointer;
  font-weight: 400;
}
.tb-persist-box {
  border: 1px solid var(--human-border);
  border-radius: var(--human-radius-control);
  padding: var(--human-space-control-y) var(--human-space-control-x);
  background: var(--human-surface-raised);
}
.tb-persist-box summary {
  cursor: pointer;
  font-weight: 600;
  color: var(--human-accent);
  font-size: var(--human-text-sm);
}
.tb-persist-body {
  margin-top: var(--human-spacing-3);
}
.tb-preset-bar,
.tb-preset-save,
.tb-preset-chip,
.tb-field-tools,
.tb-result-actions,
.tb-kv-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--human-spacing-1);
}
.tb-primary-btn,
.tb-secondary-btn,
.tb-danger-btn,
.tb-ghost-btn,
.tb-mini-btn {
  cursor: pointer;
  font: inherit;
  border-radius: var(--human-radius-control);
  padding: var(--human-space-control-y) var(--human-space-control-x);
  border: 1px solid var(--human-border);
  background: var(--human-surface-raised);
  color: var(--human-text);
}
.tb-primary-btn {
  background: var(--human-accent-strong);
  border-color: var(--human-accent-strong);
  color: var(--human-on-accent);
  font-weight: 600;
}
.tb-danger-btn {
  background: var(--human-danger-soft);
  border-color: var(--human-danger);
  color: var(--human-danger);
}
.tb-ghost-btn {
  background: none;
}
.tb-mini-btn {
  font-size: var(--human-text-xs);
  padding: var(--human-space-compact-y) var(--human-space-compact-x);
}
.tb-mini-btn.danger-text {
  color: var(--human-danger);
}
button:disabled {
  opacity: 0.45;
  cursor: default;
}
.tb-empty-list,
.tb-no-inputs,
.tb-live-status,
.tb-bg-banner,
.tb-error-card,
.tb-result-card {
  border-radius: var(--human-radius-card);
  padding: var(--human-space-panel);
  border: 1px solid var(--human-border);
  background: var(--human-surface-raised);
  display: flex;
  flex-direction: column;
  gap: var(--human-spacing-2);
}
.tb-bg-banner {
  flex-direction: row;
  background: var(--human-info-soft);
  border-color: var(--human-info);
}
.tb-report,
.tb-error-card {
  overflow-wrap: anywhere;
  user-select: text;
}
.tb-report summary {
  cursor: pointer;
  color: var(--human-accent);
}
.tb-error-card {
  background: var(--human-danger-soft);
  border-color: var(--human-danger);
  color: var(--human-danger);
}
.tb-error-card small {
  color: var(--human-danger);
}
.tb-audio-box audio {
  width: 100%;
}
.tb-kv-grid {
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: var(--human-spacing-2);
}
.tb-kv-row {
  display: grid;
  grid-template-columns: minmax(110px, 160px) minmax(0, 1fr);
  gap: var(--human-spacing-2);
  padding: var(--human-space-compact-y) var(--human-space-compact-x);
  border-radius: var(--human-radius-control);
  background: var(--human-surface);
  border: 1px solid var(--human-border);
}
@media (max-width: 640px) {
  .tb-kv-row {
    grid-template-columns: 1fr;
  }
}
.tb-kv-row dt {
  color: var(--human-text-muted);
  font-size: var(--human-text-xs);
  font-weight: 600;
}
.tb-kv-row dd {
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--human-spacing-2);
  overflow-wrap: anywhere;
}
.tb-val-text {
  white-space: pre-wrap;
}
.tb-link {
  color: var(--human-accent);
  overflow-wrap: anywhere;
}
.tb-copy-ok {
  color: var(--human-success);
  font-size: var(--human-text-xs);
}
.tb-mono {
  font-family: var(--human-font-mono);
  font-size: var(--human-text-xs);
  font-variant-numeric: tabular-nums;
}
.tb-hint-muted {
  color: var(--human-text-muted);
}
</style>
