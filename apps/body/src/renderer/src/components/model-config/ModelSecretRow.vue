<script setup lang="ts">
/**
 * 一个档案的密钥行（human-33k）。
 *
 * 显示密钥变量的状态与首尾摘要；输入值只发生在「设置」「替换」时，用密码输入框，提交后立即清空。
 * 清除是两步确认；变量仍被档案引用时列出引用者，并要求勾选确认。
 * 本组件不显示、不记录任何已有密钥的明文。
 */
import { computed, inject, ref, watch } from 'vue'
import type { IpcProxy } from '@renderer/plugin/ipc'
import type { SecretsSnapshot } from '@shared/modelConfig'
import { failureMessage, secretStatusLabel } from '@shared/modelConfig'

type NotifyType = 'success' | 'fail' | 'info'

const props = defineProps<{ envName: string; secrets: SecretsSnapshot | null }>()

const emit = defineEmits<{
  (e: 'changed'): void
  (e: 'notify', type: NotifyType, message: string): void
}>()

const ipc = inject<IpcProxy>('ipc')!

const input = ref('')
const busy = ref(false)
const confirmingClear = ref(false)
const acknowledge = ref(false)

const entry = computed(() => props.secrets?.entries.find((item) => item.name === props.envName))
const exists = computed(() => entry.value !== undefined)
const statusLabel = computed(() => secretStatusLabel(entry.value, props.envName))
const referencedBy = computed(() => entry.value?.referencedBy ?? [])

// 换了变量名就清掉上一行的输入与确认状态
watch(
  () => props.envName,
  () => {
    input.value = ''
    confirmingClear.value = false
    acknowledge.value = false
  },
)

const submit = async () => {
  const value = input.value.trim()
  if (!value || !props.envName || busy.value) return
  if (!props.secrets) {
    emit('changed')
    emit('notify', 'info', '密钥列表还没加载好，请稍后再试')
    return
  }
  busy.value = true
  try {
    const result = await ipc.modelConfig.setSecret({ name: props.envName, value, revision: props.secrets.revision })
    input.value = ''
    if (result?.success) {
      emit('notify', 'success', `${exists.value ? '已替换' : '已设置'}密钥变量 ${props.envName}，下一次模型请求生效`)
      if (result.data?.configWarning) emit('notify', 'info', result.data.configWarning)
      emit('changed')
    } else {
      emit('notify', 'fail', failureMessage(result))
      emit('changed')
    }
  } catch (error) {
    input.value = ''
    emit('notify', 'fail', `保存密钥失败: ${(error as Error).message}`)
  } finally {
    busy.value = false
  }
}

const onClearClick = () => {
  if (!confirmingClear.value) {
    confirmingClear.value = true
    acknowledge.value = false
    return
  }
  if (referencedBy.value.length > 0 && !acknowledge.value) return
  void clear()
}

const clear = async () => {
  if (!props.envName || !props.secrets) return
  busy.value = true
  try {
    const result = await ipc.modelConfig.clearSecret({
      name: props.envName,
      revision: props.secrets.revision,
      ...(referencedBy.value.length > 0 ? { confirmReferences: true } : {}),
    })
    if (result?.success) {
      confirmingClear.value = false
      emit('notify', 'success', `已清除密钥变量 ${props.envName}`)
      if (result.data?.configWarning) emit('notify', 'info', result.data.configWarning)
      emit('changed')
    } else {
      emit('notify', 'fail', failureMessage(result))
      emit('changed')
    }
  } catch (error) {
    emit('notify', 'fail', `清除密钥失败: ${(error as Error).message}`)
  } finally {
    busy.value = false
  }
}

const cancelClear = () => {
  confirmingClear.value = false
  acknowledge.value = false
}
</script>

<template>
  <div class="secret-row">
    <span class="secret-status" :class="entry?.state">{{ statusLabel }}</span>
    <span v-if="referencedBy.length" class="mc-meta">被 {{ referencedBy.length }} 个档案引用</span>

    <form v-if="envName" class="mc-row secret-actions" @submit.prevent="submit">
      <input
        v-model="input"
        type="password"
        class="mc-input secret-input"
        :placeholder="exists ? '输入新的密钥值以替换' : '输入密钥值'"
        autocomplete="new-password"
        spellcheck="false"
        aria-label="密钥值"
      />
      <button type="submit" class="mc-btn" :disabled="busy || !input.trim()">
        {{ exists ? '替换' : '设置' }}
      </button>
      <button
        v-if="exists"
        type="button"
        class="mc-btn danger"
        :disabled="busy"
        :aria-pressed="confirmingClear"
        @click="onClearClick"
      >
        {{ confirmingClear ? '确认清除' : '清除' }}
      </button>
      <button v-if="confirmingClear" type="button" class="mc-btn ghost" :disabled="busy" @click="cancelClear">
        取消
      </button>
    </form>
    <span v-else class="mc-meta">在上方填写密钥变量名后才能设置密钥。</span>

    <p v-if="confirmingClear && referencedBy.length" class="mc-notice danger clear-warning" role="alert">
      仍有 {{ referencedBy.length }} 个档案引用这个变量（{{ referencedBy.join('、') }}）。清除后这些档案的请求会失败，直到重新设置密钥。
      <label class="acknowledge">
        <input v-model="acknowledge" type="checkbox" :disabled="busy" />
        我已了解影响
      </label>
    </p>
  </div>
</template>

<style scoped>
.secret-row {
  display: flex;
  flex-direction: column;
  gap: var(--human-space-compact-y);
}
.secret-status {
  font-size: var(--human-text-sm);
  color: var(--human-text-muted);
}
.secret-status.set {
  color: var(--human-text);
}
.secret-input {
  flex: 1 1 12rem;
}
.acknowledge {
  display: inline-flex;
  align-items: center;
  gap: var(--human-space-compact-x);
  margin-left: var(--human-space-related);
}
</style>
