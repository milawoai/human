/**
 * 模型配置维护用例（human-33k）：档案与密钥的受控读写。
 *
 * - 表单保存与源码保存走同一组校验（validateConfig + 本文件的补充规则）。
 * - 所有写操作先核对文件修订号，磁盘内容变了就拒绝，不覆盖别人的修改。
 * - 写档案前用严格校验（与海马体等调用方的加载方式相同），写后自检，失败回滚。
 * - 响应与错误信息里只有变量名与摘要，绝不出现密钥明文。
 */
import * as fs from 'fs';
import { Injectable } from '@nestjs/common';
import { BrainModelProfileConfig } from './config.types';
import { writeFileAtomic } from './config-files';
import { LlmService } from './llm.service';
import { ModelConfigService } from './model-config.service';
import {
  SECRET_NAME_MAX_LENGTH,
  SECRET_NAME_PATTERN,
  SECRET_VALUE_MAX_LENGTH,
  formatSecretsEnvValue,
  parseSecretsEnv,
  secretLineName,
  summarizeSecret,
} from './secrets-env';

/**
 * 表单可以提交的字段（白名单）。api、baseUrl、apiKeyEnv 传空字符串表示清除；
 * contextWindow、maxTokens 传 null 表示删除。auth、model 等字段不经过表单：要改它们用源码视图。
 */
export type ProfileDraft = {
  provider?: string;
  api?: BrainModelProfileConfig['api'] | '';
  baseUrl?: string;
  apiKeyEnv?: string;
  models?: string[];
  defaultModel?: string;
  reasoning?: boolean;
  contextWindow?: number | null;
  maxTokens?: number | null;
  notes?: string;
};

export interface ConfigIssue {
  message: string;
  /** 从 1 开始；只对能取到位置的 JSON 语法错误有值 */
  line?: number;
  column?: number;
  /** 语义错误给档案名 */
  profile?: string;
}

export interface ProfilesValidation {
  valid: boolean;
  errors: ConfigIssue[];
  warnings: string[];
  /** 校验通过时将要写盘的文本 */
  formatted: string;
}

export type SecretSource = 'secrets.env' | 'process-env';

export interface SecretEntry {
  name: string;
  state: 'set' | 'empty';
  source?: SecretSource;
  /** 仅 state 为 set */
  summary?: string;
  /** apiKeyEnv 指向这个变量的档案 */
  referencedBy: string[];
}

export interface SecretsSnapshot {
  revision: string;
  /** 文件权限的数字形式，例如 0o600；Windows 或文件不存在时按 0o600 报告 */
  mode: number;
  entries: SecretEntry[];
  /** 后端不会加载的行号，从 1 开始 */
  ignoredLines: number[];
}

/** 带 code 的业务错误；处理器直接把 code 与 msg 返回给界面 */
export class ModelConfigAdminError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ModelConfigAdminError';
  }
}

const PROFILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const API_VALUES = ['openai-completions', 'responses', 'chat-completions'];
const DRAFT_KEYS = [
  'provider',
  'api',
  'baseUrl',
  'apiKeyEnv',
  'models',
  'defaultModel',
  'reasoning',
  'contextWindow',
  'maxTokens',
  'notes',
] as const;
/** 表单传空字符串表示清除的字段 */
const CLEARABLE_STRING_KEYS = new Set<string>(['baseUrl', 'api', 'apiKeyEnv', 'notes']);
const SECRET_FILE_MODE = 0o600;
const PROFILES_TEMPLATE = '{\n  "version": 1,\n  "profiles": {}\n}\n';
const HIDDEN_VALUE = '[已隐藏]';

type RawObject = Record<string, any>;

const isObject = (value: unknown): value is RawObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const invalid = (message: string, data?: Record<string, unknown>): ModelConfigAdminError =>
  new ModelConfigAdminError('CONFIG_INVALID', message, data);

