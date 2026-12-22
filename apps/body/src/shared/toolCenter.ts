export interface DirectFieldMeta {
  label?: string
  description?: string
  placeholder?: string
  required?: boolean
  defaultValue?: string | number | boolean
  options?: string[]
  pathKind?: 'file' | 'directory'
  persist?: boolean
  sensitive?: boolean
}

export interface DirectTool {
  toolId: string
  version: string
  toolGroupId?: string
  toolGroupName?: string
  capability?: string
  category?: string
  risk?: string
  name: string
  description?: string
  inputs: Record<string, 'string' | 'number' | 'boolean'>
  inputMeta?: Record<string, DirectFieldMeta>
  outputs: Record<string, 'string' | 'number' | 'boolean'>
  cancellable: boolean
  planSupported?: boolean
}

export interface PluginSummary {
  id: string
  name: string
  enabled: boolean
  removable?: boolean
  loaded: boolean
  status: string
}

export interface DependencyCheck {
  id: string
  command: string
  required: boolean
  minVersion?: string
  resolvedPath?: string
  detectedVersion?: string
  status: 'ok' | 'missing' | 'outdated' | 'rejected' | 'unverified_probe' | 'error'
  ok: boolean
  message: string
  hintCommands?: { install?: string; upgrade?: string; uninstall?: string }
}

export interface PluginCapabilityInfo {
  name: string
  description?: string
  version?: string
  planEnabled: boolean
  audience?: string[]
  risk?: string
  pathFields?: string[]
}

export interface PluginDetail {
  grants?: CapabilityGrantRecord[]
  id: string
  name: string
  enabled: boolean
  removable?: boolean
  loaded: boolean
  status: string
  version: string
  origin?: string
  category?: string
  description?: string
  dependencies: Array<{ id: string; command: string; minVersion?: string; required: boolean }>
  capabilities: PluginCapabilityInfo[]
}

export interface GrantEntry {
  mode: 'allow' | 'ask' | 'deny'
  directory: string | null
  revision: string
}

export interface CapabilityGrantRecord {
  toolId: string
  version: string
  capability: string
  risk: string
  audience: string[]
  grants: Record<'user' | 'agent' | 'automation' | 'system', GrantEntry>
}

export interface PendingApproval {
  id: string
  toolId: string
  version: string
  capability: string
  caller: { principal: string; runId?: string; ruleId?: string; jobId?: string }
  session: string
  argsDigest: string
  directory: string | null
  params: Record<string, unknown>
}

export interface InvocationRecord {
  report?: { path?: string; detail?: string; output?: Record<string, string | number | boolean> }
  invocationId: string
  principal: 'user' | 'agent' | 'automation' | 'system'
  toolId: string
  capability: string
  sessionId: string
  runId: string | null
  ruleId: string | null
  toolCallId: string | null
  jobId: string | null
  stepId: string | null
  state: 'waiting' | 'running' | 'cancelling' | 'timing_out' | 'succeeded' | 'failed' | 'cancelled' | 'unknown'
  startedAt: number
  finishedAt: number | null
  completed: number | null
  total: number | null
  errorCode: string | null
  elapsedMs: number
  cancellable: boolean
}

export interface RuntimeStatusRecord {
  id?: string
  name?: string
  category?: string
  owned: {
    pid: number
    pgid: number
    startTime: string
    hostInstanceId: string
    verified: boolean
  } | null
  pending: string[]
  fenced: boolean
  paused: boolean
  loaded: boolean
  status: string
  resident?: boolean
  idleTtlMs?: number
  eventSourceActive: boolean
  ownership?: 'attached' | 'owned'
  calls: InvocationRecord[]
}

export interface ToolActivitySnapshot {
  invocations: InvocationRecord[]
  approvals: PendingApproval[]
  runtimes: RuntimeStatusRecord[]
}

export interface ToolPreset {
  name: string
  values: Record<string, string | number | boolean>
}

const SENSITIVE_KEY_RE =
  /token|secret|password|passwd|api[_-]?key|cookie|credential|authorization|private[_-]?key/i

export function isSensitiveField(key: string, meta?: DirectFieldMeta): boolean {
  return Boolean(meta?.sensitive) || SENSITIVE_KEY_RE.test(key)
}

export function canPersistField(key: string, meta?: DirectFieldMeta): boolean {
  return Boolean(meta?.persist) && !isSensitiveField(key, meta)
}

export function partitionToolFields(tool: DirectTool) {
  const entries = Object.entries(tool.inputs).map(([key, type]) => ({
    key,
    type,
    meta: tool.inputMeta?.[key],
    persistable: canPersistField(key, tool.inputMeta?.[key]),
    sensitive: isSensitiveField(key, tool.inputMeta?.[key]),
  }))
  return {
    allFields: entries,
    perRunFields: entries.filter(item => !item.persistable),
    persistFields: entries.filter(item => item.persistable),
  }
}

