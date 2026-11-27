<script setup lang="ts">
/**
 * 模型配置面板（human-48b 可视化模型配置；human-33k 模型配置页增强）
 *
 * 两个视图：
 * - 「档案」：档案列表、详情与表单。可以新增、编辑、删除档案，增删模型，测试连通，对比通道清单。
 * - 「高级」：profiles.json 源码视图与密钥变量视图。
 * 所有配置读写都经 ipc.modelConfig 转到 backend；Renderer 不直接访问文件，也拿不到已有密钥的明文。
 */
import { computed, inject, onMounted, ref } from 'vue'
import type { IpcProxy } from '@renderer/plugin/ipc'
import { showFail, showInfo, showSuccess } from '@renderer/composables/useCustomToast'
import type {
  ConnectionTestInput,
  ModelConfigList,
  ModelProfileItem,
  ProfileDraft,
  SecretsSnapshot,
} from '@shared/modelConfig'
import { connectionTestMessage, failureMessage, localModels } from '@shared/modelConfig'
import ModelProfileForm from './model-config/ModelProfileForm.vue'
import ProfilesSourceEditor from './model-config/ProfilesSourceEditor.vue'
import SecretsEnvEditor from './model-config/SecretsEnvEditor.vue'
import './model-config/shared.css'

// 经应用插件注入的 IPC 代理
const ipc = inject<IpcProxy>('ipc')!

type TestState = 'unknown' | 'testing' | 'ok' | 'fail'
type NotifyType = 'success' | 'fail' | 'info'
type Editing = { mode: 'create' } | { mode: 'edit'; name: string } | null

const KIND_LABELS: Record<ModelProfileItem['kind'], string> = {
  custom: '自定义',
  catalog: '内置',
  oauth: 'OAuth',
}
const WARNING_TOAST_COUNT = 3

const view = ref<'profiles' | 'advanced'>('profiles')
const profiles = ref<ModelProfileItem[]>([])
const defaultProfile = ref('')
const profilesRevision = ref('')
const selected = ref('')
const editing = ref<Editing>(null)
const deleting = ref<{ name: string; replacement: string } | null>(null)
const busy = ref(false)
const testState = ref<Record<string, TestState>>({})
const testMessage = ref<Record<string, string>>({})
const remoteModels = ref<Record<string, string[]>>({})
const remoteLoading = ref<Record<string, boolean>>({})
const ollamaUrl = ref('http://127.0.0.1:11434')
const ollamaState = ref<{ ok: boolean; models: string[]; error?: string } | null>(null)
const ollamaLoading = ref(false)
const secrets = ref<SecretsSnapshot | null>(null)
const secretsLoading = ref(false)

const notify = (type: NotifyType, message: string) => {
  if (type === 'success') showSuccess(message)
  else if (type === 'info') showInfo(message, { duration: 6000 })
  else showFail(message, { duration: 6000 })
}

const selectedProfile = computed(
  () => profiles.value.find((profile) => profile.name === selected.value) ?? null,
)
// 正在编辑的档案名；新建时为空串
const editingName = computed(() => (editing.value?.mode === 'edit' ? editing.value.name : ''))
const editingProfile = computed(
  () => profiles.value.find((profile) => profile.name === editingName.value) ?? null,
)
const otherProfiles = computed(() => profiles.value.filter((profile) => profile.name !== selected.value))
const canDelete = computed(
  () =>
    !!deleting.value &&
    (!isDefault(deleting.value.name) || otherProfiles.value.some((profile) => profile.name === deleting.value?.replacement)),
)

const isDefault = (name: string) => name === defaultProfile.value
const kindLabel = (profile: ModelProfileItem) => KIND_LABELS[profile.kind] ?? profile.kind
const localProfileModels = (profile: ModelProfileItem) => localModels(profile)

const dotClass = (name: string) => {
  const state = testState.value[name] ?? 'unknown'
  return { unknown: state === 'unknown', testing: state === 'testing', ok: state === 'ok', fail: state === 'fail' }
}

