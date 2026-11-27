<script setup lang="ts">
/**
 * 档案表单（human-33k）：新建或编辑一个模型档案。
 *
 * 保存经父组件的 saveProfile 走 brain.language.profiles.upsert，只提交白名单字段。
 * 「测试连通」用表单里（可以还没保存的）连接参数真实发送一次最短消息；密钥只传变量名，不传明文。
 * 密钥的设置、替换、清除在 ModelSecretRow 里；OAuth 档案的凭据由登录流程管理，这里不提供。
 */
import { computed, inject, ref } from 'vue'
import type { IpcProxy } from '@renderer/plugin/ipc'
import type { ApiValue, ConnectionTestInput, ModelProfileItem, ProfileDraft, ProfileFormState, SecretsSnapshot } from '@shared/modelConfig'
import {
  API_LABELS,
  API_VALUES,
  connectionTestMessage,
  emptyProfileForm,
  failureMessage,
  formCapabilities,
  formIssues,
  formToProfile,
  profileToForm,
} from '@shared/modelConfig'
import ModelSecretRow from './ModelSecretRow.vue'

type NotifyType = 'success' | 'fail' | 'info'

const props = defineProps<{
  /** null 表示新建 */
  profile: ModelProfileItem | null
  profiles: ModelProfileItem[]
  secrets: SecretsSnapshot | null
  busy: boolean
  saveProfile: (name: string, draft: ProfileDraft) => Promise<boolean>
}>()

const emit = defineEmits<{
  (e: 'saved', name: string): void
  (e: 'cancel'): void
  (e: 'changed'): void
  (e: 'notify', type: NotifyType, message: string): void
}>()

const ipc = inject<IpcProxy>('ipc')!

// 表单在进入编辑时创建一次；父组件刷新档案列表不会重置正在填写的内容
const form = ref<ProfileFormState>(props.profile ? profileToForm(props.profile) : emptyProfileForm())
const isCreate = computed(() => props.profile === null)
const capabilities = computed(() => formCapabilities(props.profile))

const newModel = ref('')
const testing = ref(false)
const testMessage = ref<{ tone: 'ok' | 'fail'; text: string } | null>(null)
const fetching = ref(false)
const remote = ref<string[] | null>(null)
const picked = ref<string[]>([])
const issues = ref<string[]>([])

const models = computed(() => form.value.models)
const remoteNew = computed(() => (remote.value ?? []).filter((model) => !form.value.models.includes(model)))

const kindHint = computed(() => {
  if (props.profile?.kind === 'oauth') return 'OAuth 档案：凭据由登录流程管理，这里只能改模型、参数与备注。'
  if (props.profile?.kind === 'catalog')
    return '内置通道：模型 ID 需要在该 provider 的内置目录里存在；填上 Base URL 与协议后会变成自定义通道。'
  return ''
})

const ensureDefaultModel = () => {
  if (!form.value.models.includes(form.value.defaultModel)) form.value.defaultModel = form.value.models[0] ?? ''
}

const addModels = () => {
  const incoming = newModel.value
    .split(/[\n,]+/)
    .map((model) => model.trim())
    .filter(Boolean)
  for (const model of incoming) {
    if (!form.value.models.includes(model)) form.value.models.push(model)
  }
  newModel.value = ''
  ensureDefaultModel()
}

const removeModel = (model: string) => {
  form.value.models = form.value.models.filter((item) => item !== model)
  ensureDefaultModel()
}

const addPicked = () => {
  for (const model of picked.value) {
    if (!form.value.models.includes(model)) form.value.models.push(model)
  }
  picked.value = []
  ensureDefaultModel()
}

const fetchRemote = async () => {
  fetching.value = true
  try {
    const apiKeyEnv = form.value.apiKeyEnv.trim()
    const result = await ipc.modelConfig.probe({
      baseUrl: form.value.baseUrl.trim(),
      ...(apiKeyEnv ? { apiKeyEnv } : {}),
    })
    if (result?.success && result.data?.ok) {
      const models: string[] = Array.isArray(result.data?.models) ? result.data.models : []
      remote.value = models
      if (models.length === 0) emit('notify', 'info', '通道没有返回任何模型，可以手工录入')
    } else {
      emit('notify', 'fail', result?.success ? '通道没有返回模型清单，可以手工录入' : failureMessage(result))
    }
  } catch (error) {
    emit('notify', 'fail', `拉取通道模型失败: ${(error as Error).message}`)
  } finally {
    fetching.value = false
  }
}

/** 内置通道与 OAuth 档案只能用已保存的连接参数；其余用表单里的值 */
const testInput = computed<ConnectionTestInput>(() => {
  const usesSaved = !!props.profile && !capabilities.value.connectionEditable
  if (usesSaved) {
    return { profile: props.profile?.name ?? '', ...(form.value.defaultModel ? { model: form.value.defaultModel } : {}) }
  }
  return {
    baseUrl: form.value.baseUrl.trim(),
    api: form.value.api as ApiValue,
    model: form.value.defaultModel,
    provider: form.value.provider.trim() || undefined,
    apiKeyEnv: form.value.apiKeyEnv.trim() || undefined,
    reasoning: form.value.reasoning,
  }
})

