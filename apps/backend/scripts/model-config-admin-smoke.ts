/**
 * 模型配置维护冒烟（human-33k）。
 *
 * - 用临时 HOME 隔离真实配置，不读写 ~/.ai_secretary。
 * - 不访问网络：连通测试用假的 models.complete，probe 用假的 fetch。
 * - 最后一段（cortex 接线）用动态 import。cortex 依赖的模块多，放在最后可以让前面各组的结果先落盘。
 *
 * 运行：yarn workspace backend verify:model-config-admin
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { TOPIC } from 'neural-topics';
import { NeuralCoreService } from '../src/neural/neural-core/neural-core.service';
import { NeuralHttpService } from '../src/neural/neural-http/neural-http.service';
import { LlmService } from '../src/brain/language-center/llm.service';
import { ModelConfigService } from '../src/brain/language-center/model-config.service';
import { ProviderAuthService } from '../src/brain/language-center/provider-auth.service';
import {
  ModelConfigAdminError,
  ModelConfigAdminService,
  isSecretLikeKey,
  jsonSyntaxIssue,
  maskSecretLikeValues,
} from '../src/brain/language-center/model-config-admin.service';
import { ModelConfigAdminHandler } from '../src/brain/language-center/model-config-admin.handler';
import {
  CONNECTION_TEST_MAX_TOKENS,
  CONNECTION_TEST_PROMPT,
  CONNECTION_TEST_PROVIDER,
  classifyConnectionError,
} from '../src/brain/language-center/connection-test';
import { fileRevision, writeFileAtomic } from '../src/brain/language-center/config-files';
import {
  formatSecretsEnvValue,
  parseSecretsEnv,
  summarizeSecret,
} from '../src/brain/language-center/secrets-env';

const SECRET = 'sk-live-0123456789abcdefSECRETVALUE';
const SECRET_VARIABLES = [
  'ALPHA_API_KEY',
  'SHARED_API_KEY',
  'BETA_API_KEY',
  'REAL_ENV_KEY',
  'OTHER_API_KEY',
  'GAMMA_API_KEY',
  'NEW_API_KEY',
  'QUOTED_KEY',
];

const PROFILES = {
  version: 1,
  profiles: {
    alpha: {
      provider: 'alpha',
      api: 'openai-completions',
      baseUrl: 'https://alpha.invalid/v1',
      apiKeyEnv: 'ALPHA_API_KEY',
      models: ['m-1', 'm-2'],
      defaultModel: 'm-1',
    },
    'alpha-second': {
      provider: 'alpha',
      api: 'openai-completions',
      baseUrl: 'https://alpha.invalid/v1',
      apiKeyEnv: 'SHARED_API_KEY',
      models: ['m-1'],
      defaultModel: 'm-1',
    },
    beta: {
      provider: 'beta',
      api: 'openai-completions',
      baseUrl: 'https://beta.invalid/v1',
      apiKeyEnv: 'BETA_API_KEY',
      models: ['b-1'],
      defaultModel: 'b-1',
    },
  },
};

const SECRETS_TEXT = [
  '# 私有密钥，只给模型档案用',
  `ALPHA_API_KEY=${SECRET}`,
  'SHARED_API_KEY=shared-key-0123456789abcd',
  '',
  'BETA_API_KEY=',
  'REAL_ENV_KEY=from-file-00000000',
  'OTHER_API_KEY=other-key-0123456789',
  'export BROKEN=ignored',
  'lower=ignored',
  '',
].join('\n');

const readJson = (file: string): any => JSON.parse(fs.readFileSync(file, 'utf-8'));
const readText = (file: string): string => fs.readFileSync(file, 'utf-8');
const adminError = (code: string) => (error: unknown) =>
  error instanceof ModelConfigAdminError && error.code === code;
const temporaryFiles = (directory: string): string[] =>
  fs.readdirSync(directory).filter((name) => name.endsWith('.tmp'));

async function main(): Promise<void> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'model-config-admin-'));
  const directory = path.join(home, '.ai_secretary');
  const configPath = path.join(directory, 'config.json');
  const profilesPath = path.join(directory, 'profiles.json');
  const secretsPath = path.join(directory, 'secrets.env');
  process.env.HOME = home;
  for (const name of SECRET_VARIABLES) delete process.env[name];
  process.env.REAL_ENV_KEY = 'from-real-env';

  try {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({ version: 1, brain: { defaultProfile: 'alpha' } }, null, 2));
    fs.writeFileSync(profilesPath, JSON.stringify(PROFILES, null, 2));
    fs.writeFileSync(secretsPath, SECRETS_TEXT);

    secretsEnvCases();
    console.log('PASS: secrets.env parse and format round-trip');

    fileCases(home);
    console.log('PASS: file revision and atomic write');

    const config = new ModelConfigService();
    const llm = new LlmService(config, new ProviderAuthService());
    const admin = new ModelConfigAdminService(config, llm);

    secretsReloadCases(config, secretsPath);
    console.log('PASS: secrets reload keeps real environment precedence');

    await connectionCases(llm);
    console.log('PASS: connection test request shape and error categories');

    secretsAdminCases(config, admin, directory, secretsPath);
    console.log('PASS: secrets read/set/clear, references, 0600, no plaintext in responses');

    await profilesCases(config, admin, configPath, profilesPath, secretsPath);
    console.log('PASS: profiles upsert/validate/save/delete, conflict, rollback, masking');

    await handlerCases(admin, profilesPath);
    console.log('PASS: admin handler registers 7 topics and dispatches with payload checks');

    await dependencyInjectionCases();
    console.log('PASS: model config admin providers assemble through Nest dependency injection');

    await cortexCases(config, llm);
    console.log('PASS: cortex wires providers.test, probe apiKeyEnv and models.list additions');

    console.log('model-config-admin-smoke: OK');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

// ───────────── secrets.env 纯函数 ─────────────

function secretsEnvCases(): void {
  const parsed = parseSecretsEnv(
    ['# comment', '', 'A=1', 'export B=2', 'lower=3', 'A=4', 'Q="quoted value"', "S='single'", 'E=', 'NOEQ'].join('\n'),
  );
  assert.deepEqual([...parsed.entries], [['A', '1'], ['Q', 'quoted value'], ['S', 'single'], ['E', '']]);
  assert.deepEqual(parsed.ignoredLines, [4, 5, 6, 10]);

  const values = [
    'plain-0123456789',
    ' leading',
    'trailing ',
    '"already-quoted"',
    "'single-quoted'",
    '"',
    'a b',
    'a#b',
    'a=b',
  ];
  for (const value of values) {
    const roundTrip = parseSecretsEnv(`K=${formatSecretsEnvValue(value)}`).entries.get('K');
    assert.equal(roundTrip, value, `round trip failed for ${JSON.stringify(value)}`);
  }

  assert.equal(summarizeSecret('short'), '••••');
  assert.equal(summarizeSecret('0123456789abcdef'), '0123…cdef');
}

// ───────────── 修订号与原子写 ─────────────

function fileCases(work: string): void {
  const file = path.join(work, 'a.json');
  assert.equal(fileRevision(file), 'empty');
  writeFileAtomic(file, 'one\n');
  const first = fileRevision(file);
  assert.equal(fileRevision(file), first);
  writeFileAtomic(file, 'two\n');
  assert.notEqual(fileRevision(file), first);

  // 目标是一个非空目录时 rename 失败：抛错、原内容不变、不留临时文件
  const target = path.join(work, 'target-dir');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'keep.txt'), 'x');
  assert.throws(() => writeFileAtomic(target, 'data\n'));
  assert.equal(readText(path.join(target, 'keep.txt')), 'x');
  assert.deepEqual(temporaryFiles(work), []);

  const secretFile = path.join(work, 's.env');
  writeFileAtomic(secretFile, 'A=1\n', 0o600);
  if (process.platform !== 'win32') assert.equal(fs.statSync(secretFile).mode & 0o777, 0o600);
}

// ───────────── 加载与重载 ─────────────

function secretsReloadCases(config: ModelConfigService, secretsPath: string): void {
  const writeSecrets = (text: string) => fs.writeFileSync(secretsPath, text);

  config.getConfig({ forceReload: true, strictEnv: true });
  assert.equal(process.env.ALPHA_API_KEY, SECRET);
  assert.equal(process.env.SHARED_API_KEY, 'shared-key-0123456789abcd');
  assert.equal(process.env.BETA_API_KEY, '');
  // 进程环境优先于文件
  assert.equal(process.env.REAL_ENV_KEY, 'from-real-env');
  assert.equal(config.getSecretSource('ALPHA_API_KEY'), 'secrets.env');
  assert.equal(config.getSecretSource('REAL_ENV_KEY'), 'process-env');

  assert.deepEqual(
    config.describeProfile({ provider: 'alpha', api: 'openai-completions', baseUrl: 'https://a.invalid', apiKeyEnv: 'ALPHA_API_KEY', models: ['m'] }),
    { kind: 'custom', secret: { state: 'set', source: 'secrets.env', summary: summarizeSecret(SECRET) } },
  );
  assert.deepEqual(config.describeProfile({ provider: 'kimi', models: ['k'] }), { kind: 'catalog', secret: { state: 'not_required' } });
  assert.deepEqual(
    config.describeProfile({ provider: 'openai-codex', models: ['k'], auth: { type: 'oauth', provider: 'x' } }),
    { kind: 'oauth', secret: { state: 'oauth' } },
  );
  assert.equal(config.describeProfile({ provider: 'p', models: ['m'], apiKeyEnv: 'NOT_SET_ANYWHERE' }).secret.state, 'missing');
  assert.equal(config.describeProfile({ provider: 'p', models: ['m'], apiKeyEnv: 'REAL_ENV_KEY' }).secret.source, 'process-env');

  // 外部修改了文件：重载后新值生效
  writeSecrets(SECRETS_TEXT.replace(`ALPHA_API_KEY=${SECRET}`, `ALPHA_API_KEY=${SECRET}-r2`));
  config.reloadSecretsEnv();
  assert.equal(process.env.ALPHA_API_KEY, `${SECRET}-r2`);

  // 外部删除了变量：重载后从环境移除
  writeSecrets(SECRETS_TEXT.replace(`ALPHA_API_KEY=${SECRET}\n`, ''));
  config.reloadSecretsEnv();
  assert.equal(process.env.ALPHA_API_KEY, undefined);

  // 被其它代码改写的变量不再接管，即使文件之后又变了
  writeSecrets(SECRETS_TEXT);
  config.reloadSecretsEnv();
  assert.equal(process.env.ALPHA_API_KEY, SECRET);
  process.env.OTHER_API_KEY = 'set-by-other-code';
  writeSecrets(SECRETS_TEXT.replace('OTHER_API_KEY=other-key-0123456789', 'OTHER_API_KEY=changed-in-file'));
  config.reloadSecretsEnv();
  assert.equal(process.env.OTHER_API_KEY, 'set-by-other-code');

  // 回到初始状态：文件放回原文，被接管的变量重新从文件加载，真实环境变量始终没被覆盖
  writeSecrets(SECRETS_TEXT);
  delete process.env.OTHER_API_KEY;
  config.reloadSecretsEnv();
  assert.equal(process.env.OTHER_API_KEY, 'other-key-0123456789');
  assert.equal(process.env.REAL_ENV_KEY, 'from-real-env');
}

// ───────────── 连通测试 ─────────────

async function connectionCases(llm: LlmService): Promise<void> {
  const gammaKey = 'gamma-key-0123456789abcd';
  process.env.GAMMA_API_KEY = gammaKey;
  const calls: Array<{ model: any; context: any; options: any }> = [];
  let outcome: any = { stopReason: 'stop', content: [{ type: 'text', text: 'OK' }] };
  (llm as any).getModels = async () => ({
    complete: async (model: any, context: any, options: any) => {
      calls.push({ model, context, options });
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  });

  // 未保存的表单值：与生产同一段模型构造代码，密钥按变量名取
  const unsaved = await llm.testConnection({
    baseUrl: 'https://gamma.invalid/v1',
    api: 'openai-completions',
    model: 'g-1',
    apiKeyEnv: 'GAMMA_API_KEY',
    reasoning: true,
  });
  assert.equal(unsaved.ok, true);
  assert.equal(unsaved.textPreview, 'OK');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model.id, 'g-1');
  assert.equal(calls[0].model.baseUrl, 'https://gamma.invalid/v1');
  assert.equal(calls[0].model.api, 'openai-completions');
  assert.equal(calls[0].model.provider, CONNECTION_TEST_PROVIDER);
  assert.equal(calls[0].model.reasoning, true);
  assert.equal(calls[0].context.messages[0].content, CONNECTION_TEST_PROMPT);
  assert.equal(calls[0].context.systemPrompt, undefined);
  assert.equal(calls[0].options.maxTokens, CONNECTION_TEST_MAX_TOKENS);
  assert.equal(calls[0].options.apiKey, gammaKey);

  // 密钥变量没有设置：不发请求
  const missing = await llm.testConnection({ baseUrl: 'https://gamma.invalid/v1', api: 'openai-completions', model: 'g-1', apiKeyEnv: 'NOT_SET_ANYWHERE' });
  assert.equal(missing.ok, false);
  assert.equal(missing.category, 'auth');
  assert.equal(calls.length, 1);

  // 已保存的档案；指定模型时替换模型 id
  const saved = await llm.testConnection({ profile: 'alpha', model: 'm-9' });
  assert.equal(saved.ok, true);
  assert.equal(calls[1].model.id, 'm-9');
  assert.equal(calls[1].options.apiKey, SECRET);

  // 通道报错：归类并脱敏
  outcome = { stopReason: 'error', content: [], errorMessage: `401: invalid key ${SECRET}` };
  const unauthorized = await llm.testConnection({ profile: 'alpha' });
  assert.equal(unauthorized.ok, false);
  assert.equal(unauthorized.category, 'auth');
  assert.equal(unauthorized.error, '401: invalid key [REDACTED]');

  outcome = new Error('fetch failed');
  assert.equal((await llm.testConnection({ profile: 'alpha' })).category, 'network');

  outcome = { stopReason: 'aborted', content: [] };
  assert.equal((await llm.testConnection({ profile: 'alpha' })).category, 'network');

  // 推理模型把额度用在思考上、正文为空：仍然算成功
  outcome = { stopReason: 'length', content: [{ type: 'thinking', thinking: '...' }] };
  const thinking = await llm.testConnection({ profile: 'alpha' });
  assert.equal(thinking.ok, true);
  assert.equal(thinking.stopReason, 'length');
  assert.equal(thinking.textPreview, undefined);

  assert.equal(classifyConnectionError('404: {"error":"Model Not Exist"}'), 'model_or_url');
  assert.equal(classifyConnectionError('HTTP 429'), 'unknown');
  assert.equal(classifyConnectionError('getaddrinfo ENOTFOUND host.invalid'), 'network');
  assert.equal(classifyConnectionError('403 Forbidden'), 'auth');
}

// ───────────── 密钥读写 ─────────────

function secretsAdminCases(
  config: ModelConfigService,
  admin: ModelConfigAdminService,
  directory: string,
  secretsPath: string,
): void {
  const first = admin.readSecrets();
  assert.deepEqual(first.entries.map((entry) => entry.name), ['ALPHA_API_KEY', 'SHARED_API_KEY', 'BETA_API_KEY', 'REAL_ENV_KEY', 'OTHER_API_KEY']);
  assert.deepEqual(first.entries[0], {
    name: 'ALPHA_API_KEY',
    state: 'set',
    source: 'secrets.env',
    summary: summarizeSecret(SECRET),
    referencedBy: ['alpha'],
  });
  assert.deepEqual(first.entries[1].referencedBy, ['alpha-second']);
  assert.equal(first.entries[2].state, 'empty');
  assert.deepEqual(first.entries[2].referencedBy, ['beta']);
  assert.equal(first.entries[3].source, 'process-env');
  assert.deepEqual(first.ignoredLines, [8, 9]);
  assert.ok(!JSON.stringify(first).includes(SECRET));

  // 新增变量：值两端空白被去掉，文件以换行结尾，注释保留，权限收敛为 0600
  const added = admin.setSecret({ name: 'NEW_API_KEY', value: '  new-key-value-0123456789  ', revision: first.revision });
  assert.equal(process.env.NEW_API_KEY, 'new-key-value-0123456789');
  assert.equal(added.configWarning, undefined);
  let text = readText(secretsPath);
  assert.ok(text.endsWith('NEW_API_KEY=new-key-value-0123456789\n'));
  assert.ok(text.includes('# 私有密钥'));
  if (process.platform !== 'win32') assert.equal(fs.statSync(secretsPath).mode & 0o777, 0o600);

  // 替换已有变量：只有那一行变化
  const linesBefore = text.split('\n');
  admin.setSecret({ name: 'ALPHA_API_KEY', value: `${SECRET}-v2`, revision: config.getSecretsRevision() });
  const linesAfter = readText(secretsPath).split('\n');
  assert.equal(linesAfter.length, linesBefore.length);
  assert.deepEqual(
    linesAfter.flatMap((line, index) => (line === linesBefore[index] ? [] : [index])),
    [1],
  );
  assert.equal(linesAfter[1], `ALPHA_API_KEY=${SECRET}-v2`);
  assert.equal(process.env.ALPHA_API_KEY, `${SECRET}-v2`);

  // 值本身带一对引号时再包一层，读回不变；首尾空白在写入前已去掉
  admin.setSecret({ name: 'QUOTED_KEY', value: '"already quoted"', revision: config.getSecretsRevision() });
  assert.ok(readText(secretsPath).includes('QUOTED_KEY=""already quoted""'));
  assert.equal(process.env.QUOTED_KEY, '"already quoted"');

  assert.throws(() => admin.setSecret({ name: 'X_KEY', value: 'v', revision: 'stale' }), adminError('CONFIG_CONFLICT'));
  assert.throws(() => admin.setSecret({ name: 'bad-name', value: 'v', revision: 'r' }), adminError('SECRET_INVALID_NAME'));
  assert.throws(() => admin.setSecret({ name: 'X_KEY', value: '   ', revision: 'r' }), adminError('SECRET_INVALID_VALUE'));
  assert.throws(() => admin.setSecret({ name: 'X_KEY', value: 'a\nb', revision: 'r' }), adminError('SECRET_INVALID_VALUE'));

  // 被档案引用的变量：不确认就拒绝，磁盘不变
  const beforeClear = readText(secretsPath);
  assert.throws(
    () => admin.clearSecret({ name: 'SHARED_API_KEY', revision: config.getSecretsRevision() }),
    (error: unknown) =>
      adminError('SECRET_REFERENCED')(error) &&
      JSON.stringify((error as ModelConfigAdminError).data?.profiles) === JSON.stringify(['alpha-second']),
  );
  assert.equal(readText(secretsPath), beforeClear);

  // 确认后删除：只删那一行，注释与空行保留
  admin.clearSecret({ name: 'SHARED_API_KEY', revision: config.getSecretsRevision(), confirmReferences: true });
  text = readText(secretsPath);
  assert.ok(!text.includes('SHARED_API_KEY'));
  assert.ok(text.includes('# 私有密钥'));
  assert.ok(text.includes('\n\n'));
  assert.equal(process.env.SHARED_API_KEY, undefined);
  // 后面的用例还要用它：重新加回来（追加在文件末尾）
  admin.setSecret({ name: 'SHARED_API_KEY', value: 'shared-key-0123456789abcd', revision: config.getSecretsRevision() });
  assert.equal(process.env.SHARED_API_KEY, 'shared-key-0123456789abcd');

  assert.throws(() => admin.clearSecret({ name: 'NOPE_KEY', revision: config.getSecretsRevision() }), adminError('NOT_FOUND'));

  // 清掉默认档案的密钥：用户已显式确认，不回滚，但带回提醒
  const cleared = admin.clearSecret({ name: 'ALPHA_API_KEY', revision: config.getSecretsRevision(), confirmReferences: true });
  assert.ok(cleared.configWarning?.includes('ALPHA_API_KEY'));

  const restored = admin.setSecret({ name: 'ALPHA_API_KEY', value: SECRET, revision: config.getSecretsRevision() });
  assert.equal(restored.configWarning, undefined);
  assert.equal(process.env.ALPHA_API_KEY, SECRET);

  if (process.platform !== 'win32') assert.equal(fs.statSync(secretsPath).mode & 0o777, 0o600);
  assert.deepEqual(temporaryFiles(directory), []);
}

// ───────────── 档案读写 ─────────────

async function profilesCases(
  config: ModelConfigService,
  admin: ModelConfigAdminService,
  configPath: string,
  profilesPath: string,
  secretsPath: string,
): Promise<void> {
  const initial = admin.readProfilesFile();
  assert.deepEqual(initial.errors, []);
  assert.equal(initial.configProfileCount, 0);
  assert.equal(initial.text, JSON.stringify(PROFILES, null, 2));

  // 新增档案：模型去空白去重，baseUrl 去掉末尾斜杠
  const created = await admin.upsertProfile({
    name: 'gamma',
    profile: {
      provider: 'gamma',
      api: 'openai-completions',
      baseUrl: 'https://gamma.invalid/v1/',
      apiKeyEnv: 'GAMMA_API_KEY',
      models: [' g-1 ', 'g-2', 'g-1'],
      defaultModel: 'g-1',
      reasoning: true,
      contextWindow: 8000,
      maxTokens: 1000,
    },
    revision: initial.revision,
  });
  assert.equal(created.modelInit.valid, true);
  assert.notEqual(created.profilesRevision, initial.revision);
  const stored = readJson(profilesPath).profiles.gamma;
  assert.deepEqual(stored.models, ['g-1', 'g-2']);
  assert.equal(stored.baseUrl, 'https://gamma.invalid/v1');
  // 写盘后缓存已失效：下一次解析就能看到新档案
  assert.ok(config.listProfiles({ strictEnv: false }).some((profile) => profile.name === 'gamma'));

  // 旧修订号：冲突，不写
  await assert.rejects(
    () => admin.upsertProfile({ name: 'gamma', profile: { notes: 'x' }, revision: initial.revision }),
    adminError('CONFIG_CONFLICT'),
  );

  // 编辑已有档案：表单没管的字段原样保留，旧的单值 model 被删除
  fs.writeFileSync(
    profilesPath,
    JSON.stringify(
      { version: 1, profiles: { ...PROFILES.profiles, alpha: { ...PROFILES.profiles.alpha, model: 'legacy-model', extra: { nested: true } } } },
      null,
      2,
    ),
  );
  config.invalidate();
  await admin.upsertProfile({
    name: 'alpha',
    profile: { models: ['m-1', 'm-3'], defaultModel: 'm-3' },
    revision: config.getProfilesRevision(),
  });
  const alpha = readJson(profilesPath).profiles.alpha;
  assert.deepEqual(alpha.models, ['m-1', 'm-3']);
  assert.equal(alpha.defaultModel, 'm-3');
  assert.equal('model' in alpha, false);
  assert.deepEqual(alpha.extra, { nested: true });
  assert.equal(alpha.apiKeyEnv, 'ALPHA_API_KEY');
  assert.equal(config.getProfile('alpha', { strictEnv: false }).profile.model, 'm-3');

  // 清空 baseUrl 与 api：变成内置通道
  await admin.upsertProfile({ name: 'beta', profile: { baseUrl: '', api: '' }, revision: config.getProfilesRevision() });
  const beta = readJson(profilesPath).profiles.beta;
  assert.equal('baseUrl' in beta, false);
  assert.equal('api' in beta, false);

  // 校验失败：返回明细，磁盘不变
  const beforeInvalid = readText(profilesPath);
  await assert.rejects(
    () =>
      admin.upsertProfile({
        name: 'delta',
        profile: { provider: 'delta', baseUrl: 'https://delta.invalid', models: ['d'] },
        revision: config.getProfilesRevision(),
      }),
    (error: unknown) =>
      adminError('CONFIG_INVALID')(error) &&
      JSON.stringify((error as ModelConfigAdminError).data?.errors).includes('baseUrl 与 api'),
  );
  // 默认档案的密钥变量没有设置：严格校验拦下，避免写完后后端加载失败
  await assert.rejects(
    () => admin.upsertProfile({ name: 'alpha', profile: { apiKeyEnv: 'NOT_SET_ANYWHERE' }, revision: config.getProfilesRevision() }),
    (error: unknown) =>
      adminError('CONFIG_INVALID')(error) &&
      JSON.stringify((error as ModelConfigAdminError).data?.errors).includes('NOT_SET_ANYWHERE'),
  );
  // 表单不支持的字段，包括密钥样字段
  await assert.rejects(
    () => admin.upsertProfile({ name: 'alpha', profile: { apiKey: 'x' } as never, revision: config.getProfilesRevision() }),
    (error: unknown) => adminError('CONFIG_INVALID')(error) && (error as Error).message.includes('不支持的字段'),
  );
  await assert.rejects(
    () => admin.upsertProfile({ name: 'bad name!', profile: { notes: 'x' }, revision: config.getProfilesRevision() }),
    adminError('CONFIG_INVALID'),
  );
  assert.equal(readText(profilesPath), beforeInvalid);

  // 源码校验：语法错误带行列；语义错误带档案名
  const syntax = admin.validateProfilesText({ text: '{\n  "version": 1,\n  "profiles": {},\n}' });
  assert.equal(syntax.valid, false);
  assert.equal(syntax.errors[0].line, 4);
  assert.equal(syntax.errors[0].column, 1);
  const semantic = admin.validateProfilesText({ text: JSON.stringify({ version: 1, profiles: { x: { provider: '' } } }) });
  assert.equal(semantic.valid, false);
  assert.ok(semantic.errors.some((issue) => issue.profile === 'x' && issue.message.includes('provider')));
  const dangling = admin.validateProfilesText({ text: '{"version": 1, "profiles": {"a": 1}}' });
  assert.equal(dangling.valid, false);
  assert.ok(dangling.errors.some((issue) => issue.profile === undefined && issue.message.includes('alpha')));

  // jsonSyntaxIssue：带位置的给行列；带文件片段的只保留摘要，不回显片段
  const positioned = "Expected ',' or '}' after property value in JSON at position 8 (line 1 column 9)";
  assert.deepEqual(jsonSyntaxIssue(positioned, '{"a": 1,}'), {
    message: `JSON 语法错误：${positioned}`,
    line: 1,
    column: 9,
  });
  const snippet = jsonSyntaxIssue('Unexpected token \'}\', "...SECRET..." is not valid JSON', '{}');
  assert.deepEqual(Object.keys(snippet), ['message']);
  assert.equal(snippet.message, "JSON 语法错误：Unexpected token '}'");

  // 密钥样字段：读取时隐藏，保存时拒绝
  assert.equal(isSecretLikeKey('apiKey'), true);
  assert.equal(isSecretLikeKey('OPENROUTER_KEY'), true);
  assert.equal(isSecretLikeKey('apiKeyEnv'), false);
  assert.equal(isSecretLikeKey('notes'), false);
  const leaky = { version: 1, profiles: { ...PROFILES.profiles, leak: { provider: 'leak', api: 'openai-completions', baseUrl: 'https://leak.invalid', apiKey: 'sk-leak-000000000000', models: ['x'] } } };
  const maskedRaw = maskSecretLikeValues(`{\n  "apiKeyEnv": "A",  "apiKey": "sk-leak-000000000000"\n}`);
  assert.equal(maskedRaw.text, `{\n  "apiKeyEnv": "A",  "apiKey": "[已隐藏]"\n}`);
  assert.deepEqual(maskedRaw.fields, ['apiKey']);
  fs.writeFileSync(profilesPath, JSON.stringify(leaky, null, 2));
  config.invalidate();
  const masked = admin.readProfilesFile();
  assert.ok(!masked.text.includes('sk-leak-000000000000'));
  assert.ok(masked.text.includes('[已隐藏]'));
  assert.ok(masked.warnings.some((warning) => warning.includes('密钥样')));
  assert.ok(masked.errors.some((issue) => issue.message.includes('apiKey')));
  assert.ok(!admin.validateProfilesText({ text: JSON.stringify(leaky, null, 2) }).valid);

  // 整份保存：写的是规范文本；校验不过不写
  const goodText = JSON.stringify(PROFILES, null, 2);
  const saved = admin.saveProfilesText({ text: goodText, revision: config.getProfilesRevision() });
  assert.equal(saved.valid, true);
  assert.equal(saved.written, true);
  assert.equal(readText(profilesPath), saved.formatted);
  const rejectedSave = admin.saveProfilesText({ text: '{"version": 1, "profiles": {}}', revision: saved.revision });
  assert.equal(rejectedSave.written, false);
  assert.equal(readText(profilesPath), saved.formatted);

  // 删除非默认档案
  const removed = admin.deleteProfile({ name: 'beta', revision: config.getProfilesRevision() });
  assert.equal(removed.defaultProfile, 'alpha');
  assert.equal('beta' in readJson(profilesPath).profiles, false);

  // 删除默认档案：必须选替代
  assert.throws(() => admin.deleteProfile({ name: 'alpha', revision: config.getProfilesRevision() }), adminError('DEFAULT_PROFILE_REQUIRES_REPLACEMENT'));
  assert.throws(() => admin.deleteProfile({ name: 'alpha', revision: config.getProfilesRevision(), replacementDefault: 'beta' }), adminError('DEFAULT_PROFILE_REQUIRES_REPLACEMENT'));
  assert.throws(() => admin.deleteProfile({ name: 'nope', revision: config.getProfilesRevision() }), adminError('NOT_FOUND'));
  admin.deleteProfile({ name: 'alpha', revision: config.getProfilesRevision(), replacementDefault: 'alpha-second' });
  assert.equal(readJson(configPath).brain.defaultProfile, 'alpha-second');
  assert.equal('alpha' in readJson(profilesPath).profiles, false);
  config.getConfig({ forceReload: true });
  await admin.upsertProfile({
    name: 'gamma',
    profile: { provider: 'gamma', api: 'openai-completions', baseUrl: 'https://gamma.invalid/v1', apiKeyEnv: 'GAMMA_API_KEY', models: ['g-1'] },
    revision: config.getProfilesRevision(),
  });

  // 写后自检失败：恢复原文件
  const snapshot = [readText(configPath), readText(profilesPath), readText(secretsPath)];
  const realGetConfig = config.getConfig.bind(config);
  (config as any).getConfig = (options?: { forceReload?: boolean }) => {
    if (options?.forceReload) throw new Error('simulated broken config');
    return realGetConfig(options);
  };
  try {
    assert.throws(
      () => admin.saveProfilesText({ text: goodText, revision: config.getProfilesRevision() }),
      adminError('PROFILES_FILE_UNWRITABLE'),
    );
    assert.throws(
      () => admin.deleteProfile({ name: 'gamma', revision: config.getProfilesRevision() }),
      adminError('PROFILES_FILE_UNWRITABLE'),
    );
  } finally {
    (config as any).getConfig = realGetConfig;
  }
  assert.deepEqual([readText(configPath), readText(profilesPath), readText(secretsPath)], snapshot);
  assert.deepEqual(temporaryFiles(path.dirname(profilesPath)), []);

  // profiles.json 不存在：读取给出模板，修订号为 empty
  fs.rmSync(profilesPath);
  const empty = admin.readProfilesFile();
  assert.equal(empty.revision, 'empty');
  assert.equal(empty.text, '{\n  "version": 1,\n  "profiles": {}\n}\n');
}

// ───────────── 处理器 ─────────────

async function handlerCases(admin: ModelConfigAdminService, profilesPath: string): Promise<void> {
  const capabilities: any[] = [];
  const handlers: unknown[] = [];
  const actors: unknown[] = [];
  const handler = new ModelConfigAdminHandler(
    admin,
    { registerInternalActor: (actor: unknown) => actors.push(actor), registerCapabilities: (list: any[]) => capabilities.push(...list) } as never,
    { registerCommandHandler: (candidate: unknown) => handlers.push(candidate) } as never,
  );
  handler.onModuleInit();
  // 注册顺序：actor、能力、处理器
  assert.equal(actors.length, 1);
  assert.equal(capabilities.length, 7);
  assert.equal(handlers.length, 1);
  assert.equal(handlers[0], handler);
  assert.equal(capabilities.filter((capability) => capability.kinds[0] === 'query').length, 2);
  assert.ok(capabilities.every((capability) => capability.actor === actors[0]));

  assert.equal(handler.canHandle(TOPIC.BRAIN_LANGUAGE_PROFILES_READ), true);
  assert.equal(handler.canHandle(TOPIC.BRAIN_LANGUAGE_SECRETS_SET), true);
  // providers 前缀归 cortex，处理器不认领
  assert.equal(handler.canHandle(TOPIC.BRAIN_LANGUAGE_PROVIDERS_TEST), false);

  type Reply = { success: boolean; code?: string; msg?: string; data: any };
  const call = async (topic: string, kind: string, payload: unknown): Promise<Reply> =>
    (await handler.handleCommand({ id: 'smoke', topic, kind, payload } as never)) as Reply;
  const wrongKind = await call(TOPIC.BRAIN_LANGUAGE_PROFILES_READ, 'command', {});
  assert.equal(wrongKind.success, false);
  assert.equal(wrongKind.code, 'INVALID_INPUT');
  const unknownField = await call(TOPIC.BRAIN_LANGUAGE_SECRETS_SET, 'command', { name: 'A', value: 'v', revision: 'r', extra: 1 });
  assert.equal(unknownField.success, false);
  assert.equal(unknownField.code, 'INVALID_INPUT');
  assert.equal((await call(TOPIC.BRAIN_LANGUAGE_SECRETS_READ, 'query', 'text')).success, false);

  // 档案与密钥的每个响应都不含明文
  fs.writeFileSync(profilesPath, JSON.stringify(PROFILES, null, 2));
  const revision = admin.readProfilesFile().revision;
  const read = await call(TOPIC.BRAIN_LANGUAGE_PROFILES_READ, 'query', {});
  assert.equal(read.success, true);
  assert.equal(read.data.revision, revision);

  const before = readText(profilesPath);
  const dryRun = await call(TOPIC.BRAIN_LANGUAGE_PROFILES_SAVE, 'command', { text: before, revision, dryRun: true });
  assert.equal(dryRun.data.written, false);
  assert.equal(dryRun.data.valid, true);
  assert.equal(readText(profilesPath), before);

  const conflict = await call(TOPIC.BRAIN_LANGUAGE_PROFILES_DELETE, 'command', { name: 'beta', revision: 'stale' });
  assert.equal(conflict.success, false);
  assert.equal(conflict.code, 'CONFIG_CONFLICT');

  const secretRevision = admin.readSecrets().revision;
  const set = await call(TOPIC.BRAIN_LANGUAGE_SECRETS_SET, 'command', { name: 'HANDLER_KEY', value: SECRET, revision: secretRevision });
  assert.equal(set.success, true);
  assert.ok(!JSON.stringify(set).includes(SECRET));
  const snapshot = await call(TOPIC.BRAIN_LANGUAGE_SECRETS_READ, 'query', {});
  assert.ok(!JSON.stringify(snapshot).includes(SECRET));
  const clear = await call(TOPIC.BRAIN_LANGUAGE_SECRETS_CLEAR, 'command', { name: 'ALPHA_API_KEY', revision: snapshot.data.revision });
  assert.equal(clear.success, false);
  assert.equal(clear.code, 'SECRET_REFERENCED');
  await call(TOPIC.BRAIN_LANGUAGE_SECRETS_CLEAR, 'command', { name: 'HANDLER_KEY', revision: snapshot.data.revision });
}

// ───────────── Nest 依赖注入 ─────────────

/**
 * 按 BrainModule 的登记方式让新 provider 走一遍真实的 Nest 依赖注入。
 * 手工 new 的用例看不到坏掉的注入令牌，这类错误只在后端启动时才暴露（见 bd human-szh）。
 */