const loadProfiles = async () => {
  try {
    const result = await ipc.modelConfig.list()
    if (!result?.success) {
      notify('fail', failureMessage(result))
      return
    }
    const data = (result.data ?? {}) as Partial<ModelConfigList>
    profiles.value = Array.isArray(data.profiles) ? data.profiles : []
    defaultProfile.value = typeof data.defaultProfile === 'string' ? data.defaultProfile : ''
    profilesRevision.value = typeof data.profilesRevision === 'string' ? data.profilesRevision : ''
    if (!selected.value || !profiles.value.some((profile) => profile.name === selected.value)) {
      selected.value = defaultProfile.value || profiles.value[0]?.name || ''
    }
    // 正在编辑或删除的档案已经不存在了，就退出对应的界面
    if (editingName.value && !profiles.value.some((profile) => profile.name === editingName.value)) {
      editing.value = null
    }
    if (deleting.value && !profiles.value.some((profile) => profile.name === deleting.value?.name)) {
      deleting.value = null
    }
  } catch (error) {
    notify('fail', `加载档案失败: ${(error as Error).message}`)
  }
}

const loadSecrets = async () => {
  secretsLoading.value = true
  try {
    const result = await ipc.modelConfig.readSecrets()
    secrets.value = result?.success && result.data ? (result.data as SecretsSnapshot) : null
  } catch {
    secrets.value = null
  } finally {
    secretsLoading.value = false
  }
}

// 密钥变了，档案的密钥状态与引用关系也会变
const onSecretsChanged = () => {
  void loadSecrets()
  void loadProfiles()
}

const refreshAll = () => {
  void loadProfiles()
  void loadSecrets()
}

const selectProfile = (name: string) => {
  editing.value = null
  deleting.value = null
  selected.value = name
}

const startCreate = () => {
  deleting.value = null
  editing.value = { mode: 'create' }
  void loadSecrets()
}

const startEdit = (profile: ModelProfileItem) => {
  deleting.value = null
  editing.value = { mode: 'edit', name: profile.name }
  void loadSecrets()
}

/** 表单与详情页共用的保存入口：成功与失败的提示都在这里 */
const saveProfile = async (name: string, draft: ProfileDraft): Promise<boolean> => {
  busy.value = true
  try {
    const result = await ipc.modelConfig.upsertProfile({ name, profile: draft, revision: profilesRevision.value })
    await loadProfiles()
    if (!result?.success) {
      notify('fail', failureMessage(result))
      return false
    }
    for (const warning of (result.data?.warnings ?? []).slice(0, WARNING_TOAST_COUNT)) notify('info', warning)
    if (result.data?.modelInit && !result.data.modelInit.valid) {
      notify('fail', `已保存档案 ${name}，但模型初始化失败：${result.data.modelInit.error ?? '未知原因'}`)
    } else {
      notify('success', `已保存档案 ${name}，下一次模型请求生效`)
    }
    return true
  } catch (error) {
    notify('fail', `保存失败: ${(error as Error).message}`)
    await loadProfiles()
    return false
  } finally {
    busy.value = false
  }
}

const onFormSaved = (name: string) => {
  editing.value = null
  selected.value = name
}

const removeModel = async (profile: ModelProfileItem, model: string) => {
  const models = localProfileModels(profile).filter((item) => item !== model)
  if (models.length === 0) return
  // list 里的 model 是解析后生效的模型；只允许移除非默认模型，所以默认模型保持不变
  const keepsDefault = profile.model !== model
  const currentDefault = profile.defaultModel ?? profile.model ?? models[0]
  await saveProfile(profile.name, { models, defaultModel: keepsDefault ? currentDefault : models[0] })
}

const removeProfile = async () => {
  const target = deleting.value
  if (!target) return
  busy.value = true
  try {
    const needsReplacement = isDefault(target.name)
    const result = await ipc.modelConfig.deleteProfile({
      name: target.name,
      revision: profilesRevision.value,
      ...(needsReplacement ? { replacementDefault: target.replacement } : {}),
    })
    await loadProfiles()
    if (!result?.success) {
      notify('fail', failureMessage(result))
      return
    }
    deleting.value = null
    notify('success', `已删除档案 ${target.name}`)
  } catch (error) {
    notify('fail', `删除失败: ${(error as Error).message}`)
    await loadProfiles()
  } finally {
    busy.value = false
  }
}

/** 真实发送一条最短消息，确认地址、密钥与模型可用 */
const testProfile = async (profile: ModelProfileItem) => {
  testState.value = { ...testState.value, [profile.name]: 'testing' }
  try {
    const input: ConnectionTestInput = { profile: profile.name, ...(profile.model ? { model: profile.model } : {}) }
    const result = await ipc.modelConfig.testConnection(input)
    testState.value = { ...testState.value, [profile.name]: result?.success && result.data?.ok ? 'ok' : 'fail' }
    testMessage.value = {
      ...testMessage.value,
      [profile.name]: result?.success ? connectionTestMessage(result.data) : failureMessage(result),
    }
  } catch (error) {
    testState.value = { ...testState.value, [profile.name]: 'fail' }
    testMessage.value = { ...testMessage.value, [profile.name]: `测试失败: ${(error as Error).message}` }
  }
}