const test = async () => {
  const missing = formIssues(form.value, { isCreate: isCreate.value, existingNames: [], ...capabilities.value })
  issues.value = missing
  testMessage.value = null
  if (missing.length) return
  testing.value = true
  try {
    const result = await ipc.modelConfig.testConnection(testInput.value)
    if (result?.success) {
      testMessage.value = { tone: result.data?.ok ? 'ok' : 'fail', text: connectionTestMessage(result.data) }
    } else {
      testMessage.value = { tone: 'fail', text: failureMessage(result) }
    }
  } catch (error) {
    testMessage.value = { tone: 'fail', text: `测试失败: ${(error as Error).message}` }
  } finally {
    testing.value = false
  }
}

const save = async () => {
  issues.value = formIssues(form.value, {
    isCreate: isCreate.value,
    existingNames: props.profiles.map((profile) => profile.name),
    ...capabilities.value,
  })
  testMessage.value = null
  if (issues.value.length) return
  const name = form.value.name.trim()
  // 失败与冲突的提示由父组件的 saveProfile 负责
  if (await props.saveProfile(name, formToProfile(form.value, capabilities.value))) emit('saved', name)
}
</script>

<template>
  <form class="profile-form" aria-label="档案表单" @submit.prevent="save">
    <div class="form-header">
      <h2>{{ isCreate ? '新建档案' : `编辑档案 ${profile?.name}` }}</h2>
      <p v-if="kindHint" class="mc-meta">{{ kindHint }}</p>
    </div>

    <div class="mc-fields">
      <div class="mc-field">
        <label for="profile-name">档案名</label>
        <input
          id="profile-name"
          v-model="form.name"
          class="mc-input"
          :disabled="!isCreate"
          spellcheck="false"
          autocomplete="off"
        />
      </div>
      <div class="mc-field">
        <label for="profile-provider">provider ID</label>
        <input
          id="profile-provider"
          v-model="form.provider"
          class="mc-input mc-mono"
          :disabled="!capabilities.providerEditable"
          spellcheck="false"
          autocomplete="off"
        />
      </div>

      <template v-if="capabilities.connectionEditable">
        <div class="mc-field">
          <label for="profile-api">API 协议</label>
          <select id="profile-api" v-model="form.api" class="mc-input">
            <option v-for="value in API_VALUES" :key="value" :value="value">{{ API_LABELS[value] }}</option>
          </select>
        </div>
        <div class="mc-field mc-field-wide">
          <label for="profile-base-url">Base URL</label>
          <input
            id="profile-base-url"
            v-model="form.baseUrl"
            class="mc-input mc-mono"
            placeholder="https://example.com/v1"
            spellcheck="false"
            autocomplete="off"
          />
        </div>
        <div class="mc-field">
          <label for="profile-key-env">密钥变量名（没有鉴权的通道可以留空）</label>
          <input
            id="profile-key-env"
            v-model="form.apiKeyEnv"
            class="mc-input mc-mono"
            placeholder="MY_SERVICE_API_KEY"
            spellcheck="false"
            autocomplete="off"
          />
        </div>
        <div class="mc-field mc-field-wide">
          <span class="field-label">密钥</span>
          <ModelSecretRow
            :env-name="form.apiKeyEnv.trim()"
            :secrets="secrets"
            @changed="emit('changed')"
            @notify="(type, message) => emit('notify', type, message)"
          />
        </div>
      </template>
      <p v-else class="mc-meta mc-field-wide">这个档案的连接参数与凭据不在表单里管理。</p>
    </div>

    <fieldset class="models-box">
      <legend>模型</legend>
      <div v-if="models.length" class="chip-list">
        <span v-for="model in models" :key="model" class="chip">
          <span class="mc-mono">{{ model }}</span>
          <button type="button" class="chip-remove" :aria-label="`移除 ${model}`" @click="removeModel(model)">×</button>
        </span>
      </div>
      <p v-else class="mc-meta">还没有模型。手工添加，或从通道拉取。</p>

      <div class="mc-row">
        <input
          v-model="newModel"
          class="mc-input mc-mono model-input"
          placeholder="输入模型 ID，多个用逗号分隔"
          spellcheck="false"
          autocomplete="off"
          aria-label="模型 ID"
          @keydown.enter.prevent="addModels"
        />
        <button type="button" class="mc-btn" :disabled="!newModel.trim()" @click="addModels">添加</button>
        <button
          v-if="capabilities.connectionEditable"
          type="button"
          class="mc-btn"
          :disabled="fetching || !form.baseUrl.trim()"
          @click="fetchRemote"
        >
          {{ fetching ? '拉取中…' : '拉取通道模型' }}
        </button>
      </div>

      <div v-if="remote" class="remote-box">
        <p class="mc-meta">
          通道返回 {{ remote.length }} 个模型，其中 {{ remoteNew.length }} 个还没加入。加入后仍需「测试连通」确认可调用。
        </p>
        <label v-for="model in remoteNew" :key="model" class="remote-option">
          <input v-model="picked" type="checkbox" :value="model" />
          <span class="mc-mono">{{ model }}</span>
        </label>
        <button type="button" class="mc-btn" :disabled="picked.length === 0" @click="addPicked">加入所选</button>
      </div>

      <div class="mc-field default-model">
        <label for="profile-default-model">默认模型</label>
        <select id="profile-default-model" v-model="form.defaultModel" class="mc-input mc-mono">
          <option v-for="model in models" :key="model" :value="model">{{ model }}</option>
        </select>
      </div>
    </fieldset>

    <details class="parameters">
      <summary>模型参数与备注</summary>
      <div class="mc-fields">
        <label class="check">
          <input v-model="form.reasoning" type="checkbox" />
          推理模型（reasoning）
        </label>
        <div class="mc-field">
          <label for="profile-context">上下文窗口（token，留空用默认值）</label>
          <input id="profile-context" v-model="form.contextWindow" class="mc-input mc-mono" inputmode="numeric" />
        </div>
        <div class="mc-field">
          <label for="profile-max-tokens">最大输出（token，留空用默认值）</label>
          <input id="profile-max-tokens" v-model="form.maxTokens" class="mc-input mc-mono" inputmode="numeric" />
        </div>
        <div class="mc-field mc-field-wide">
          <label for="profile-notes">备注</label>
          <textarea id="profile-notes" v-model="form.notes" class="mc-input" rows="2"></textarea>
        </div>
      </div>
    </details>

    <ul v-if="issues.length" class="mc-notice danger" role="alert">
      <li v-for="(issue, index) in issues" :key="index">{{ issue }}</li>
    </ul>
    <p v-if="testMessage" class="mc-notice" :class="testMessage.tone === 'ok' ? 'success' : 'danger'" role="status">
      {{ testMessage.text }}
    </p>

    <div class="mc-row form-actions">
      <button type="submit" class="mc-btn primary" :disabled="busy">保存</button>
      <button type="button" class="mc-btn" :disabled="testing" @click="test">
        {{ testing ? '测试中…' : '测试连通（会发送一条很短的消息）' }}
      </button>
      <button type="button" class="mc-btn ghost" :disabled="busy" @click="emit('cancel')">取消</button>
    </div>
    <p class="mc-meta">保存后下一次模型请求生效；已经打开的对话不会自动切换。</p>
  </form>
