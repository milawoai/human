/**
 * secrets.env 的纯函数：解析、写入格式化、摘要、脱敏。
 *
 * ModelConfigService 的启动加载、ModelConfigAdminService 的读写都只调用 parseSecretsEnv，
 * 保证「后端加载到的」与「界面看到并校验通过的」是同一份语义。
 */

export interface ParsedSecretsEnv {
  /** 保持文件顺序；重名只保留第一个，与加载时「先到先得」一致 */
  entries: Map<string, string>;
  /** 非空、非注释、但后端不会加载的行号（无法解析、变量名不合法、重名），从 1 开始 */
  ignoredLines: number[];
}

export const SECRET_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;
export const SECRET_NAME_MAX_LENGTH = 128;
export const SECRET_VALUE_MAX_LENGTH = 8192;
/** 短于这个长度的值不显示首尾摘要 */
const SUMMARY_MIN_LENGTH = 12;
const SUMMARY_EDGE_LENGTH = 4;
export const SECRET_MASK = '••••';

/** 与加载器判断「值被一对引号包住」的方式一致；单个引号字符也算 */
const isQuoted = (value: string): boolean =>
  (value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"));

export function parseSecretsEnv(text: string): ParsedSecretsEnv {
  const entries = new Map<string, string>();
  const ignoredLines: number[] = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    const name = secretLineName(trimmed);
    if (!name || entries.has(name)) {
      ignoredLines.push(index + 1);
      return;
    }
    let value = trimmed.slice(trimmed.indexOf('=') + 1).trim();
    if (isQuoted(value)) value = value.slice(1, -1);
    entries.set(name, value);
  });
  return { entries, ignoredLines };
}

/** 一行能否解析成「名字=值」；不能时返回 undefined。入参是整行文本。 */
export function secretLineName(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) return undefined;
  const equalsIndex = trimmed.indexOf('=');
  if (equalsIndex <= 0) return undefined;
  const name = trimmed.slice(0, equalsIndex).trim();
  return SECRET_NAME_PATTERN.test(name) ? name : undefined;
}

/**
 * 写入文件时等号右边的文本。加载器会先去掉一对首尾引号，
 * 所以值的首尾有空白、或本身被一对引号包住时，要再包一层双引号才能原样读回。
 */
export function formatSecretsEnvValue(value: string): string {
  const needsQuotes = value !== value.trim() || isQuoted(value);
  return needsQuotes ? `"${value}"` : value;
}

/** 首尾摘要：长度不小于 12 时显示前 4 位与后 4 位，否则只显示占位。 */
export function summarizeSecret(value: string): string {
  if (value.length < SUMMARY_MIN_LENGTH) return SECRET_MASK;
  return `${value.slice(0, SUMMARY_EDGE_LENGTH)}…${value.slice(-SUMMARY_EDGE_LENGTH)}`;
}

/** 把文本里出现的密钥值替换掉，用于返回给界面或写入日志的错误信息。 */
export function redactSecret(text: string, secret: string | undefined): string {
  if (!secret) return text;
  return text.split(secret).join('[REDACTED]');
}