export function buildInitialToolValues(
  tool: DirectTool,
  savedPreferences?: Record<string, unknown> | null,
): Record<string, string | boolean> {
  const values: Record<string, string | boolean> = Object.create(null)
  for (const [key, type] of Object.entries(tool.inputs)) {
    const meta = tool.inputMeta?.[key]
    const persistable = canPersistField(key, meta)
    const remembered = persistable && savedPreferences && Object.hasOwn(savedPreferences, key)
      ? savedPreferences[key]
      : undefined
    const seed = remembered !== undefined ? remembered : meta?.defaultValue
    if (type === 'boolean') {
      values[key] = typeof seed === 'boolean' ? seed : false
    } else if (type === 'number') {
      values[key] = typeof seed === 'number' && Number.isFinite(seed) ? String(seed) : ''
    } else {
      values[key] = typeof seed === 'string' ? seed : meta?.options?.[0] && meta.required !== false && seed === undefined ? '' : ''
    }
  }
  return values
}

export function extractPersistablePreferences(
  tool: DirectTool,
  rawValues: Record<string, string | boolean>,
): Record<string, string | number | boolean> {
  const saved: Record<string, string | number | boolean> = {}
  for (const [key, type] of Object.entries(tool.inputs)) {
    const meta = tool.inputMeta?.[key]
    if (!canPersistField(key, meta)) continue
    const raw = rawValues[key]
    if (type === 'boolean') {
      if (typeof raw === 'boolean') saved[key] = raw
    } else if (type === 'number') {
      const trimmed = typeof raw === 'string' ? raw.trim() : ''
      if (trimmed && Number.isFinite(Number(trimmed))) saved[key] = Number(trimmed)
    } else if (typeof raw === 'string' && raw.trim()) {
      if (!meta?.options || meta.options.includes(raw)) saved[key] = raw
    }
  }
  return saved
}

export function validateDirectToolForm(
  tool: DirectTool,
  rawValues: Record<string, string | boolean>,
): { ok: true; inputs: Record<string, string | number | boolean> } | { ok: false; message: string } {
  const inputs: Record<string, string | number | boolean> = {}
  for (const [key, type] of Object.entries(tool.inputs)) {
    const meta = tool.inputMeta?.[key]
    const label = meta?.label || key
    const required = meta?.required !== false
    const raw = rawValues[key]
    if (type === 'boolean') {
      inputs[key] = Boolean(raw)
      continue
    }
    const text = typeof raw === 'string' ? raw : ''
    const trimmed = text.trim()
    if (!trimmed) {
      if (meta?.defaultValue !== undefined) {
        inputs[key] = meta.defaultValue
        continue
      }
      if (!required) continue
      return { ok: false, message: `请填写「${label}」` }
    }
    if (type === 'number') {
      const num = Number(trimmed)
      if (!Number.isFinite(num)) return { ok: false, message: `「${label}」必须是有效数字` }
      inputs[key] = num
      continue
    }
    if (meta?.options && !meta.options.includes(trimmed)) {
      return { ok: false, message: `请为「${label}」选择有效选项` }
    }
    if (tool.toolId === 'qwen3-mlx.tts.synthesize' && key === 'text' && trimmed.length > 2000) {
      return { ok: false, message: '合成文本最多支持 2000 个字符' }
    }
    inputs[key] = trimmed
  }
  return { ok: true, inputs }
}

const CATEGORY_LABELS: Record<string, string> = {
  tts: '语音与播报',
  speech: '语音与播报',
  audio: '音视频与媒体',
  video: '音视频与媒体',
  media: '音视频与媒体',
  ocr: '图像与识别',
  vision: '图像与识别',
  image: '图像与识别',
  file: '文件与文档',
  fs: '文件与文档',
  coding: '开发与终端',
  terminal: '开发与终端',
  router: '智能路由',
  general: '实用工具',
}

export function categoryLabel(category?: string): string {
  if (!category) return '实用工具'
  return CATEGORY_LABELS[category.toLowerCase()] ?? category
}

export function riskInfo(risk?: string): {
  label: string
  tone: 'neutral' | 'info' | 'warning' | 'danger'
  outboundHint?: string
} {
  switch (risk) {
    case 'public-read':
      return {
        label: '公开只读 / 网络读取',
        tone: 'info',
        outboundHint: '该工具可能访问目标公开网络地址，结果仅返回给当前调用方。',
      }
    case 'controlled-write':
      return {
        label: '受控目录写入',
        tone: 'warning',
        outboundHint: '仅允许在已存在的受控目录或普通文件上写入；Agent 使用必须绑定授权目录。',
      }
    case 'bulk-write':
      return {
        label: '批量修改 / 高副作用',
        tone: 'danger',
        outboundHint: '可能产生批量修改副作用，停止后已完成的操作不会自动回滚；Agent 调用每次均需人工确认。',
      }
    case 'private-read':
      return {
        label: '私密数据只读',
        tone: 'warning',
        outboundHint: '涉及本地私密数据，默认仅允许用户本人直接调用，禁止 Agent 与自动化规则访问。',
      }
    case 'internal':
      return {
        label: '系统内部专用',
        tone: 'neutral',
      }
    default:
      return {
        label: '常规能力（兼容声明）',
        tone: 'neutral',
      }
  }
}