/** 只拉取通道的模型清单，用来对比本地还没配置的模型 */
const compareRemote = async (profile: ModelProfileItem) => {
  remoteLoading.value = { ...remoteLoading.value, [profile.name]: true }
  try {
    const result = await ipc.modelConfig.remoteModels({ profile: profile.name })
    if (result?.success) {
      remoteModels.value = { ...remoteModels.value, [profile.name]: result.data?.models ?? [] }
    } else {
      notify('fail', failureMessage(result))
    }
  } catch (error) {
    notify('fail', `通道清单获取失败: ${(error as Error).message}`)
  } finally {
    remoteLoading.value = { ...remoteLoading.value, [profile.name]: false }
  }
}

const newRemoteModels = (profile: ModelProfileItem) => {
  const local = new Set(localProfileModels(profile))
  return (remoteModels.value[profile.name] ?? []).filter((model) => !local.has(model))
}

const switchProfile = async (profile: ModelProfileItem) => {
  try {
    const result = await ipc.modelConfig.switchModel({ profile: profile.name })
    await loadProfiles()
    if (result?.success) {
      notify('success', `默认档案已切换：${profile.name} → ${result.data?.model ?? ''}，下一次模型请求生效`)
    } else {
      notify('fail', result?.msg || '切换失败')
    }
  } catch (error) {
    notify('fail', `切换失败: ${(error as Error).message}`)
  }
}

const switchModel = async (profile: ModelProfileItem, model: string) => {
  try {
    const result = await ipc.modelConfig.switchModel({ profile: profile.name, model })
    if (result?.success) {
      if (profile.name === defaultProfile.value) await loadProfiles()
      notify('success', `已切换到 ${model}${profile.name === defaultProfile.value ? '，下一次模型请求生效' : ''}`)
    } else {
      notify('fail', result?.msg || '切换失败')
    }
  } catch (error) {
    notify('fail', `切换失败: ${(error as Error).message}`)
  }
}

const probeOllama = async () => {
  ollamaLoading.value = true
  ollamaState.value = null
  try {
    const result = await ipc.modelConfig.probe({ baseUrl: ollamaUrl.value })
    const data = result?.data ?? {}
    ollamaState.value = { ok: Boolean(data.ok), models: data.models ?? [], error: data.error }
  } catch (error) {
    ollamaState.value = { ok: false, models: [], error: (error as Error).message }
  } finally {
    ollamaLoading.value = false
  }
}

onMounted(() => {
  void loadProfiles()
  void loadSecrets()
})
</script>