</template>

<style scoped>
.profile-form {
  display: flex;
  flex-direction: column;
  gap: var(--human-space-related);
}
.form-header h2 {
  margin: 0;
  font-size: var(--human-text-lg);
}
.models-box {
  display: flex;
  flex-direction: column;
  gap: var(--human-space-related);
  margin: 0;
  padding: var(--human-space-card);
  border: 1px solid var(--human-border);
  border-radius: var(--human-radius-control);
}
.models-box legend {
  padding: 0 var(--human-space-compact-x);
  font-size: var(--human-text-sm);
  color: var(--human-text-muted);
}
.chip-list {
  display: flex;
  flex-wrap: wrap;
  gap: var(--human-space-compact-x);
}
.chip {
  display: inline-flex;
  align-items: center;
  gap: var(--human-space-compact-x);
  padding: 0 var(--human-space-compact-x);
  border-radius: var(--human-radius-pill);
  background: var(--human-surface-raised);
  font-size: var(--human-text-sm);
  line-height: var(--human-line-height);
}
.chip-remove {
  padding: 0 var(--human-space-compact-x);
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  font-size: var(--human-text-base);
  line-height: var(--human-line-height);
}
.model-input {
  flex: 1 1 16rem;
}
.remote-box {
  display: flex;
  flex-direction: column;
  gap: var(--human-space-compact-y);
  max-height: 14rem;
  overflow: auto;
  padding: var(--human-space-compact-y) var(--human-space-control-x);
  border-radius: var(--human-radius-control);
  background: var(--human-surface-raised);
}
.remote-option {
  display: flex;
  align-items: center;
  gap: var(--human-space-compact-x);
  font-size: var(--human-text-sm);
}
.default-model {
  max-width: 24rem;
}
.parameters {
  border: 1px solid var(--human-border);
  border-radius: var(--human-radius-control);
  padding: var(--human-space-related) var(--human-space-card);
}
.parameters summary {
  cursor: pointer;
  font-size: var(--human-text-sm);
  color: var(--human-text-muted);
}
.parameters[open] summary {
  margin-bottom: var(--human-space-related);
}
.check {
  display: flex;
  align-items: center;
  gap: var(--human-space-compact-x);
  font-size: var(--human-text-sm);
  color: var(--human-text-muted);
  align-self: end;
}
.form-actions {
  justify-content: flex-start;
}
</style>
