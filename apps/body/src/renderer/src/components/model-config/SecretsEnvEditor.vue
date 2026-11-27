<script setup lang="ts">
/**
 * 密钥变量视图（human-33k）：secrets.env 按行管理。
 *
 * 每行显示变量名、状态与首尾摘要；可以新增一行、替换值、清除。界面任何位置都不回显已有密钥。
 * 输入密钥值的场合只有新增与替换，两处都用密码输入框，提交后立即清空。
 * 数据来自 backend 的 brain.language.secrets.read；写入经 setSecret / clearSecret，成功后通知父组件刷新。
 */
import { computed, inject, ref } from 'vue'
import type { IpcProxy } from '@renderer/plugin/ipc'
import type { SecretEntry, SecretsSnapshot } from '@shared/modelConfig'
import { SECRET_NAME_PATTERN, failureMessage, formatFileMode, secretStatusLabel } from '@shared/modelConfig'

type NotifyType = 'success' | 'fail' | 'info'

const props = defineProps<{ secrets: SecretsSnapshot | null; loading?: boolean }>()

const emit = defineEmits<{
  (e: 'changed'): void
  (e: 'refresh'): void
  (e: 'notify', type: NotifyType, message: string): void
}>()

const ipc = inject<IpcProxy>('ipc')!

const adding = ref<{ name: string; value: string } | null>(null)
const replacing = ref<string | null>(null)
const replaceValue = ref('')
const confirming = ref<string | null>(null)
const acknowledge = ref(false)
const busy = ref(false)
const addIssue = ref('')

const entries = computed(() => props.secrets?.entries ?? [])
const modeWarning = computed(() =>
  props.secrets && props.secrets.mode !== 0o600
    ? `当前文件权限是 ${formatFileMode(props.secrets.mode)}，下次写入时会自动收紧为 0600。`
    : '',
)

const startAdd = () => {
  adding.value = { name: '', value: '' }
  addIssue.value = ''
}

const finishAdd = async () => {
  const draft = adding.value
  const name = draft?.name.trim() ?? ''
  const value = draft?.value.trim() ?? ''
  if (!draft || busy.value) return
  if (!SECRET_NAME_PATTERN.test(name)) {
    addIssue.value = '变量名只能包含大写字母、数字和下划线，以字母或下划线开头'
    return
  }
  if (entries.value.some((entry) => entry.name === name)) {
    addIssue.value = `${name} 已经存在，请用「替换」修改它的值`
    return
  }
  adding.value = null
  await write('setSecret', { name, value }, `已添加密钥变量 ${name}`)
}

const submitReplace = async (name: string) => {
  const value = replaceValue.value.trim()
  if (!value || busy.value) return
  replacing.value = null
  replaceValue.value = ''
  await write('setSecret', { name, value }, `已替换密钥变量 ${name} 的值，下一次模型请求生效`)
}

const onClearClick = (entry: SecretEntry) => {
  if (confirming.value !== entry.name) {
    confirming.value = entry.name
    acknowledge.value = false
    return
  }
  if (entry.referencedBy.length > 0 && !acknowledge.value) return
  void clearEntry(entry)
}

const clearEntry = async (entry: SecretEntry) => {
  confirming.value = null
  await write(
    'clearSecret',
    { name: entry.name, ...(entry.referencedBy.length > 0 ? { confirmReferences: true } : {}) },
    `已清除密钥变量 ${entry.name}`,
  )
}

