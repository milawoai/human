/**
 * 模型配置维护（human-33k）的 Body 侧类型与纯函数。
 *
 * 类型与 backend 的 ModelConfigAdminService、LlmService.testConnection 的响应一一对应。
 * 这里只有类型和纯函数，不放 IPC 调用；所有配置读写都经主进程转到 backend，Renderer 不直接碰文件。
 */

export type ApiValue = 'openai-completions' | 'responses' | 'chat-completions'

export const API_VALUES: readonly ApiValue[] = ['openai-completions', 'responses', 'chat-completions']

export const API_LABELS: Record<ApiValue, string> = {
  'openai-completions': 'openai-completions（OpenAI 兼容）',
  responses: 'responses（OpenAI Responses）',
  'chat-completions': 'chat-completions',
}

/** 档案类型：自定义通道（baseUrl + api）、pi-ai 内置目录、OAuth 凭据 */
export type ProfileKind = 'custom' | 'catalog' | 'oauth'

export interface ProfileSecretStatus {
  state: 'not_required' | 'missing' | 'set' | 'oauth'
  /** 值来自 secrets.env，还是被进程环境里的同名变量遮蔽 */
  source?: 'secrets.env' | 'process-env'
  /** 首尾摘要，绝不是明文 */
  summary?: string
}

/** brain.language.models.list 里的一项；除 kind 与 secret 外都是档案自身的非密钥字段 */
export interface ModelProfileItem {
  name: string
  provider: string
  /** 解析后生效的模型 */
  model?: string
  models?: string[]
  defaultModel?: string
  api?: ApiValue
  baseUrl?: string
  apiKeyEnv?: string
  reasoning?: boolean
  contextWindow?: number
  maxTokens?: number
  notes?: string
  kind: ProfileKind
  secret: ProfileSecretStatus
}

export interface ModelConfigList {
  defaultProfile: string
  /** profiles.json 的修订号；表单保存时带回，磁盘内容变了 backend 会拒绝 */
  profilesRevision: string
  profiles: ModelProfileItem[]
}

export interface ConfigIssue {
  message: string
  /** 从 1 开始；只对能取到位置的 JSON 语法错误有值 */
  line?: number
  column?: number
  /** 语义错误给档案名 */
  profile?: string
}

export interface ProfilesValidation {
  valid: boolean
  errors: ConfigIssue[]
  warnings: string[]
  /** 校验通过时将要写盘的文本 */
  formatted: string
  written?: boolean
  revision?: string
}

export interface ProfilesFileSnapshot {
  path: string
  /** 密钥样字段的值已替换成 [已隐藏] */
  text: string
  revision: string
  /** config.json 的 brain.profiles 里有、而 profiles.json 里没有的档案数 */
  configProfileCount: number
  /** 磁盘上的文件当前就不合法时非空 */
  errors: ConfigIssue[]
  warnings: string[]
}

export type SecretSource = 'secrets.env' | 'process-env'

export interface SecretEntry {
  name: string
  state: 'set' | 'empty'
  source?: SecretSource
  summary?: string
  /** apiKeyEnv 指向这个变量的档案 */
  referencedBy: string[]
}

export interface SecretsSnapshot {
  revision: string
  /** 文件权限的数字形式，例如 0o600 */
  mode: number
  entries: SecretEntry[]
  /** 后端不会加载的行号，从 1 开始 */
  ignoredLines: number[]
}

export type ConnectionErrorCategory = 'auth' | 'model_or_url' | 'network' | 'unknown'

export interface ConnectionTestResult {
  ok: boolean
  latencyMs: number
  stopReason?: 'stop' | 'length'
  /** 回复正文的前 40 个字符 */
  textPreview?: string
  category?: ConnectionErrorCategory
  /** 已脱敏 */
  error?: string
}

export interface ConnectionTestInput {
  profile?: string
  model?: string
  baseUrl?: string
  api?: ApiValue
  provider?: string
  apiKeyEnv?: string
  reasoning?: boolean
}

/** 表单可以提交的字段（白名单）。空字符串表示清除；数字字段传 null 表示删除。 */
export interface ProfileDraft {
  provider?: string
  api?: ApiValue | ''
  baseUrl?: string
  apiKeyEnv?: string
  models?: string[]
  defaultModel?: string
  reasoning?: boolean
  contextWindow?: number | null
  maxTokens?: number | null
  notes?: string
}