@Module({})
class SmokeDiModule {}

async function dependencyInjectionCases(): Promise<void> {
  const capabilities: unknown[] = [];
  const handlers: unknown[] = [];
  const core = {
    registerInternalActor() {},
    registerCapabilities(list: unknown[]) {
      capabilities.push(...list);
    },
  };
  const http = {
    registerCommandHandler(handler: unknown) {
      handlers.push(handler);
    },
  };
  const app = await NestFactory.createApplicationContext(
    {
      module: SmokeDiModule,
      providers: [
        { provide: NeuralCoreService, useValue: core },
        { provide: NeuralHttpService, useValue: http },
        ModelConfigService,
        ProviderAuthService,
        LlmService,
        ModelConfigAdminService,
        ModelConfigAdminHandler,
      ],
    },
    { logger: false, abortOnError: false },
  );
  try {
    const handler = app.get(ModelConfigAdminHandler);
    assert.ok(handler instanceof ModelConfigAdminHandler);
    // onModuleInit 已由容器调用：登记了 7 个能力与 1 个处理器
    assert.equal(capabilities.length, 7);
    assert.equal(handlers.length, 1);
    assert.equal(handlers[0], handler);
  } finally {
    await app.close();
  }
}

// ───────────── cortex 接线 ─────────────

async function cortexCases(config: ModelConfigService, llm: LlmService): Promise<void> {
  // 延迟加载：cortex 依赖的模块多，放到最后可以让前面各组的结果先落盘
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { BrainCortexService } = require('../src/brain/cortex/brain-cortex.service');
  const cortex = new BrainCortexService(
    {} as never,
    {} as never,
    {} as never,
    llm,
    config,
    new ProviderAuthService(),
    {} as never,
    undefined as never,
    undefined as never,
  );
  assert.equal(cortex.canHandle(TOPIC.BRAIN_LANGUAGE_PROVIDERS_TEST), true);
  assert.equal(cortex.canHandle(TOPIC.BRAIN_LANGUAGE_PROFILES_READ), false);

  // models.list：每个档案带类型与密钥状态，顶层带修订号
  config.invalidate();
  const listed = await cortex.handleCommand({ id: 'smoke', topic: TOPIC.BRAIN_LANGUAGE_MODELS_LIST, kind: 'query', payload: {} } as never);
  assert.equal(listed.success, true);
  assert.equal(typeof listed.data.profilesRevision, 'string');
  const alpha = listed.data.profiles.find((profile: any) => profile.name === 'alpha');
  assert.deepEqual(alpha.kind, 'custom');
  assert.deepEqual(alpha.secret, { state: 'set', source: 'secrets.env', summary: summarizeSecret(SECRET) });
  assert.ok(!JSON.stringify(listed).includes(SECRET));

  // probe 带 apiKeyEnv：用进程环境里的密钥做 Bearer 头
  const gammaKey = 'gamma-key-0123456789abcd';
  process.env.GAMMA_API_KEY = gammaKey;
  const seen: Array<{ url: string; authorization: string | undefined }> = [];
  const realFetch = globalThis.fetch;
  (globalThis as any).fetch = async (url: string, init: RequestInit = {}) => {
    seen.push({ url, authorization: (init.headers as Record<string, string>)?.Authorization });
    return { ok: true, json: async () => ({ data: [{ id: 'g-1' }, { id: 'g-2' }] }) } as Response;
  };
  try {
    const probed = await cortex.handleCommand({
      id: 'smoke',
      topic: TOPIC.BRAIN_LANGUAGE_PROVIDERS_PROBE,
      kind: 'command',
      payload: { baseUrl: 'https://gamma.invalid/v1/', apiKeyEnv: 'GAMMA_API_KEY' },
    } as never);
    assert.equal(probed.success, true);
    assert.deepEqual(seen, [{ url: 'https://gamma.invalid/v1/models', authorization: `Bearer ${gammaKey}` }]);
    assert.deepEqual(probed.data.models, ['g-1', 'g-2']);
    const rejected = await cortex.handleCommand({
      id: 'smoke',
      topic: TOPIC.BRAIN_LANGUAGE_PROVIDERS_PROBE,
      kind: 'command',
      payload: { baseUrl: 'https://gamma.invalid/v1', apiKeyEnv: 'not a name' },
    } as never);
    assert.equal(rejected.success, false);
  } finally {
    (globalThis as any).fetch = realFetch;
  }

  // providers.test：未保存的表单值与已保存档案两种入参
  const unsaved = await cortex.handleCommand({
    id: 'smoke',
    topic: TOPIC.BRAIN_LANGUAGE_PROVIDERS_TEST,
    kind: 'command',
    payload: { baseUrl: 'https://gamma.invalid/v1', api: 'openai-completions', model: 'g-1', apiKeyEnv: 'GAMMA_API_KEY' },
  } as never);
  assert.equal(unsaved.success, true);
  assert.equal(unsaved.data.ok, true);
  const saved = await cortex.handleCommand({
    id: 'smoke',
    topic: TOPIC.BRAIN_LANGUAGE_PROVIDERS_TEST,
    kind: 'command',
    payload: { profile: 'alpha', model: 'm-9' },
  } as never);
  assert.equal(saved.data.ok, true);
  for (const payload of [
    { profile: 'alpha', apiKey: 'nope' },
    { baseUrl: 'ftp://x', api: 'openai-completions', model: 'm' },
    { baseUrl: 'https://x.invalid', api: 'nope', model: 'm' },
    { baseUrl: 'https://x.invalid', api: 'openai-completions' },
  ]) {
    const invalid = await cortex.handleCommand({ id: 'smoke', topic: TOPIC.BRAIN_LANGUAGE_PROVIDERS_TEST, kind: 'command', payload } as never);
    assert.equal(invalid.success, false, JSON.stringify(payload));
  }
}

void main();
