/**
 * 连通测试的常量与纯函数。
 *
 * 连通测试会真实发送一条最短消息，用来确认「地址 + 密钥 + 模型」能跑通；
 * 只请求 /models 只能证明可以列出模型。
 */
import { redactSecret } from './secrets-env';

export const CONNECTION_TEST_PROMPT = 'Reply with exactly: OK';
/** 输出上限很小：推理模型可能把额度用在思考上、正文为空，这仍算成功 */
export const CONNECTION_TEST_MAX_TOKENS = 16;
export const CONNECTION_TEST_TIMEOUT_MS = 20_000;
/** 未保存的表单没有 provider 时使用的占位 provider */
export const CONNECTION_TEST_PROVIDER = 'connection-test';

export type ConnectionErrorCategory = 'auth' | 'model_or_url' | 'network' | 'unknown';

/** 按错误文本尽力归类，只用于给用户一句更具体的提示；原始错误文本始终一并返回 */
export function classifyConnectionError(message: string): ConnectionErrorCategory {
  const text = message.toLowerCase();
  if (
    /(?:^|\D)(?:401|403)(?:\D|$)/.test(text) ||
    /unauthori[sz]ed|forbidden|invalid[ _-]?api[ _-]?key|api[ _-]?key|authentication|credential|permission denied/.test(
      text,
    )
  ) {
    return 'auth';
  }
  if (
    /(?:^|\D)(?:404|400|422|405)(?:\D|$)/.test(text) ||
    /not found|does not exist|no endpoints|no such model|model.{0,20}(?:not|invalid|unknown|unsupport|decommission)|invalid[ _-]?model|decommissioned/.test(
      text,
    )
  ) {
    return 'model_or_url';
  }
  if (
    /enotfound|econnrefused|econnreset|ehostunreach|enetunreach|eai_again|etimedout|fetch failed|aborted|timed? ?out|timeout|socket hang up|network|getaddrinfo|certificate|self[ -]signed|unreachable/.test(
      text,
    )
  ) {
    return 'network';
  }
  return 'unknown';
}

export { redactSecret };

export type ConnectionTestInput =
  | { profile: string; model?: string }
  | {
      baseUrl: string;
      api: 'openai-completions' | 'responses' | 'chat-completions';
      model: string;
      provider?: string;
      apiKeyEnv?: string;
      reasoning?: boolean;
    };

export interface ConnectionTestResult {
  ok: boolean;
  latencyMs: number;
  stopReason?: 'stop' | 'length';
  /** 回复正文的前 40 个字符 */
  textPreview?: string;
  category?: ConnectionErrorCategory;
  /** 已脱敏 */
  error?: string;
}

export const CONNECTION_TEST_TEXT_PREVIEW_LENGTH = 40;