// 统一的写入入口：拿当前修订号提交，成功后让父组件重新读取
const write = async (
  operation: 'setSecret' | 'clearSecret',
  payload: Record<string, unknown>,
  successMessage: string,
) => {
  if (!props.secrets) {
    emit('refresh')
    emit('notify', 'info', '密钥列表还没加载好，请稍后再试')
    return
  }
  busy.value = true
  try {
    const result = await ipc.modelConfig[operation]({ ...payload, revision: props.secrets.revision })
    if (result?.success) {
      emit('notify', 'success', successMessage)
      if (result.data?.configWarning) emit('notify', 'info', result.data.configWarning)
    } else {
      emit('notify', 'fail', failureMessage(result))
    }
    emit('changed')
  } catch (error) {
    emit('notify', 'fail', `保存失败: ${(error as Error).message}`)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section class="mc-card secrets-editor" aria-label="密钥变量">
    <div class="card-header">
      <div>
        <h3>密钥变量（secrets.env）</h3>
        <p class="mc-meta">按行管理。已有密钥只显示首尾摘要，界面任何位置都不会显示明文。</p>
      </div>
      <button type="button" class="mc-btn" :disabled="busy || adding !== null" @click="startAdd">新增变量</button>
    </div>

    <p v-if="modeWarning" class="mc-notice warning" role="status">{{ modeWarning }}</p>
    <ul v-if="secrets?.ignoredLines.length" class="mc-notice warning" role="status">
      <li v-for="number in secrets.ignoredLines" :key="number">第 {{ number }} 行无法识别，后端会忽略它。</li>
    </ul>
    <p v-if="loading" class="mc-meta" role="status">正在读取密钥变量…</p>
    <p v-else-if="!loading && secrets && entries.length === 0 && !adding" class="mc-meta" role="status">
      还没有密钥变量。点「新增变量」添加第一行。
    </p>
    <p v-else-if="!loading && !secrets" class="mc-notice danger" role="status">
      密钥变量没有读取成功。
      <button type="button" class="mc-btn ghost" @click="emit('refresh')">重试</button>
    </p>

    <div class="secret-list">
      <div v-for="entry in entries" :key="entry.name" class="secret-line">
        <div class="secret-head">
          <code class="mc-mono secret-name">{{ entry.name }}</code>
          <span class="secret-status">{{ secretStatusLabel(entry, entry.name) }}</span>
          <span class="refs">
            <span v-for="profile in entry.referencedBy" :key="profile" class="mc-badge">{{ profile }}</span>
          </span>
        </div>

        <form v-if="replacing === entry.name" class="mc-row" @submit.prevent="submitReplace(entry.name)">
          <input
            v-model="replaceValue"
            type="password"
            class="mc-input replace-input"
            placeholder="输入新的密钥值"
            autocomplete="new-password"
            spellcheck="false"
            aria-label="新的密钥值"
          />
          <button type="submit" class="mc-btn" :disabled="busy || !replaceValue.trim()">保存</button>
          <button type="button" class="mc-btn ghost" :disabled="busy" @click="replacing = null; replaceValue = ''">
            取消
          </button>
        </form>
        <div v-else class="mc-row line-actions">
          <button
            type="button"
            class="mc-btn"
            :disabled="busy"
            @click="replacing = entry.name; replaceValue = ''; confirming = null"
          >
            替换
          </button>
          <button
            type="button"
            class="mc-btn danger"
            :disabled="busy"
            :aria-pressed="confirming === entry.name"
            @click="onClearClick(entry)"
          >
            {{ confirming === entry.name ? '确认清除' : '清除' }}
          </button>
          <button
            v-if="confirming === entry.name"
            type="button"
            class="mc-btn ghost"
            :disabled="busy"
            @click="confirming = null"
          >
            取消
          </button>
        </div>

        <p v-if="confirming === entry.name && entry.referencedBy.length" class="mc-notice danger" role="alert">
          仍有 {{ entry.referencedBy.length }} 个档案引用这个变量（{{ entry.referencedBy.join('、') }}）。清除后这些档案的请求会失败，直到重新设置密钥。
          <label class="acknowledge">
            <input v-model="acknowledge" type="checkbox" :disabled="busy" />
            我已了解影响
          </label>
        </p>
      </div>

      <form v-if="adding" class="mc-row add-line" @submit.prevent="finishAdd">
        <input
          v-model="adding.name"
          class="mc-input mc-mono name-input"
          placeholder="变量名，例如 MY_SERVICE_API_KEY"
          spellcheck="false"
          autocomplete="off"
          aria-label="变量名"
        />
        <input
          v-model="adding.value"
          type="password"
          class="mc-input value-input"
          placeholder="密钥值"
          autocomplete="new-password"
          spellcheck="false"
          aria-label="密钥值"
        />
        <button type="submit" class="mc-btn primary" :disabled="busy || !adding.name.trim() || !adding.value.trim()">
          添加
        </button>
        <button type="button" class="mc-btn ghost" :disabled="busy" @click="adding = null">取消</button>
        <p v-if="addIssue" class="mc-notice danger add-issue" role="alert">{{ addIssue }}</p>
      </form>
    </div>
  </section>
</template>

<style scoped>
.secret-list {
  display: flex;
  flex-direction: column;
  gap: var(--human-space-related);
}
.secret-line {
  display: flex;
  flex-direction: column;
  gap: var(--human-space-compact-y);
  padding: var(--human-space-compact-y) 0;
  border-bottom: 1px solid var(--human-border);
}
.secret-head {
  display: flex;
  align-items: center;
  gap: var(--human-space-related);
  flex-wrap: wrap;
}
.secret-name {
  font-size: var(--human-text-sm);
  color: var(--human-text);
}
.secret-status {
  font-size: var(--human-text-sm);
  color: var(--human-text-muted);
}
.refs {
  display: inline-flex;
  gap: var(--human-space-compact-x);
  flex-wrap: wrap;
}
.replace-input {
  flex: 1 1 12rem;
}
.name-input {
  flex: 1 1 14rem;
}
.value-input {
  flex: 2 1 16rem;
}
.acknowledge {
  display: inline-flex;
  align-items: center;
  gap: var(--human-space-compact-x);
  margin-left: var(--human-space-related);
}
.add-issue {
  flex-basis: 100%;
}
</style>
