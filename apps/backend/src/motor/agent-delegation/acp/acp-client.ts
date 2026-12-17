import { AcpError } from './acp-errors';
import type { AcpAgentProfile } from './acp-agent-profile';
import { AcpStdioTransport } from './acp-stdio-transport';

interface SessionUpdate { sessionId?: string; update?: { sessionUpdate?: string; content?: { type?: string; text?: string } } }
export interface AcpPromptResult { cancelled: boolean; text: string }
export type AcpAgentRequestHandler = (method: string, params: unknown) => Promise<unknown>;

/** ACP v1 session lifecycle shared by every registered Agent profile. */
export class AcpClient {
  private readonly transport: AcpStdioTransport;
  private activeSessionId?: string;
  private activity?: (kind: string) => void;
  private currentText?: string[];
  private advertisedAuthMethodIds = new Set<string>();

  constructor(profile: AcpAgentProfile, cwd: string, onAgentRequest?: AcpAgentRequestHandler) {
    this.profile = profile;
    this.transport = new AcpStdioTransport(profile, { cwd,
      onNotification: message => this.onNotification(message), onRequest: onAgentRequest });
  }

  private readonly profile: AcpAgentProfile;

  async start(recordProcess?: (pid: number, group: boolean) => void): Promise<void> {
    this.transport.start(recordProcess);
    const response = await this.transport.request('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'human-agent-host', version: '1.0.0' },
      clientCapabilities: {},
    });
    const version = (response as { protocolVersion?: number } | undefined)?.protocolVersion;
    if (version !== 1) throw new AcpError('ACP_SESSION_INVALID', 'ACP Agent did not negotiate protocol v1');
    const methods = (response as { authMethods?: unknown } | undefined)?.authMethods;
    this.advertisedAuthMethodIds = new Set(Array.isArray(methods)
      ? methods.flatMap(method => method && typeof method === 'object'
        && typeof (method as { id?: unknown }).id === 'string' ? [(method as { id: string }).id] : [])
      : []);
  }

  async authenticate(methodId: string): Promise<void> {
    if (!this.advertisedAuthMethodIds.has(methodId)) {
      throw new AcpError('ACP_SESSION_INVALID', `ACP Agent did not advertise authentication method ${methodId}`);
    }
    await this.transport.request('authenticate', { methodId });
  }

  async newSession(cwd: string): Promise<string> {
    const response = await this.transport.request('session/new', { cwd, mcpServers: [],
      ...(this.profile.sessionMeta ? { _meta: this.profile.sessionMeta } : {}) });
    const sessionId = (response as { sessionId?: unknown } | undefined)?.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) throw new AcpError('ACP_SESSION_INVALID', 'ACP Agent returned an invalid session ID');
    if (this.profile.id === 'codex'
      && (response as { modes?: { currentModeId?: string } }).modes?.currentModeId !== 'read-only') {
      throw new AcpError('ACP_SESSION_INVALID', 'Codex ACP did not confirm read-only mode');
    }
    this.activeSessionId = sessionId;
    return sessionId;
  }

  async prompt(sessionId: string, prompt: string, signal: AbortSignal,
    onProgress?: (message: string) => void, idleMs = idleReminderMs()): Promise<AcpPromptResult> {
    if (sessionId !== this.activeSessionId) throw new AcpError('ACP_SESSION_INVALID', 'ACP session is not owned by this client');
    if (signal.aborted) return { cancelled: true, text: '' };
    const text: string[] = [];
    this.currentText = text;
    let reminder: NodeJS.Timeout | undefined;
    let last = '';
    const report = (message: string) => {
      if (signal.aborted || message === last) return;
      last = message;
      onProgress?.(message);
    };
    const watch = () => {
      clearTimeout(reminder);
      if (onProgress && idleMs > 0) {
        reminder = setTimeout(() => report(`已 ${Math.ceil(idleMs / 1000)} 秒未收到新进度，仍在等待，可手动取消`), idleMs);
        reminder.unref();
      }
    };
    this.activity = kind => {
      watch();
      if (kind === 'agent_message_chunk') report('正在生成报告');
      else if (kind === 'tool_call' || kind === 'tool_call_update') report('正在处理工具调用');
      else if (kind === 'agent_thought_chunk') report('正在分析');
      else report('正在处理任务');
    };
    watch();
    const request = this.transport.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: prompt }],
    });
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<'cancelled'>(resolve => {
      onAbort = () => resolve('cancelled');
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const outcome = await Promise.race([request.then(() => 'completed' as const), aborted]);
      if (outcome === 'cancelled') {
        this.transport.notify('session/cancel', { sessionId });
        await Promise.race([request.catch(() => undefined), delay(1500)]);
        return { cancelled: true, text: text.join('') };
      }
      return { cancelled: false, text: text.join('').trim() };
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
      clearTimeout(reminder);
      this.activity = undefined;
      this.currentText = undefined;
    }
  }

  stop(): Promise<void> { return this.transport.stop(); }

  private onNotification(message: { method?: string; params?: unknown }): void {
    if (message.method !== 'session/update' || !this.currentText) return;
    const params = message.params as SessionUpdate | undefined;
    if (!params || params.sessionId !== this.activeSessionId || !params.update?.sessionUpdate) return;
    this.activity?.(params.update.sessionUpdate);
    if (params.update.sessionUpdate !== 'agent_message_chunk') return;
    if (params.update.content?.type === 'text' && typeof params.update.content.text === 'string') {
      this.currentText.push(params.update.content.text);
    }
  }
}

function delay(ms: number): Promise<void> { return new Promise(resolve => setTimeout(resolve, ms)); }

function idleReminderMs(): number {
  const ms = Number(process.env.HUMAN_ACP_IDLE_REMINDER_MS ?? 120_000);
  return Number.isSafeInteger(ms) && ms >= 0 && ms <= 2_147_483_647 ? ms : 120_000;
}
