<script setup lang="ts">
/**
 * profiles.json 源码视图（human-33k）。
 *
 * 能查看、编辑、格式化、校验、预览差异、保存、重新加载。不做语法高亮。
 * 保存走 backend 的 brain.language.profiles.save：先校验 JSON 与档案规则，通过才原子写入。
 * 带上读取时的修订号，文件在读取之后被别处改过就返回冲突，不会覆盖。
 * backend 返回的文本里密钥样字段的值已经隐藏；保存时这类字段会被拒绝。
 */
import { computed, inject, onMounted, ref } from 'vue'
import type { IpcProxy } from '@renderer/plugin/ipc'
import type { ConfigIssue, DiffLine, ProfilesFileSnapshot } from '@shared/modelConfig'
import { diffLines, failureMessage, summarizeDiff } from '@shared/modelConfig'
import ConfigTextArea from './ConfigTextArea.vue'

type NotifyType = 'success' | 'fail' | 'info'
type EditorState = 'clean' | 'dirty' | 'checking' | 'invalid' | 'conflict' | 'writing' | 'failed'

const STATUS: Record<EditorState, string> = {
  clean: '与磁盘一致',
  dirty: '有未保存的修改',
  checking: '校验中…',
  invalid: '校验未通过，磁盘文件未改动',
  conflict: '文件在读取后被修改',
  writing: '保存中…',
  failed: '写入失败，已恢复原文件',
}

const emit = defineEmits<{
  (e: 'saved'): void
  (e: 'notify', type: NotifyType, message: string): void
}>()

const ipc = inject<IpcProxy>('ipc')!

const state = ref<EditorState>('clean')
const text = ref('')
const original = ref('')
const revision = ref('')
const path = ref('')
const configProfileCount = ref(0)
const errors = ref<ConfigIssue[]>([])
const warnings = ref<string[]>([])
const diff = ref<DiffLine[] | null>(null)

const statusText = computed(() => STATUS[state.value])
const errorLines = computed(() => [...new Set(errors.value.flatMap((issue) => (issue.line ? [issue.line] : [])))])
const diffSummary = computed(() => (diff.value ? summarizeDiff(diff.value) : { added: 0, removed: 0 }))
const isBusy = computed(() => state.value === 'checking' || state.value === 'writing')
const canSave = computed(() => state.value === 'dirty' || state.value === 'invalid' || state.value === 'failed')

const issueLine = (issue: ConfigIssue) =>
  issue.line ? `第 ${issue.line} 行第 ${issue.column} 列：${issue.message}` : issue.message

const load = async () => {
  try {
    const result = await ipc.modelConfig.readProfilesFile()
    if (!result?.success) {
      emit('notify', 'fail', failureMessage(result))
      return
    }
    const data = result.data as ProfilesFileSnapshot
    text.value = data.text
    original.value = data.text
    revision.value = data.revision
    path.value = data.path
    configProfileCount.value = data.configProfileCount ?? 0
    errors.value = data.errors ?? []
    warnings.value = data.warnings ?? []
    diff.value = null
    state.value = 'clean'
  } catch (error) {
    state.value = 'failed'
    emit('notify', 'fail', `读取 profiles.json 失败: ${(error as Error).message}`)
  }
}

const onInput = (value: string) => {
  text.value = value
  errors.value = []
  diff.value = null
  if (state.value !== 'dirty') state.value = 'dirty'
}

const format = () => {
  try {
    text.value = JSON.stringify(JSON.parse(text.value), null, 2)
    errors.value = []
    diff.value = null
    state.value = 'dirty'
  } catch (error) {
    emit('notify', 'fail', `无法格式化：${(error as Error).message}`)
  }
}

/** 只校验不写盘；通过时返回 backend 将要写盘的规范文本 */
const validate = async (): Promise<string | null> => {
  state.value = 'checking'
  try {
    const result = await ipc.modelConfig.saveProfilesFile({ text: text.value, revision: revision.value, dryRun: true })
    if (!result?.success) {
      if (result?.code === 'CONFIG_INVALID') {
        errors.value = result.data?.errors ?? []
        warnings.value = result.data?.warnings ?? []
        state.value = 'invalid'
      } else {
        state.value = 'conflict'
        emit('notify', 'fail', failureMessage(result))
      }
      return null
    }
    errors.value = result.data?.errors ?? []
    warnings.value = result.data?.warnings ?? []
    if (!result.data?.valid) {
      state.value = 'invalid'
      return null
    }
    state.value = 'dirty'
    return (result.data?.formatted as string | undefined) ?? text.value
  } catch (error) {
    state.value = 'failed'
    emit('notify', 'fail', `校验失败: ${(error as Error).message}`)
    return null
  }
}

const preview = async () => {
  const formatted = await validate()
  if (formatted !== null) diff.value = diffLines(original.value, formatted)
}

