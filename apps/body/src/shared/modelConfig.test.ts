import assert from 'node:assert/strict'
import test from 'node:test'
// @ts-expect-error Node strip-types needs a .ts extension.
import {
  connectionTestMessage,
  diffLines,
  failureMessage,
  formatFileMode,
  formCapabilities,
  formIssues,
  formToProfile,
  localModels,
  profileToForm,
  secretStatusLabel,
  summarizeDiff,
  type ModelProfileItem,
  type SecretEntry,
} from './modelConfig.ts'

const profile = (overrides: Partial<ModelProfileItem> = {}): ModelProfileItem => ({
  name: 'alpha',
  provider: 'alpha',
  api: 'openai-completions',
  baseUrl: 'https://alpha.invalid/v1',
  apiKeyEnv: 'ALPHA_API_KEY',
  models: ['m-1', 'm-2'],
  defaultModel: 'm-1',
  reasoning: true,
  contextWindow: 8000,
  maxTokens: 1000,
  notes: 'note',
  kind: 'custom',
  secret: { state: 'set', source: 'secrets.env', summary: 'abcd…wxyz' },
  ...overrides,
})

test('line diff reports unchanged, added and removed lines in order', () => {
  assert.deepEqual(diffLines('a\nb\nc', 'a\nb\nc').map((line) => line.type), ['same', 'same', 'same'])
  assert.deepEqual(diffLines('a\nb\nc', 'a\nB\nc\nd'), [
    { type: 'same', text: 'a', line: 1 },
    { type: 'removed', text: 'b' },
    { type: 'added', text: 'B', line: 2 },
    { type: 'same', text: 'c', line: 3 },
    { type: 'added', text: 'd', line: 4 },
  ])
  assert.deepEqual(diffLines('a\nb', ''), [
    { type: 'removed', text: 'a' },
    { type: 'removed', text: 'b' },
    { type: 'added', text: '', line: 1 },
  ])
  assert.deepEqual(summarizeDiff(diffLines('a\nb\nc', 'a\nx\nc\nd')), { added: 2, removed: 1 })
  // 超过阈值时退化为整份替换，但仍然是正确的行数
  const large = Array.from({ length: 2100 }, (_, index) => `line ${index}`).join('\n')
  const replaced = diffLines(large, large.replace('line 5', 'changed'))
  assert.equal(replaced.filter((line) => line.type === 'removed').length, 2100)
  assert.equal(replaced.filter((line) => line.type === 'added').length, 2100)
})

test('form mapping keeps model parameters and supports the legacy single model', () => {
  const form = profileToForm(profile())
  assert.deepEqual(form.models, ['m-1', 'm-2'])
  assert.equal(form.defaultModel, 'm-1')
  assert.equal(form.contextWindow, '8000')
  assert.deepEqual(localModels({ model: 'legacy' }), ['legacy'])
  assert.equal(profileToForm(profile({ models: undefined, defaultModel: undefined, model: 'legacy' })).defaultModel, 'legacy')
})

test('form to draft sends only whitelisted fields and marks cleared numbers with null', () => {
  const capabilities = formCapabilities(profile())
  const draft = formToProfile(
    { ...profileToForm(profile()), name: 'ignored', contextWindow: '', maxTokens: ' 512 ' },
    capabilities,
  )
  assert.deepEqual(draft, {
    provider: 'alpha',
    api: 'openai-completions',
    baseUrl: 'https://alpha.invalid/v1',
    apiKeyEnv: 'ALPHA_API_KEY',
    models: ['m-1', 'm-2'],
    defaultModel: 'm-1',
    reasoning: true,
    contextWindow: null,
    maxTokens: 512,
    notes: 'note',
  })
  assert.equal('name' in draft, false)
  assert.equal('auth' in draft, false)
})

test('OAuth profiles keep their provider and connection settings out of the form', () => {
  const oauth = profile({ kind: 'oauth', provider: 'openai-codex', auth: { type: 'oauth', provider: 'openai-codex' } } as ModelProfileItem)
  const capabilities = formCapabilities(oauth)
  assert.deepEqual(capabilities, { connectionEditable: false, providerEditable: false })
  const draft = formToProfile({ ...profileToForm(oauth), provider: 'changed', baseUrl: 'https://changed.invalid' }, capabilities)
  assert.equal('provider' in draft, false)
  assert.equal('baseUrl' in draft, false)
  assert.equal('api' in draft, false)
  assert.equal(draft.models?.[0], 'm-1')
})

