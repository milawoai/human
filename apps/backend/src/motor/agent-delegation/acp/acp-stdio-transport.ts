import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AcpAgentProfile } from './acp-agent-profile';
import { AcpError, acpMethodError } from './acp-errors';

const MAX_MESSAGE_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60_000;

interface RpcMessage { jsonrpc: '2.0'; id?: string | number; method?: string; params?: unknown; result?: unknown; error?: { code?: number; message?: string } }
interface PendingRequest { method: string; resolve(value: unknown): void; reject(error: Error): void; timer?: NodeJS.Timeout }
interface LaunchOptions {
  cwd: string;
  onNotification?(message: RpcMessage): void;
  onRequest?(method: string, params: unknown): Promise<unknown>;
}

/** Generic ACP v1 stdio transport. It knows no Agent names or profile-specific flags. */
export class AcpStdioTransport {
  private child?: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<string | number, PendingRequest>();
  private lineBuffer = Buffer.alloc(0);
  private closed?: Promise<void>;
  private stderrBytes = 0;
  private readonly processGroup = process.platform !== 'win32';

  constructor(private readonly profile: AcpAgentProfile, private readonly options: LaunchOptions) {}

  start(recordProcess?: (pid: number, group: boolean) => void): void {
    if (this.child) throw new Error('ACP transport already started');
    this.child = spawn(this.profile.executable, [...this.profile.args], {
      cwd: this.options.cwd,
      env: { ...this.profile.env },
      shell: false,
      detached: this.processGroup,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.closed = new Promise(resolve => this.child!.once('close', () => resolve()));
    this.child.stdin.on('error', () => this.failAll(new AcpError('ACP_WRITE_FAILED', 'ACP request stream closed')));
    this.child.stdout.on('data', chunk => this.onStdout(Buffer.from(chunk)));
    this.child.stderr.on('data', chunk => {
      const length = Buffer.byteLength(chunk);
      this.stderrBytes += length;
      // Deliberately discard stderr contents: MCP/Agent diagnostics may contain credentials.
    });
    this.child.once('error', error => this.failAll(new AcpError('ACP_START_FAILED', `ACP process could not start (${(error as NodeJS.ErrnoException).code ?? error.name})`)));
    this.child.once('close', (code, signal) => {
      this.failAll(new AcpError('ACP_PROCESS_EXITED', `ACP process exited (code=${code ?? 'none'}, signal=${signal ?? 'none'}, stderrBytes=${this.stderrBytes})`));
    });
    if (this.child.pid) recordProcess?.(this.child.pid, this.processGroup);
  }

  request(method: string, params: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (!this.child || this.child.killed || !this.child.stdin.writable) return Promise.reject(new AcpError('ACP_UNAVAILABLE', 'ACP process is not available'));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      // Prompt lifetime belongs to the Job. Handshake requests still have a deadline.
      const timer = method === 'session/prompt' ? undefined : setTimeout(() => {
        this.pending.delete(id);
        reject(new AcpError('ACP_REQUEST_TIMEOUT', `ACP ${method} 超时（${timeoutMs} ms）`));
      }, timeoutMs);
      timer?.unref();
      this.pending.set(id, { method, resolve, reject, timer });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown): void { this.write({ jsonrpc: '2.0', method, params }); }

  async stop(timeoutMs = 1500): Promise<void> {
    const child = this.child;
    if (!child) return;
    child.stdin.end();
    if (this.closed) {
      const stopped = await Promise.race([this.closed.then(() => true), delay(timeoutMs).then(() => false)]);
      if (!stopped) {
        this.signalTree('SIGTERM');
        const terminated = await Promise.race([this.closed.then(() => true), delay(timeoutMs).then(() => false)]);
        if (!terminated) {
          this.signalTree('SIGKILL');
          await this.closed; // Never release a scheduler lease on a signal alone.
        }
      }
    }
    this.child = undefined;
    this.failAll(new AcpError('ACP_STOPPED', 'ACP transport stopped'));
  }

  private onStdout(chunk: Buffer): void {
    this.lineBuffer = Buffer.concat([this.lineBuffer, chunk]);
    if (this.lineBuffer.length > MAX_MESSAGE_BYTES && !this.lineBuffer.includes(0x0a)) {
      this.failProtocol('ACP message exceeds size limit'); return;
    }
    let newline: number;
    while ((newline = this.lineBuffer.indexOf(0x0a)) >= 0) {
      const line = this.lineBuffer.subarray(0, newline);
      this.lineBuffer = this.lineBuffer.subarray(newline + 1);
      if (line.length > MAX_MESSAGE_BYTES) { this.failProtocol('ACP message exceeds size limit'); return; }
      if (line.length) this.onMessage(line);
    }
    if (this.lineBuffer.length > MAX_MESSAGE_BYTES) this.failProtocol('ACP message exceeds size limit');
  }

  private onMessage(line: Buffer): void {
    let message: RpcMessage;
    try { message = JSON.parse(line.toString('utf8')) as RpcMessage; }
    catch { this.failProtocol('ACP agent wrote malformed JSON'); return; }
    if (!message || message.jsonrpc !== '2.0') { this.failProtocol('ACP agent wrote an invalid JSON-RPC envelope'); return; }
    if (message.id !== undefined && !message.method) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id); clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(acpMethodError(pending.method, message.error.code, message.error.message));
      }
      else pending.resolve(message.result);
      return;
    }
    if (message.method && message.id !== undefined) {
      void this.handleAgentRequest(message);
      return;
    }
    try { this.options.onNotification?.(message); } catch { /* observer failures do not corrupt ACP framing */ }
  }

  private async handleAgentRequest(message: RpcMessage): Promise<void> {
    const id = message.id;
    if (message.method === 'session/request_permission') {
      try {
        const result = await this.options.onRequest?.(message.method, message.params);
        this.write({ jsonrpc: '2.0', id, result: result ?? { outcome: { outcome: 'cancelled' } } });
      } catch {
        // Permission callback failures always deny; never leave the Agent waiting or fail open.
        this.write({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'cancelled' } } });
      }
      return;
    }
    this.write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method is not supported by Human ACP Host' } });
  }

  private write(message: RpcMessage): void {
    try { this.child?.stdin.write(`${JSON.stringify(message)}\n`); }
    catch { this.failAll(new AcpError('ACP_WRITE_FAILED', 'ACP request could not be written')); }
  }

  private failProtocol(message: string): void {
    this.failAll(new AcpError('ACP_PROTOCOL_ERROR', message));
    this.signalTree('SIGTERM');
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
  }

  private signalTree(signal: NodeJS.Signals): void {
    if (this.processGroup && this.child?.pid) {
      try { process.kill(-this.child.pid, signal); return; } catch { /* fall back to direct child */ }
    }
    try { this.child?.kill(signal); } catch { /* process has already exited */ }
  }
}

function delay(ms: number): Promise<void> { return new Promise(resolve => setTimeout(resolve, ms)); }