const save = async () => {
  const formatted = await validate()
  if (formatted === null) return
  state.value = 'writing'
  try {
    const result = await ipc.modelConfig.saveProfilesFile({ text: text.value, revision: revision.value, dryRun: false })
    if (!result?.success) {
      if (result?.code === 'CONFIG_INVALID') {
        errors.value = result.data?.errors ?? []
        state.value = 'invalid'
      } else {
        state.value = 'conflict'
        emit('notify', 'fail', failureMessage(result))
      }
      return
    }
    if (!result.data?.written) {
      errors.value = result.data?.errors ?? []
      state.value = 'invalid'
      return
    }
    // 磁盘上现在就是这份规范文本，编辑器同步成一样的内容
    const written = (result.data?.formatted as string | undefined) ?? formatted
    text.value = written
    original.value = written
    revision.value = (result.data?.revision as string | undefined) ?? revision.value
    diff.value = null
    errors.value = []
    warnings.value = result.data?.warnings ?? []
    state.value = 'clean'
    emit('notify', 'success', 'profiles.json 已保存，下一次模型请求生效')
    emit('saved')
  } catch (error) {
    state.value = 'failed'
    emit('notify', 'fail', `保存失败，磁盘文件保持原样: ${(error as Error).message}`)
  }
}

const reload = async () => {
  diff.value = null
  await load()
}

onMounted(() => {
  void load()
})
</script>

<template>
  <section class="mc-card source-editor" aria-label="profiles.json 源码">
    <div class="card-header">
      <div>
        <h3>profiles.json 源码</h3>
        <p class="mc-meta mc-mono">{{ path }}</p>
      </div>
      <span class="mc-badge state-badge" :class="state" role="status">{{ statusText }}</span>
    </div>
    <p class="mc-meta">
      完整查看和编辑；保存前会校验 JSON 与档案规则。密钥不要写在这里：放到下方「密钥变量」里，再用 apiKeyEnv 引用。
    </p>
    <p v-if="configProfileCount > 0" class="mc-notice warning" role="status">
      config.json 的 brain.profiles 里还有 {{ configProfileCount }} 个档案不在这个文件中；在这里保存不会改动它们。
    </p>

    <ConfigTextArea :model-value="text" :error-lines="errorLines" label="profiles.json 源码" @update:model-value="onInput" />

    <ul v-if="errors.length" class="mc-notice danger" role="alert">
      <li v-for="(issue, index) in errors" :key="index">{{ issueLine(issue) }}</li>
    </ul>
    <ul v-if="warnings.length" class="mc-notice warning" role="status">
      <li v-for="(warning, index) in warnings" :key="index">{{ warning }}</li>
    </ul>

    <div class="mc-row toolbar">
      <button type="button" class="mc-btn primary" :disabled="!canSave" @click="save">
        {{ state === 'writing' ? '保存中…' : '保存' }}
      </button>
      <button type="button" class="mc-btn" :disabled="isBusy || state === 'clean'" @click="validate">校验</button>
      <button type="button" class="mc-btn" :disabled="isBusy || state === 'clean'" @click="format">格式化</button>
      <button type="button" class="mc-btn" :disabled="isBusy" @click="preview">预览变更</button>
      <button type="button" class="mc-btn ghost" :disabled="isBusy" @click="reload">重新加载</button>
    </div>

    <p v-if="state === 'conflict'" class="mc-notice danger" role="alert">
      文件在你读取之后被别处修改，这次没有保存。点「重新加载」会放弃当前编辑，载入磁盘上的最新内容。
    </p>
    <p v-if="state === 'failed'" class="mc-notice danger" role="alert">
      操作没有完成，磁盘文件保持原样。可以修正后重试，或点「重新加载」。
    </p>

    <div v-if="diff" class="diff" aria-label="变更预览">
      <p class="mc-meta">相对磁盘上的文件：新增 {{ diffSummary.added }} 行，删除 {{ diffSummary.removed }} 行。</p>
      <div class="diff-body">
        <div v-for="(line, index) in diff" :key="index" class="diff-line" :class="line.type">
          <span class="sign">{{ line.type === 'added' ? '+' : line.type === 'removed' ? '-' : ' ' }}</span>
          <span class="line-no">{{ line.line ?? '' }}</span>
          <span class="diff-text">{{ line.text }}</span>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.state-badge.invalid,
.state-badge.conflict,
.state-badge.failed {
  background: var(--human-danger-soft);
  color: var(--human-danger);
}
.state-badge.dirty {
  background: var(--human-warning-soft);
  color: var(--human-warning);
}
.state-badge.clean {
  background: var(--human-success-soft);
  color: var(--human-success);
}
ul.mc-notice {
  padding-left: var(--human-space-panel);
}
.diff {
  display: flex;
  flex-direction: column;
  gap: var(--human-space-compact-y);
}
.diff-body {
  max-height: 20rem;
  overflow: auto;
  border: 1px solid var(--human-border);
  border-radius: var(--human-radius-control);
}
.diff-line {
  display: flex;
  gap: var(--human-space-related);
  padding: 0 var(--human-space-compact-x);
  font-family: var(--human-font-mono);
  font-size: var(--human-text-xs);
  line-height: 1.6;
  white-space: pre;
}
.diff-line.added {
  background: var(--human-success-soft);
}
.diff-line.removed {
  background: var(--human-danger-soft);
}
.sign {
  width: 1rem;
  flex-shrink: 0;
}
.line-no {
  width: 3rem;
  flex-shrink: 0;
  text-align: right;
  color: var(--human-text-subtle);
}
</style>