/** IPC 的统一响应 */
export interface IpcResult<T> {
  success: boolean
  msg?: string | null
  code?: string | null
  data?: T | null
}

export interface ProfileFormState {
  name: string
  provider: string
  api: ApiValue | ''
  baseUrl: string
  apiKeyEnv: string
  models: string[]
  defaultModel: string
  reasoning: boolean
  contextWindow: string
  maxTokens: string
  notes: string
}

export const PROFILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export const SECRET_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/

export function emptyProfileForm(): ProfileFormState {
  return {
    name: '',
    provider: '',
    api: 'openai-completions',
    baseUrl: '',
    apiKeyEnv: '',
    models: [],
    defaultModel: '',
    reasoning: false,
    contextWindow: '',
    maxTokens: '',
    notes: '',
  }
}

/** 档案里的模型列表；兼容只有单值 model 的旧写法 */
export function localModels(profile: Pick<ModelProfileItem, 'models' | 'model'>): string[] {
  if (Array.isArray(profile.models) && profile.models.length > 0) return profile.models
  return profile.model ? [profile.model] : []
}

/** 哪些字段可以在表单里改：OAuth 档案的 provider 与连接参数由登录流程管理 */
export function formCapabilities(profile: Pick<ModelProfileItem, 'kind'> | null): {
  connectionEditable: boolean
  providerEditable: boolean
} {
  if (!profile || profile.kind === 'custom' || profile.kind === 'catalog') {
    return { connectionEditable: true, providerEditable: true }
  }
  return { connectionEditable: false, providerEditable: false }
}

export function profileToForm(profile: ModelProfileItem): ProfileFormState {
  const models = localModels(profile)
  return {
    name: profile.name,
    provider: profile.provider ?? '',
    api: profile.api ?? '',
    baseUrl: profile.baseUrl ?? '',
    apiKeyEnv: profile.apiKeyEnv ?? '',
    models,
    defaultModel: profile.defaultModel ?? models[0] ?? '',
    reasoning: profile.reasoning ?? false,
    contextWindow: profile.contextWindow === undefined ? '' : String(profile.contextWindow),
    maxTokens: profile.maxTokens === undefined ? '' : String(profile.maxTokens),
    notes: profile.notes ?? '',
  }
}

export function formToProfile(
  form: ProfileFormState,
  capabilities: { connectionEditable: boolean; providerEditable: boolean },
): ProfileDraft {
  const optionalNumber = (value: string): number | null => {
    const trimmed = value.trim()
    return trimmed === '' ? null : Number(trimmed)
  }
  return {
    ...(capabilities.providerEditable ? { provider: form.provider.trim() } : {}),
    ...(capabilities.connectionEditable
      ? { api: form.api, baseUrl: form.baseUrl.trim() }
      : {}),
    apiKeyEnv: form.apiKeyEnv.trim(),
    models: form.models.map((model) => model.trim()).filter(Boolean),
    defaultModel: form.defaultModel.trim(),
    reasoning: form.reasoning,
    contextWindow: optionalNumber(form.contextWindow),
    maxTokens: optionalNumber(form.maxTokens),
    notes: form.notes,
  }
}

/** 保存前的轻量检查，只为尽早给出提示；完整校验在 backend */
export function formIssues(
  form: ProfileFormState,
  options: { isCreate: boolean; existingNames: string[] } & ReturnType<typeof formCapabilities>,
): string[] {
  const issues: string[] = []
  const name = form.name.trim()
  if (options.isCreate) {
    if (!PROFILE_NAME_PATTERN.test(name) || name === '.' || name === '..') {
      issues.push('档案名只允许字母、数字、"."、"_"、"-"，以字母或数字开头，最长 64 个字符')
    } else if (options.existingNames.includes(name)) {
      issues.push('已经有同名的档案')
    }
  }
  if (options.providerEditable && !form.provider.trim()) issues.push('provider ID 不能为空')
  if (options.connectionEditable) {
    if (!form.baseUrl.trim()) issues.push('Base URL 不能为空')
    else if (!/^https?:\/\/\S+$/.test(form.baseUrl.trim())) issues.push('Base URL 必须以 http:// 或 https:// 开头')
    if (!form.api) issues.push('请选择 API 协议')
  }
  if (form.apiKeyEnv.trim() && !SECRET_NAME_PATTERN.test(form.apiKeyEnv.trim())) {
    issues.push('密钥变量名只能包含大写字母、数字和下划线，以字母或下划线开头')
  }
  if (form.models.length === 0) issues.push('至少需要一个模型')
  if (!form.defaultModel) issues.push('请选择默认模型')
  const numbers: Array<[string, string]> = [
    ['上下文窗口', form.contextWindow],
    ['最大输出', form.maxTokens],
  ]
  for (const [label, value] of numbers) {
    if (value.trim() !== '' && (!Number.isInteger(Number(value)) || Number(value) <= 0)) {
      issues.push(`${label} 必须是正整数，留空表示沿用默认值`)
    }
  }
  return issues
}

