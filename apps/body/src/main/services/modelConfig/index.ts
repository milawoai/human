/**
 * 模型配置服务（主进程）
 *
 * 可视化模型配置（human-48b）与模型配置页增强（human-33k）：渲染层经 IPC 调用这里，
 * 这里统一经 Neural HTTP 触发 backend 的 brain.language.* topic。本服务只做转发。
 * 密钥：读取类接口的响应只有摘要，密钥不出 backend；
 * setSecret 是唯一携带密钥明文的请求，这里只转发，不缓存、不记录。
 */
import type {
  ConnectionTestInput,
  ConnectionTestResult,
  IpcResult,
  ProfileDraft,
  ProfilesFileSnapshot,
  ProfilesValidation,
  SecretsSnapshot,
} from '@shared/modelConfig'
import { neuralTrigger } from '../neural/impl/neural-http'

const trigger = (kind: string, topic: string, payload?: unknown) =>
  neuralTrigger({ kind, topic, payload })

export const list = async () => trigger('query', 'brain.language.models.list', {})

export const switchModel = async (params: { profile: string; model?: string }) =>
  trigger('command', 'brain.language.model.switch', params)

export const remoteModels = async (params: { profile: string }) =>
  trigger('query', 'brain.language.providers.remote_models', params)

export const probe = async (params: { baseUrl: string; apiKeyEnv?: string }) =>
  trigger('command', 'brain.language.providers.probe', params)

export const validateAll = async () =>
  trigger('query', 'brain.language.models.validate', { strictEnv: false })

// ───────────── 模型配置页增强（human-33k）─────────────

export const readProfilesFile = async (): Promise<IpcResult<ProfilesFileSnapshot>> =>
  trigger('query', 'brain.language.profiles.read', {})

export const saveProfilesFile = async (params: {
  text: string
  revision: string
  dryRun?: boolean
}): Promise<IpcResult<ProfilesValidation>> =>
  trigger('command', 'brain.language.profiles.save', params)

export const upsertProfile = async (params: {
  name: string
  profile: ProfileDraft
  revision: string
}): Promise<IpcResult<{ name: string; profilesRevision: string; warnings: string[]; modelInit: { valid: boolean; error?: string } }>> =>
  trigger('command', 'brain.language.profiles.upsert', params)

export const deleteProfile = async (params: {
  name: string
  revision: string
  replacementDefault?: string
}): Promise<IpcResult<{ name: string; defaultProfile: string; profilesRevision: string }>> =>
  trigger('command', 'brain.language.profiles.delete', params)

export const readSecrets = async (): Promise<IpcResult<SecretsSnapshot>> =>
  trigger('query', 'brain.language.secrets.read', {})

export const setSecret = async (params: {
  name: string
  value: string
  revision: string
}): Promise<IpcResult<{ name: string; summary: string; revision: string; configWarning?: string }>> =>
  trigger('command', 'brain.language.secrets.set', params)

export const clearSecret = async (params: {
  name: string
  revision: string
  confirmReferences?: boolean
}): Promise<IpcResult<{ name: string; revision: string; configWarning?: string }>> =>
  trigger('command', 'brain.language.secrets.clear', params)

export const testConnection = async (params: ConnectionTestInput): Promise<IpcResult<ConnectionTestResult>> =>
  trigger('command', 'brain.language.providers.test', params)