<template>
  <section class="model-config-panel" aria-label="模型配置">
    <div class="panel-actions">
      <div class="view-switch" role="group" aria-label="模型配置视图">
        <button
          type="button"
          class="mc-btn"
          :class="{ active: view === 'profiles' }"
          :aria-pressed="view === 'profiles'"
          @click="view = 'profiles'"
        >
          档案
        </button>
        <button
          type="button"
          class="mc-btn"
          :class="{ active: view === 'advanced' }"
          :aria-pressed="view === 'advanced'"
          @click="view = 'advanced'"
        >
          高级
        </button>
      </div>
      <button type="button" class="mc-btn ghost" @click="refreshAll">刷新</button>
    </div>

    <template v-if="view === 'profiles'">
      <div class="layout">
        <aside class="profile-list" aria-label="档案列表">
          <button
            type="button"
            class="profile-item create-item"
            :class="{ active: editing?.mode === 'create' }"
            @click="startCreate"
          >
            <span class="profile-name">＋ 新建档案</span>
          </button>
          <button
            v-for="profile in profiles"
            :key="profile.name"
            type="button"
            class="profile-item"
            :class="{ active: profile.name === selected && !editing }"
            @click="selectProfile(profile.name)"
          >
            <span class="dot" :class="dotClass(profile.name)" />
            <span class="profile-name">{{ profile.name }}</span>
            <span v-if="isDefault(profile.name)" class="star" title="默认档案">★</span>
            <span class="mc-badge">{{ kindLabel(profile) }}</span>
          </button>
        </aside>

        <section v-if="editing" class="detail" aria-label="档案表单">
          <ModelProfileForm
            :profile="editingProfile"
            :profiles="profiles"
            :secrets="secrets"
            :busy="busy"
            :save-profile="saveProfile"
            @saved="onFormSaved"
            @cancel="editing = null"
            @changed="onSecretsChanged"
            @notify="notify"
          />
        </section>

        <section v-else-if="selectedProfile" class="detail" aria-label="档案详情">
          <div class="detail-header">
            <div>
              <h2>
                {{ selectedProfile.name }}
                <span v-if="isDefault(selectedProfile.name)" class="mc-badge accent">默认档案</span>
              </h2>
              <p class="mc-meta">
                {{ selectedProfile.baseUrl || '内置通道，没有自定义 Base URL' }}
                <span v-if="selectedProfile.apiKeyEnv"> · 密钥变量 {{ selectedProfile.apiKeyEnv }}</span>
              </p>
            </div>
            <div class="mc-row detail-actions">
              <button
                type="button"
                class="mc-btn"
                :disabled="testState[selectedProfile.name] === 'testing'"
                @click="testProfile(selectedProfile)"
              >
                {{ testState[selectedProfile.name] === 'testing' ? '测试中…' : '测试连通' }}
              </button>
              <button
                v-if="selectedProfile.baseUrl"
                type="button"
                class="mc-btn"
                :disabled="remoteLoading[selectedProfile.name]"
                @click="compareRemote(selectedProfile)"
              >
                {{ remoteLoading[selectedProfile.name] ? '对比中…' : '对比通道模型' }}
              </button>
              <button type="button" class="mc-btn" @click="startEdit(selectedProfile)">编辑</button>
              <button
                v-if="!isDefault(selectedProfile.name)"
                type="button"
                class="mc-btn primary"
                @click="switchProfile(selectedProfile)"
              >
                设为默认档案
              </button>
              <button type="button" class="mc-btn danger" @click="deleting = { name: selectedProfile.name, replacement: '' }">
                删除档案
              </button>
            </div>
          </div>

          <p v-if="testMessage[selectedProfile.name]" class="mc-notice" :class="testState[selectedProfile.name] === 'ok' ? 'success' : 'danger'" role="status">
            {{ testMessage[selectedProfile.name] }}
          </p>

          <div v-if="deleting?.name === selectedProfile.name" class="mc-notice danger delete-box" role="alert">
            <template v-if="isDefault(selectedProfile.name)">
              <label for="replacement-profile">「{{ selectedProfile.name }}」是默认档案，删除后改用：</label>
              <select id="replacement-profile" v-model="deleting.replacement" class="mc-input">
                <option value="" disabled>请选择替代档案</option>
                <option v-for="profile in otherProfiles" :key="profile.name" :value="profile.name">{{ profile.name }}</option>
              </select>
            </template>
            <p>这个档案用到的密钥变量不会被删除，别的档案还可以继续用。删除后不能撤销。</p>
            <div class="mc-row">
              <button type="button" class="mc-btn danger" :disabled="busy || !canDelete" @click="removeProfile">确认删除</button>
              <button type="button" class="mc-btn ghost" :disabled="busy" @click="deleting = null">取消</button>
            </div>
          </div>

          <table class="model-table">
            <thead>
              <tr>
                <th>模型</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="model in localProfileModels(selectedProfile)" :key="model">
                <td class="mc-mono">{{ model }}</td>
                <td>
                  <span v-if="model === selectedProfile.model" class="mc-badge accent">默认</span>
                  <span v-else class="mc-badge">可切换</span>
                </td>
                <td>
                  <div class="mc-row">
                    <button
                      v-if="model !== selectedProfile.model"
                      type="button"
                      class="mc-btn"
                      @click="switchModel(selectedProfile, model)"
                    >
                      设为默认
                    </button>
                    <button
                      v-if="localProfileModels(selectedProfile).length > 1 && model !== selectedProfile.model"
                      type="button"
                      class="mc-btn ghost"
                      @click="removeModel(selectedProfile, model)"
                    >
                      移除
                    </button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>

          <details v-if="selectedProfile.baseUrl && remoteModels[selectedProfile.name]" class="remote-box">
            <summary>通道新模型（{{ newRemoteModels(selectedProfile).length }}）</summary>
            <p v-if="newRemoteModels(selectedProfile).length === 0" class="mc-meta">本地配置已覆盖通道的全部模型。</p>
            <div v-for="model in newRemoteModels(selectedProfile)" :key="model" class="remote-row">
              <span class="mc-mono">{{ model }}</span>
              <span class="mc-badge">未配置</span>
              <span class="mc-meta">点「编辑」后可以在表单里加入</span>
            </div>
          </details>
          <p v-else-if="!selectedProfile.baseUrl" class="mc-meta">内置通道不支持通道清单对比。</p>
        </section>
      </div>

      <section class="ollama-card" aria-label="本地 Ollama">
        <h3>本地 Ollama</h3>
        <form class="mc-row" @submit.prevent="probeOllama">
          <input v-model="ollamaUrl" class="mc-input mc-mono ollama-input" spellcheck="false" aria-label="Ollama 地址" />
          <button type="submit" class="mc-btn" :disabled="ollamaLoading">{{ ollamaLoading ? '探测中…' : '探测' }}</button>
        </form>
        <p v-if="ollamaState?.ok" class="mc-notice success" role="status">
          已连通（{{ ollamaState.models.length }} 个本地模型）：{{ ollamaState.models.join('、') }}
        </p>
        <p v-else-if="ollamaState" class="mc-notice danger" role="status">
          未连通{{ ollamaState.error ? `（${ollamaState.error}）` : '' }}。请确认 Ollama 已启动（`ollama serve`）。
        </p>
      </section>
    </template>

    <template v-else>
      <ProfilesSourceEditor @saved="loadProfiles" @notify="notify" />
      <SecretsEnvEditor
        :secrets="secrets"
        :loading="secretsLoading"
        @changed="onSecretsChanged"
        @refresh="loadSecrets"
        @notify="notify"
      />
    </template>
  </section>