export function principalLabel(principal: string): string {
  switch (principal) {
    case 'user':
      return '用户直调'
    case 'agent':
      return 'Agent 会话'
    case 'automation':
      return '自动化规则'
    case 'system':
      return '系统内部'
    default:
      return principal
  }
}

export function invocationStateLabel(state: string): string {
  switch (state) {
    case 'waiting':
      return '排队/待审'
    case 'running':
      return '执行中'
    case 'cancelling':
      return '停止中'
    case 'timing_out':
      return '超时停止中'
    case 'succeeded':
      return '已完成'
    case 'failed':
      return '失败'
    case 'cancelled':
      return '已停止'
    case 'unknown':
      return '待核对'
    default:
      return state
  }
}

export function originLabel(origin?: string): string {
  switch (origin) {
    case 'core':
      return '核心内置'
    case 'bundled':
      return '随仓插件'
    case 'installed':
      return '外部安装'
    case 'development':
      return '本地开发'
    default:
      return '内置提供方'
  }
}

export function describeRuntimeState(input: {
  enabled: boolean
  loaded: boolean
  status: string
  fenced?: boolean
  paused?: boolean
  ownership?: string
  resident?: boolean
  activeCallCount?: number
}): {
  expectedLabel: string
  actualLabel: string
  tone: 'neutral' | 'info' | 'success' | 'warning' | 'danger'
  detail: string
} {
  const expectedLabel = input.enabled ? '期望：已启用' : '期望：已禁用'
  if (input.fenced) {
    return {
      expectedLabel,
      actualLabel: '实际：隔离待核对',
      tone: 'danger',
      detail: '上次进程或外部副作用未确认退出，请核实后解除隔离',
    }
  }
  if (input.paused || input.status === 'stopped') {
    return {
      expectedLabel,
      actualLabel: '实际：已手动暂停',
      tone: 'warning',
      detail: '运行体已手动停止，重载配置或重启后端不会自动恢复',
    }
  }
  if (input.status === 'error') {
    return {
      expectedLabel,
      actualLabel: '实际：运行异常',
      tone: 'danger',
      detail: '运行体初始化或健康检测异常',
    }
  }
  if ((input.activeCallCount ?? 0) > 0 || input.status === 'running') {
    return {
      expectedLabel,
      actualLabel: `实际：使用中${input.activeCallCount ? `（${input.activeCallCount}）` : ''}`,
      tone: 'info',
      detail: '正在执行或排队处理工具调用',
    }
  }
  if (input.status === 'loading') {
    return {
      expectedLabel,
      actualLabel: '实际：按需加载中',
      tone: 'info',
      detail: '首次命中正在初始化运行体',
    }
  }
  if (input.status === 'releasing') {
    return {
      expectedLabel,
      actualLabel: '实际：空闲回收中',
      tone: 'info',
      detail: '正在释放运行体资源',
    }
  }
  if (input.loaded) {
    if (input.ownership === 'attached') {
      return {
        expectedLabel,
        actualLabel: '实际：外部服务已连接',
        tone: 'success',
        detail: '已连接外部自启服务；停止时仅断开连接，绝不终止外部进程',
      }
    }
    if (input.resident) {
      return {
        expectedLabel,
        actualLabel: '实际：常驻运行中',
        tone: 'success',
        detail: '常驻事件源或保活运行体在线',
      }
    }
    return {
      expectedLabel,
      actualLabel: '实际：空闲驻留中',
      tone: 'success',
      detail: '热运行体就绪，无调用超出空闲时限后自动回收',
    }
  }
  if (input.enabled) {
    return {
      expectedLabel,
      actualLabel: '实际：按需待命（0 占用）',
      tone: 'neutral',
      detail: '未加载插件代码与进程，首次调用时自动按需加载',
    }
  }
  return {
    expectedLabel,
    actualLabel: '实际：未启用',
    tone: 'neutral',
    detail: '已禁用，不消耗运行资源且不向调用方暴露',
  }
}

export function formatDurationMs(ms?: number | null): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '0s'
  if (ms < 1000) return `${Math.round(ms)}ms`
  const sec = ms / 1000
  if (sec < 60) return `${sec.toFixed(1)}s`
  const min = Math.floor(sec / 60)
  const rem = Math.round(sec % 60)
  return `${min}m ${rem}s`
}