export interface DiffLine {
  type: 'same' | 'added' | 'removed'
  text: string
  /** 新文本里的行号；删除的行没有 */
  line?: number
}

/**
 * 行级差异，用于源码保存前的预览。
 * profiles.json 通常只有几十行，直接用最长公共子序列；超出 400 万格时退化为「整份删除 + 整份新增」。
 */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split('\n')
  const b = after.split('\n')
  if (a.length * b.length > 4_000_000) {
    return [
      ...a.map((text) => ({ type: 'removed' as const, text })),
      ...b.map((text, index) => ({ type: 'added' as const, text, line: index + 1 })),
    ]
  }
  const n = a.length
  const m = b.length
  const table = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1])
    }
  }
  const result: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      result.push({ type: 'same', text: a[i], line: j + 1 })
      i += 1
      j += 1
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      result.push({ type: 'removed', text: a[i] })
      i += 1
    } else {
      result.push({ type: 'added', text: b[j], line: j + 1 })
      j += 1
    }
  }
  while (i < n) {
    result.push({ type: 'removed', text: a[i] })
    i += 1
  }
  while (j < m) {
    result.push({ type: 'added', text: b[j], line: j + 1 })
    j += 1
  }
  return result
}

export function summarizeDiff(lines: DiffLine[]): { added: number; removed: number } {
  return {
    added: lines.filter((line) => line.type === 'added').length,
    removed: lines.filter((line) => line.type === 'removed').length,
  }
}

/** 把连通测试的结果映射成一句提示。四个类别的说法不同，原始错误文本（已脱敏）附在后面。 */
export function connectionTestMessage(result: ConnectionTestResult): string {
  if (result.ok) {
    const preview = result.textPreview ? `，回复「${result.textPreview}」` : ''
    return `连通正常（${result.latencyMs} ms${preview}）`
  }
  const reasons: Record<ConnectionErrorCategory, string> = {
    auth: '鉴权失败：请检查密钥变量是否已设置、密钥是否有效',
    model_or_url: '地址或模型有误：请检查 Base URL、API 协议与模型 ID',
    network: '无法连接：请检查地址、网络或代理',
    unknown: '测试未通过',
  }
  const detail = result.error ? `（${result.error}）` : ''
  return `${reasons[result.category ?? 'unknown']}${detail}`
}

/** 把 backend 的失败响应压成一句给用户看的话 */
export function failureMessage(result: IpcResult<unknown>): string {
  const message = result.msg || '操作失败'
  if (result.code === 'CONFIG_INVALID') {
    const first = (result.data as { errors?: ConfigIssue[] } | null | undefined)?.errors?.[0]
    if (first) {
      const position = first.line ? `第 ${first.line} 行第 ${first.column} 列：` : ''
      return `${message}：${position}${first.message}`
    }
  }
  return message
}

/** 文件权限的八进制写法，例如 0o644 显示为 0644 */
export function formatFileMode(mode: number): string {
  return `0${(mode & 0o777).toString(8)}`
}

/** 密钥变量状态的一句话说明；不会包含明文 */
export function secretStatusLabel(entry: SecretEntry | undefined, name: string): string {
  if (!entry) return name ? `未设置（${name}）` : '未配置密钥变量'
  if (entry.state === 'empty') return '已存在，但值为空'
  if (entry.source === 'process-env') return `已设置（${entry.summary}），来自进程环境；修改 secrets.env 不生效`
  return `已设置（${entry.summary}）`
}