</template>

<style scoped>
.model-config-panel {
  display: flex;
  flex-direction: column;
  gap: var(--human-space-section);
  font-family: var(--human-font-body);
  color: var(--human-text);
}
.panel-actions {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--human-space-related);
}
.view-switch {
  display: flex;
  gap: var(--human-space-compact-x);
}
.layout {
  display: flex;
  gap: var(--human-space-panel);
  min-height: 0;
}
.profile-list {
  width: 15rem;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: var(--human-space-compact-y);
}
.profile-item {
  display: flex;
  align-items: center;
  gap: var(--human-space-related);
  width: 100%;
  padding: var(--human-space-compact-y) var(--human-space-control-x);
  border: 0;
  border-radius: var(--human-radius-control);
  background: transparent;
  color: inherit;
  text-align: left;
  font: inherit;
  cursor: pointer;
}
.profile-item:hover {
  background: var(--human-surface-hover);
}
.profile-item:focus-visible {
  outline: 2px solid var(--human-accent);
  outline-offset: 0;
}
.profile-item.active {
  background: var(--human-surface);
  box-shadow: inset 0 0 0 1px var(--human-accent);
}
.create-item {
  border: 1px dashed var(--human-border);
}
.create-item.active {
  border: 0;
}
.profile-name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.star {
  color: var(--human-warning);
}
.dot {
  width: 8px;
  height: 8px;
  flex-shrink: 0;
  border-radius: var(--human-radius-pill);
  background: var(--human-surface-raised);
}
.dot.ok {
  background: var(--human-success);
}
.dot.fail {
  background: var(--human-danger);
}
.dot.testing {
  background: var(--human-warning);
  animation: pulse 1s infinite;
}
@keyframes pulse {
  50% {
    opacity: 0.35;
  }
}
.detail {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--human-space-related);
  padding: var(--human-space-card);
  border-radius: var(--human-radius-card);
  background: var(--human-surface);
}
.detail-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: var(--human-space-related);
  flex-wrap: wrap;
}
.detail-header h2 {
  margin: 0;
  display: flex;
  align-items: center;
  gap: var(--human-space-related);
  font-size: var(--human-text-lg);
}
.detail-actions {
  flex-shrink: 0;
}
.delete-box {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--human-space-compact-y);
}
.delete-box p {
  margin: 0;
}
.model-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--human-text-base);
}
.model-table th,
.model-table td {
  text-align: left;
  padding: var(--human-space-compact-y) var(--human-space-control-x);
  border-bottom: 1px solid var(--human-border);
}
.remote-box summary {
  cursor: pointer;
  color: var(--human-accent);
}
.remote-row {
  display: flex;
  align-items: center;
  gap: var(--human-space-related);
  padding: var(--human-space-compact-y) 0;
}
.ollama-card {
  display: flex;
  flex-direction: column;
  gap: var(--human-space-related);
  padding: var(--human-space-card);
  border-radius: var(--human-radius-card);
  background: var(--human-surface);
}
.ollama-card h3 {
  margin: 0;
  font-size: var(--human-text-base);
}
.ollama-input {
  max-width: 26rem;
}
@media (max-width: 760px) {
  .layout {
    flex-direction: column;
    flex: none;
  }
  .profile-list {
    width: auto;
  }
}
</style>