test('form issues catch what the backend would reject before sending', () => {
  const capabilities = formCapabilities(null)
  const base = { ...profileToForm(profile()), name: 'new-profile' }
  assert.deepEqual(formIssues(base, { isCreate: true, existingNames: ['alpha'], ...capabilities }), [])
  assert.ok(formIssues({ ...base, name: 'alpha' }, { isCreate: true, existingNames: ['alpha'], ...capabilities }).some((issue) => issue.includes('同名')))
  assert.ok(formIssues({ ...base, name: 'bad name!' }, { isCreate: true, existingNames: [], ...capabilities }).some((issue) => issue.includes('档案名')))
  assert.ok(formIssues({ ...base, baseUrl: 'ftp://x' }, { isCreate: true, existingNames: [], ...capabilities }).some((issue) => issue.includes('Base URL')))
  assert.ok(formIssues({ ...base, apiKeyEnv: 'lower' }, { isCreate: true, existingNames: [], ...capabilities }).some((issue) => issue.includes('密钥变量名')))
  assert.ok(formIssues({ ...base, models: [] }, { isCreate: true, existingNames: [], ...capabilities }).some((issue) => issue.includes('至少需要一个模型')))
  assert.ok(formIssues({ ...base, contextWindow: '1.5' }, { isCreate: true, existingNames: [], ...capabilities }).some((issue) => issue.includes('上下文窗口')))
  // 编辑已有档案时不检查档案名；OAuth 档案不检查 provider 与连接参数
  assert.deepEqual(formIssues({ ...base, name: '' }, { isCreate: false, existingNames: [], ...capabilities }), [])
  assert.deepEqual(
    formIssues({ ...base, provider: '', baseUrl: '' }, { isCreate: false, existingNames: [], connectionEditable: false, providerEditable: false }),
    [],
  )
})

test('connection test messages differ per category and never invent success', () => {
  assert.equal(connectionTestMessage({ ok: true, latencyMs: 312, textPreview: 'OK' }), '连通正常（312 ms，回复「OK」）')
  assert.equal(connectionTestMessage({ ok: true, latencyMs: 5 }), '连通正常（5 ms）')
  const auth = connectionTestMessage({ ok: false, latencyMs: 1, category: 'auth', error: 'HTTP 401' })
  assert.ok(auth.startsWith('鉴权失败') && auth.endsWith('（HTTP 401）'))
  assert.ok(connectionTestMessage({ ok: false, latencyMs: 1, category: 'model_or_url' }).startsWith('地址或模型有误'))
  assert.ok(connectionTestMessage({ ok: false, latencyMs: 1, category: 'network' }).startsWith('无法连接'))
  assert.ok(connectionTestMessage({ ok: false, latencyMs: 1 }).startsWith('测试未通过'))
})

test('failure messages surface the first validation issue with its position', () => {
  assert.equal(failureMessage({ success: false, code: 'CONFIG_CONFLICT', msg: 'profiles.json 在读取后被修改' }), 'profiles.json 在读取后被修改')
  assert.equal(
    failureMessage({ success: false, code: 'CONFIG_INVALID', msg: 'JSON 语法错误', data: { errors: [{ message: '缺逗号', line: 4, column: 1 }] } }),
    'JSON 语法错误：第 4 行第 1 列：缺逗号',
  )
  assert.equal(failureMessage({ success: false, code: 'CONFIG_INVALID', msg: '未通过校验', data: { errors: [{ message: 'provider 不能为空', profile: 'x' }] } }), '未通过校验：provider 不能为空')
  assert.equal(failureMessage({ success: false }), '操作失败')
})

test('status helpers describe files and secrets without plaintext', () => {
  assert.equal(formatFileMode(0o644), '0644')
  assert.equal(formatFileMode(0o600), '0600')
  assert.equal(secretStatusLabel(undefined, 'NEW_KEY'), '未设置（NEW_KEY）')
  assert.equal(secretStatusLabel(undefined, ''), '未配置密钥变量')
  const entry = { name: 'A', state: 'set', summary: 'abcd…wxyz', referencedBy: [] } as SecretEntry
  assert.equal(secretStatusLabel(entry, 'A'), '已设置（abcd…wxyz）')
  assert.equal(secretStatusLabel({ ...entry, source: 'process-env' }, 'A'), '已设置（abcd…wxyz），来自进程环境；修改 secrets.env 不生效')
  assert.equal(secretStatusLabel({ ...entry, state: 'empty', summary: undefined }, 'A'), '已存在，但值为空')
})