/** 密钥样字段：名字转小写后等于 apikey/token/secret/password，或以 _key/_token/_secret 结尾；apiKeyEnv 不算 */
export function isSecretLikeKey(key: string): boolean {
  const normalized = key.toLowerCase();
  if (normalized === 'apikeyenv') return false;
  return /^(?:apikey|token|secret|password)$/.test(normalized) || /(?:_key|_token|_secret)$/.test(normalized);
}

/**
 * 把 JSON 文本里密钥样字段的字符串值换成占位，格式原样保留。
 * 源码视图会把整个 profiles.json 交给 Renderer，这一步防止手写进去的密钥被带出去。
 */
export function maskSecretLikeValues(text: string): { text: string; fields: string[] } {
  const fields: string[] = [];
  const masked = text.replace(
    /"((?:[^"\\]|\\.)*)"(\s*:\s*)"((?:[^"\\]|\\.)*)"/g,
    (match, key: string, separator: string, value: string) => {
      if (!value || !isSecretLikeKey(key)) return match;
      fields.push(key);
      return `"${key}"${separator}"${HIDDEN_VALUE}"`;
    },
  );
  return { text: masked, fields };
}

/** 从 JSON.parse 的错误信息里取出行列。取不到时只给信息本身，且不带 V8 回显的文件片段。 */
export function jsonSyntaxIssue(message: string, text: string): ConfigIssue {
  const position = /position (\d+)/.exec(message);
  if (!position) {
    // 「Unexpected token 'x', "...文件片段..." is not valid JSON」不带位置，片段里可能有需要隐藏的内容
    const snippetStart = message.indexOf('"');
    const summary = (snippetStart === -1 ? message : message.slice(0, snippetStart))
      .replace(/[,\s]+$/, '')
      .trim();
    return { message: `JSON 语法错误：${summary || message}` };
  }
  const offset = Math.min(Number(position[1]), text.length);
  const before = text.slice(0, offset);
  return {
    message: `JSON 语法错误：${message}`,
    line: before.split('\n').length,
    column: offset - before.lastIndexOf('\n'),
  };
}

@Injectable()
export class ModelConfigAdminService {
  constructor(
    private readonly config: ModelConfigService,
    private readonly llm: LlmService,
  ) {}

  // ───────────── profiles.json ─────────────

  readProfilesFile(): {
    path: string;
    text: string;
    revision: string;
    configProfileCount: number;
    errors: ConfigIssue[];
    warnings: string[];
  } {
    const raw = this.readOptionalText(this.config.getProfilesPath()) ?? PROFILES_TEMPLATE;
    const masked = maskSecretLikeValues(raw);
    const evaluation = this.evaluate(raw);
    const warnings = [...evaluation.warnings];
    if (masked.fields.length > 0) {
      warnings.push(
        `有 ${masked.fields.length} 个密钥样字段的值已在界面隐藏（${[...new Set(masked.fields)].join('、')}）；保存前请删除这些字段，密钥应放在 secrets.env`,
      );
    }
    return {
      path: this.config.getProfilesPath(),
      text: masked.text,
      revision: this.config.getProfilesRevision(),
      configProfileCount: this.countConfigOnlyProfiles(),
      errors: evaluation.errors,
      warnings,
    };
  }

  validateProfilesText(input: { text: string }): ProfilesValidation {
    return this.evaluate(input.text);
  }

  saveProfilesText(input: { text: string; revision: string }): ProfilesValidation & {
    written: boolean;
    revision: string;
  } {
    this.requireRevision(this.config.getProfilesRevision(), input.revision, 'profiles.json');
    const evaluation = this.evaluate(input.text);
    if (!evaluation.valid) return { ...evaluation, written: false, revision: input.revision };
    this.writeProfiles(evaluation.formatted);
    return { ...evaluation, written: true, revision: this.config.getProfilesRevision() };
  }

  async upsertProfile(input: {
    name: string;
    profile: ProfileDraft;
    revision: string;
  }): Promise<{
    name: string;
    profilesRevision: string;
    warnings: string[];
    modelInit: { valid: boolean; error?: string };
  }> {
    const name = String(input.name ?? '').trim();
    if (!isValidProfileName(name)) {
      throw invalid(
        '档案名只允许字母、数字、"."、"_"、"-"，以字母或数字开头，最长 64 个字符',
      );
    }
    this.requireRevision(this.config.getProfilesRevision(), input.revision, 'profiles.json');
    const draft = input.profile;
    if (!isObject(draft)) throw invalid('profile 必须是对象');
    const unsupported = Object.keys(draft).filter((key) => !(DRAFT_KEYS as readonly string[]).includes(key));
    if (unsupported.length > 0) throw invalid(`不支持的字段：${unsupported.join('、')}`);

    const current = this.readValidProfilesFile();
    const existing = isObject(current.profiles[name]) ? current.profiles[name] : {};
    const candidate: RawObject = {
      ...current,
      profiles: { ...current.profiles, [name]: mergeProfile(existing, draft, name) },
    };
    const formatted = JSON.stringify(candidate, null, 2);
    const evaluation = this.evaluate(formatted);
    if (!evaluation.valid) {
      throw invalid(`档案 "${name}" 未通过校验`, { errors: evaluation.errors });
    }
    this.writeProfiles(formatted);
    const modelInit = await this.llm.validateModelInitialization(name);
    return {
      name,
      profilesRevision: this.config.getProfilesRevision(),
      warnings: evaluation.warnings,
      modelInit,
    };
  }

  deleteProfile(input: {
    name: string;
    revision: string;
    replacementDefault?: string;
  }): { name: string; defaultProfile: string; profilesRevision: string } {
    const name = String(input.name ?? '').trim();
    this.requireRevision(this.config.getProfilesRevision(), input.revision, 'profiles.json');
    const profiles = this.readValidProfilesFile();
    if (!isObject(profiles.profiles[name])) {
      throw new ModelConfigAdminError('NOT_FOUND', `档案 "${name}" 不存在`);
    }
    const configRaw = this.readConfigRaw();
    const previousDefault = isObject(configRaw.brain)
      ? configRaw.brain.defaultProfile
      : undefined;
    const isDefault = previousDefault === name;
    const replacement =
      typeof input.replacementDefault === 'string' ? input.replacementDefault.trim() : '';
    if (isDefault && (!replacement || replacement === name || !isObject(profiles.profiles[replacement]))) {
      throw new ModelConfigAdminError(
        'DEFAULT_PROFILE_REQUIRES_REPLACEMENT',
        `"${name}" 是默认档案，删除前必须选择一个替代档案`,
      );
    }

    const snapshot = [this.config.getConfigPath(), this.config.getProfilesPath()].map((path) => ({
      path,
      text: this.readOptionalText(path),
    }));
    try {
      if (isDefault) {
        // 先写 config.json：此时旧档案还在，任何一步失败后配置仍然自洽
        configRaw.brain.defaultProfile = replacement;
        writeFileAtomic(this.config.getConfigPath(), JSON.stringify(configRaw, null, 2));
      }
      const nextProfiles: RawObject = { ...profiles, profiles: { ...profiles.profiles } };
      delete nextProfiles.profiles[name];
      const formatted = JSON.stringify(nextProfiles, null, 2);
      const evaluation = this.evaluate(formatted);
      if (!evaluation.valid) {
        throw invalid('删除后配置未通过校验', { errors: evaluation.errors });
      }
      writeFileAtomic(this.config.getProfilesPath(), formatted);
      const problem = this.selfCheckProblem();
      if (problem) {
        throw new ModelConfigAdminError(
          'PROFILES_FILE_UNWRITABLE',
          `删除后配置自检失败，已恢复原文件：${problem}`,
        );
      }
    } catch (error) {
      this.restore(snapshot);
      throw error;
    }
    this.config.invalidate();
    return {
      name,
      defaultProfile: isDefault ? replacement : String(previousDefault ?? ''),
      profilesRevision: this.config.getProfilesRevision(),
    };
  }

  // ───────────── secrets.env ─────────────

  readSecrets(): SecretsSnapshot {
    // 读取时与磁盘同步，界面看到的就是后端下一次请求会用的值
    this.config.reloadSecretsEnv();
    const path = this.config.getSecretsEnvPath();
    const parsed = parseSecretsEnv(this.readOptionalText(path) ?? '');
    const references = this.secretReferences();
    const entries: SecretEntry[] = [...parsed.entries].map(([name, value]) => {
      if (value === '') return { name, state: 'empty' as const, referencedBy: references.get(name) ?? [] };
      return {
        name,
        state: 'set' as const,
        source: this.config.getSecretSource(name),
        summary: summarizeSecret(value),
        referencedBy: references.get(name) ?? [],
      };
    });
    return {
      revision: this.config.getSecretsRevision(),
      mode: this.fileMode(path),
      entries,
      ignoredLines: parsed.ignoredLines,
    };
  }

  setSecret(input: {
    name: string;
    value: string;
    revision: string;
  }): { name: string; summary: string; revision: string; configWarning?: string } {
    const name = this.requireSecretName(input.name);
    const value = String(input.value ?? '').trim();
    if (!value) throw new ModelConfigAdminError('SECRET_INVALID_VALUE', '密钥值不能为空');
    if (value.length > SECRET_VALUE_MAX_LENGTH) {
      throw new ModelConfigAdminError('SECRET_INVALID_VALUE', `密钥值不能超过 ${SECRET_VALUE_MAX_LENGTH} 个字符`);
    }
    if (/[\r\n\0]/.test(value)) throw new ModelConfigAdminError('SECRET_INVALID_VALUE', '密钥值不能包含换行符');
    this.requireRevision(this.config.getSecretsRevision(), input.revision, 'secrets.env');

    const path = this.config.getSecretsEnvPath();
    const text = this.readOptionalText(path) ?? '';
    const lines = text === '' ? [] : text.split('\n');
    let replaced = false;
    const next = lines.map((line) => {
      if (secretLineName(line) !== name || replaced) return line;
      replaced = true;
      return `${name}=${formatSecretsEnvValue(value)}`;
    });
    if (!replaced) {
      if (next.length === 0) next.push(`${name}=${formatSecretsEnvValue(value)}`, '');
      else if (next[next.length - 1] === '') next.splice(next.length - 1, 0, `${name}=${formatSecretsEnvValue(value)}`);
      else next.push(`${name}=${formatSecretsEnvValue(value)}`, '');
    }
    writeFileAtomic(path, next.join('\n'), SECRET_FILE_MODE);
    this.config.reloadSecretsEnv();
    return {
      name,
      summary: summarizeSecret(value),
      revision: this.config.getSecretsRevision(),
      ...this.configWarningAfterSecretsChange(),
    };
  }

  clearSecret(input: {
    name: string;
    revision: string;
    confirmReferences?: boolean;
  }): { name: string; revision: string; configWarning?: string } {
    const name = this.requireSecretName(input.name);
    this.requireRevision(this.config.getSecretsRevision(), input.revision, 'secrets.env');
    const path = this.config.getSecretsEnvPath();
    // 只删掉这个名字所在的行；注释、空行与其它行原样保留
    const lines = (this.readOptionalText(path) ?? '').split('\n');
    const kept = lines.filter((line) => secretLineName(line) !== name);
    if (kept.length === lines.length) throw new ModelConfigAdminError('NOT_FOUND', `密钥变量 "${name}" 不存在`);

    const referencedBy = this.secretReferences().get(name) ?? [];
    if (referencedBy.length > 0 && input.confirmReferences !== true) {
      throw new ModelConfigAdminError(
        'SECRET_REFERENCED',
        `密钥变量 "${name}" 仍被 ${referencedBy.length} 个档案引用：${referencedBy.join('、')}`,
        { profiles: referencedBy },
      );
    }
    writeFileAtomic(path, kept.join('\n'), SECRET_FILE_MODE);
    this.config.reloadSecretsEnv();
    return {
      name,
      revision: this.config.getSecretsRevision(),
      ...this.configWarningAfterSecretsChange(),
    };
  }

  // ───────────── 内部：校验 ─────────────

  private evaluate(text: string): ProfilesValidation {
    const errors: ConfigIssue[] = [];
    const warnings: string[] = [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      return {
        valid: false,
        errors: [jsonSyntaxIssue((error as Error).message, text)],
        warnings,
        formatted: text,
      };
    }

    let profilesRaw: RawObject | undefined;
    if (!isObject(parsed)) {
      errors.push({ message: 'profiles.json 顶层必须是 JSON 对象' });
    } else {
      if (!Number.isInteger(parsed.version) || parsed.version < 1) {
        errors.push({ message: 'version 必须是不小于 1 的整数' });
      }
      profilesRaw = isObject(parsed.profiles) ? parsed.profiles : undefined;
      if (!profilesRaw) errors.push({ message: 'profiles 必须是对象' });
    }

    if (profilesRaw) {
      const byProvider = new Map<string, Array<{ name: string; baseUrl?: unknown; api?: unknown }>>();
      for (const [name, profile] of Object.entries(profilesRaw)) {
        if (!isValidProfileName(name)) {
          errors.push({
            message: `档案名 "${name}" 不合法：只允许字母、数字、"."、"_"、"-"，且以字母或数字开头，最长 64 个字符`,
            profile: name,
          });
        }
        if (!isObject(profile)) {
          errors.push({ message: `档案 "${name}" 必须是对象`, profile: name });
          continue;
        }
        errors.push(...this.profileIssues(name, profile));
        if (
          typeof profile.model === 'string' &&
          typeof profile.defaultModel === 'string' &&
          profile.model.trim() !== profile.defaultModel.trim()
        ) {
          warnings.push(`档案 "${name}" 同时配置了 model 与 defaultModel 且不一致，运行时以 model 为准`);
        }
        if (typeof profile.provider === 'string' && profile.baseUrl && profile.api) {
          const group = byProvider.get(profile.provider) ?? [];
          group.push({ name, baseUrl: profile.baseUrl, api: profile.api });
          byProvider.set(profile.provider, group);
        }
      }
      for (const [provider, group] of byProvider) {
        if (group.length < 2) continue;
        const first = group[0];
        const others = group.slice(1).filter(
          (item) => item.baseUrl !== first.baseUrl || item.api !== first.api,
        );
        if (others.length > 0) {
          warnings.push(
            `多个档案共用 provider "${provider}"，但 baseUrl 或 api 不一致：${first.name} 与 ${others.map((item) => item.name).join('、')}`,
          );
        }
      }
    }

    let configRaw: RawObject;
    try {
      configRaw = this.readConfigRaw();
    } catch (error) {
      errors.push({ message: `config.json 无法读取：${(error as Error).message}` });
      return { valid: false, errors, warnings, formatted: text };
    }
    // 现有校验：与启动加载是同一份规则；严格模式，默认档案缺密钥会在这里拦下。
    // 档案合并顺序与 resolveProfiles 相同：config.json 在前，profiles.json 同名优先。
    const brain = isObject(configRaw.brain) ? configRaw.brain : {};
    const candidate: RawObject = {
      ...configRaw,
      brain: {
        ...brain,
        profiles: { ...(isObject(brain.profiles) ? brain.profiles : {}), ...(profilesRaw ?? {}) },
      },
    };
    const validation = this.config.validateConfig(candidate, { strictEnv: true });
    for (const message of validation.errors) {
      errors.push({ message, profile: /^profile "([^"]+)" /.exec(message)?.[1] });
    }
    warnings.push(...validation.warnings);

    const configOnly = this.configOnlyProfileNames(profilesRaw ?? {});
    if (configOnly.length > 0) {
      warnings.push(
        `config.json 的 brain.profiles 里还有 ${configOnly.length} 个不在 profiles.json 中的档案：${configOnly.join('、')}（在表单里保存它们会写入 profiles.json 并遮蔽原档案）`,
      );
    }
    return { valid: errors.length === 0, errors, warnings: [...new Set(warnings)], formatted: JSON.stringify(parsed, null, 2) };
  }

  private profileIssues(name: string, profile: RawObject): ConfigIssue[] {
    const issues: ConfigIssue[] = [];
    const at = (message: string) => issues.push({ message: `档案 "${name}"：${message}`, profile: name });

    const secretFields = Object.entries(profile).filter(
      ([key, value]) => isSecretLikeKey(key) && typeof value === 'string' && value.trim() !== '',
    );
    if (secretFields.length > 0) {
      at(`不允许保存密钥明文（${secretFields.map(([key]) => key).join('、')}）；请把密钥放进 secrets.env，用 apiKeyEnv 引用`);
    }

    const hasBaseUrl = typeof profile.baseUrl === 'string' && profile.baseUrl.trim() !== '';
    const hasApi = typeof profile.api === 'string' && profile.api.trim() !== '';
    if (hasBaseUrl !== hasApi) at('baseUrl 与 api 必须同时配置或同时不配置');
    if (hasBaseUrl && !/^https?:\/\/\S+$/.test(profile.baseUrl.trim())) at('baseUrl 必须以 http:// 或 https:// 开头');
    if (hasApi && !API_VALUES.includes(profile.api)) at(`api 只能是 ${API_VALUES.join('、')}`);

    if (Array.isArray(profile.models)) {
      const seen = new Set<string>();
      for (const model of profile.models) {
        if (typeof model !== 'string') continue;
        const trimmed = model.trim();
        if (seen.has(trimmed)) at(`模型 "${trimmed}" 重复`);
        seen.add(trimmed);
      }
    }
    for (const key of ['contextWindow', 'maxTokens'] as const) {
      const value = profile[key];
      if (value !== undefined && (!Number.isInteger(value) || value <= 0)) at(`${key} 必须是正整数`);
    }
    if (profile.reasoning !== undefined && typeof profile.reasoning !== 'boolean') at('reasoning 必须是布尔值');
    return issues;
  }

  // ───────────── 内部：读写文件 ─────────────

  private readOptionalText(path: string): string | undefined {
    try {
      return fs.readFileSync(path, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  private readConfigRaw(): RawObject {
    const text = this.readOptionalText(this.config.getConfigPath());
    if (text === undefined) throw new Error('config file not found');
    const parsed: unknown = JSON.parse(text);
    if (!isObject(parsed)) throw new Error('config.json must be an object');
    return parsed;
  }

  private readValidProfilesFile(): RawObject & { profiles: RawObject } {
    const text = this.readOptionalText(this.config.getProfilesPath()) ?? PROFILES_TEMPLATE;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw invalid(`profiles.json 当前不是合法的 JSON，请在源码视图修复后再操作`, {
        errors: [jsonSyntaxIssue((error as Error).message, text)],
      });
    }
    if (!isObject(parsed) || !isObject(parsed.profiles)) {
      throw invalid('profiles.json 当前缺少 profiles 对象，请在源码视图修复后再操作');
    }
    return parsed as RawObject & { profiles: RawObject };
  }

  private configOnlyProfileNames(profiles: RawObject): string[] {
    try {
      const brain = this.readConfigRaw().brain;
      if (!isObject(brain) || !isObject(brain.profiles)) return [];
      return Object.keys(brain.profiles).filter((name) => !(name in profiles));
    } catch {
      return [];
    }
  }

  private countConfigOnlyProfiles(): number {
    let profiles: RawObject = {};
    try {
      const parsed: unknown = JSON.parse(this.readOptionalText(this.config.getProfilesPath()) ?? '{}');
      if (isObject(parsed) && isObject(parsed.profiles)) profiles = parsed.profiles;
    } catch {
      // 文件损坏时交给 errors 说明
    }
    return this.configOnlyProfileNames(profiles).length;
  }

  private requireRevision(current: string, expected: unknown, label: string): void {
    if (typeof expected !== 'string' || expected !== current) {
      throw new ModelConfigAdminError('CONFIG_CONFLICT', `${label} 在读取后被修改，请重新加载后再保存`);
    }
  }

  private requireSecretName(value: unknown): string {
    const name = String(value ?? '').trim();
    if (!SECRET_NAME_PATTERN.test(name) || name.length > SECRET_NAME_MAX_LENGTH) {
      throw new ModelConfigAdminError(
        'SECRET_INVALID_NAME',
        '密钥变量名只能包含大写字母、数字和下划线，且以字母或下划线开头',
      );
    }
    return name;
  }

  private secretReferences(): Map<string, string[]> {
    const references = new Map<string, string[]>();
    for (const { name, apiKeyEnv } of this.config.listProfiles({ forceReload: true, strictEnv: false })) {
      if (typeof apiKeyEnv !== 'string') continue;
      const list = references.get(apiKeyEnv) ?? [];
      list.push(name);
      references.set(apiKeyEnv, list);
    }
    return references;
  }

  private fileMode(path: string): number {
    if (process.platform === 'win32') return SECRET_FILE_MODE;
    try {
      return fs.statSync(path).mode & 0o777;
    } catch {
      return SECRET_FILE_MODE;
    }
  }

  // ───────────── 内部：写入、自检、回滚 ─────────────

  private writeProfiles(formatted: string): void {
    const snapshot = [this.config.getConfigPath(), this.config.getProfilesPath()].map((path) => ({
      path,
      text: this.readOptionalText(path),
    }));
    writeFileAtomic(this.config.getProfilesPath(), formatted);
    const problem = this.selfCheckProblem();
    if (problem) {
      this.restore(snapshot);
      throw new ModelConfigAdminError(
        'PROFILES_FILE_UNWRITABLE',
        `写入后配置自检失败，已恢复原文件：${problem}`,
      );
    }
    this.config.invalidate();
  }

  /** 用生产同款的 getConfig 重新加载一遍；坏配置会在这里暴露 */
  private selfCheckProblem(): string | undefined {
    try {
      this.config.getConfig({ forceReload: true });
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  private restore(snapshot: Array<{ path: string; text: string | undefined }>): void {
    for (const { path, text } of snapshot) {
      if (text === undefined) fs.rmSync(path, { force: true });
      else writeFileAtomic(path, text);
    }
    this.config.invalidate();
  }

  /** 清除是用户显式确认过的，所以写入后配置不再合格也不回滚，只带回一句提醒 */
  private configWarningAfterSecretsChange(): { configWarning?: string } {
    const problem = this.selfCheckProblem();
    return problem ? { configWarning: `已写入，但当前配置校验未通过：${problem}` } : {};
  }
}

function isValidProfileName(name: string): boolean {
  return PROFILE_NAME_PATTERN.test(name) && name !== '.' && name !== '..';
}

/** 把表单的白名单字段合并到磁盘上已有的档案对象上；表单没管的字段原样保留 */
function mergeProfile(existing: RawObject, draft: RawObject, name: string): RawObject {
  const next: RawObject = { ...existing };
  for (const key of DRAFT_KEYS) {
    if (!(key in draft) || draft[key] === undefined) continue;
    const value = draft[key];
    if (value === null) {
      delete next[key];
      continue;
    }
    if (key === 'models') {
      if (!Array.isArray(value)) throw invalid(`档案 "${name}" 的 models 必须是字符串数组`);
      const models = normalizeModels(value, name);
      next.models = models;
      continue;
    }
    if (typeof value === 'string') {
      const trimmed = key === 'notes' ? value : value.trim();
      if (trimmed === '') {
        if (CLEARABLE_STRING_KEYS.has(key)) {
          delete next[key];
          continue;
        }
        throw invalid(`档案 "${name}" 的 ${key} 不能为空`);
      }
      next[key] = key === 'baseUrl' ? trimmed.replace(/\/+$/, '') : trimmed;
      continue;
    }
    next[key] = value;
  }
  // 旧的单值 model 在运行时优先于 defaultModel；表单写了模型列表或默认模型，就以表单为准
  if ('models' in draft || 'defaultModel' in draft) delete next.model;
  return next;
}

function normalizeModels(value: unknown[], name: string): string[] {
  const models: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed && !models.includes(trimmed)) models.push(trimmed);
  }
  if (models.length === 0) throw invalid(`档案 "${name}" 至少需要一个模型`);
  return models;
}
