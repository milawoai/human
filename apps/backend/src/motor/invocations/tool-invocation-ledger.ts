import { saveToolReport, readToolReport, reportSummary, type ReportPolicy } from './tool-report';
import { ToolProcesses, identifyProcess } from '../motor-tool-runner/core/tool-processes';
import { Injectable, Optional } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import Sqlite from 'better-sqlite3';
import { DataSource } from 'typeorm';
import { jobDatabase } from '../jobs/persistence/job-database';
import { runtimeIdentity } from '../../runtime/identity';
import type { ToolResult } from '../motor-tool-runner/core/tool-descriptor';

export type ToolCaller =
  | { principal: 'user'; jobId?: string; stepId?: string }
  | { principal: 'agent'; runId: string }
  | { principal: 'automation'; ruleId: string }
  | { principal: 'system' };

import { ToolPolicy } from '../policy/tool-policy';
type Request = {
  cancelJob?: () => void;
  reportPolicy?: ReportPolicy;
  argsDigest?: string;
  ownerBridge?: boolean;
  caller: ToolCaller;
  toolId: string;
  capability: string;
  sessionId?: string;
  toolCallId?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  cancellable: boolean;
};

export interface InvocationHandle {
  diagnostic?: string;
  caller: ToolCaller;
  id: string;
  signal: AbortSignal;
  running(): void;
  progress(completed: number, total: number): void;
}

interface InvocationRow {
  invocationId: string;
  principal: ToolCaller['principal'];
  toolId: string;
  capability: string;
  sessionId: string;
  runId: string | null;
  ruleId: string | null;
  toolCallId: string | null;
  jobId: string | null;
  stepId: string | null;
  state:
    'waiting' | 'running' | 'cancelling' | 'timing_out' | 'cancelled' | 'succeeded' | 'failed' | 'unknown';
  startedAt: number;
  finishedAt: number | null;
  errorCode: string | null;
  elapsedMs: number;
  completed: number | null;
  total: number | null;
}

type Active = {
  request: Request;
  veto?: boolean;
  dispatched: boolean;
  controller: AbortController;
  cancellable: boolean;
  job: boolean;
  stopping?: 'cancelled' | 'timeout';
};

const columns = `invocation_id AS invocationId, principal, tool_id AS toolId, capability,
  session_id AS sessionId, run_id AS runId, rule_id AS ruleId, tool_call_id AS toolCallId,
  job_id AS jobId, step_id AS stepId, state, started_at AS startedAt, finished_at AS finishedAt,
  completed, total, error_code AS errorCode, max(0,coalesce(finished_at,?) - started_at) AS elapsedMs`;

// Only metadata crosses the persistence boundary. A provider result belongs to its caller.
@Injectable()
export class ToolInvocationLedger {
  readonly policy: ToolPolicy;
  readonly processes: ToolProcesses;
  private hostStart?: string;
  private readonly db: Sqlite.Database;
  private readonly ownsConnection: boolean;
  private readonly active = new Map<string, Active>();
  private readonly reports = new Map<string, { path?: string; detail?: string }>();
  private readonly results = new Map<string, { data: unknown; expires: number }>();
  private closing = false;
  private readonly pending = new Set<Promise<ToolResult>>();
  private readonly scope = createHash('sha256')
    .update(JSON.stringify([process.getuid?.() ?? 'local', runtimeIdentity.deploymentId]))
    .digest('hex');

  constructor(@Optional() source?: DataSource) {
    // Standalone Motor tests don't boot TypeORM. The application shares motor.db with Jobs.
    this.ownsConnection = !source;
    this.db = source ? jobDatabase(source) : new Sqlite(':memory:');
    this.processes = new ToolProcesses(this.db, this.scope);
    this.policy = new ToolPolicy(this.db, this.scope);
    this.db.exec(`CREATE TABLE IF NOT EXISTS tool_invocations (
      invocation_id TEXT PRIMARY KEY, scope_key TEXT NOT NULL, host_id TEXT NOT NULL, host_pid INTEGER NOT NULL,
      principal TEXT NOT NULL, tool_id TEXT NOT NULL, capability TEXT NOT NULL,
      session_id TEXT, run_id TEXT, rule_id TEXT, tool_call_id TEXT, job_id TEXT, step_id TEXT,
      state TEXT NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER, error_code TEXT
    );
    CREATE INDEX IF NOT EXISTS tool_invocations_job ON tool_invocations(scope_key, job_id);
    CREATE INDEX IF NOT EXISTS tool_invocations_history ON tool_invocations(scope_key, started_at DESC);
    CREATE INDEX IF NOT EXISTS tool_invocations_active ON tool_invocations(scope_key, host_id) WHERE finished_at IS NULL;`);
    const fields = this.db.pragma('table_info(tool_invocations)') as { name: string }[];
    for (const field of ['completed', 'total']) {
      if (!fields.some((column) => column.name === field))
        this.db.exec('ALTER TABLE tool_invocations ADD COLUMN ' + field + ' INTEGER');
    }
    if (!fields.some((column) => column.name === 'host_start_time'))
      this.db.exec('ALTER TABLE tool_invocations ADD COLUMN host_start_time TEXT');
    const pending = this.db
      .prepare(
        'SELECT DISTINCT host_id, host_pid, host_start_time FROM tool_invocations WHERE scope_key=? AND finished_at IS NULL',
      )
      .all(this.scope) as { host_id: string; host_pid: number; host_start_time: string | null }[];
    for (const row of pending) {
      try {
        if (row.host_id === runtimeIdentity.instanceId && row.host_pid === process.pid) continue;
        process.kill(row.host_pid, 0);
        const identity = identifyProcess(row.host_pid);
        if (identity && identity.startTime === row.host_start_time) continue;
      } catch (error) {
        if (!['ESRCH', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) continue;
      }
      this.db
        .prepare(
          `UPDATE tool_invocations SET state='unknown', finished_at=?, error_code='HOST_LOST'
          WHERE scope_key=? AND host_id=? AND finished_at IS NULL`,
        )
        .run(Date.now(), this.scope, row.host_id);
    }
  }

  private stop(id: string, reason: 'cancelled' | 'timeout') {
    const entry = this.active.get(id);
    if (!entry || entry.stopping) return;
    entry.stopping = reason;
    try {
      this.db
        .prepare('UPDATE tool_invocations SET state=? WHERE invocation_id=? AND finished_at IS NULL')
        .run(reason === 'timeout' ? 'timing_out' : 'cancelling', id);
    } catch {
      // A diagnostic write failure must not prevent cancellation or escape an abort listener.
      if (!this.closing) console.warn('tool_invocations: stop transition unavailable');
    } finally {
      entry.controller.abort();
    }
  }

  activeFor(toolId: string) {
    return this.db
      .prepare(
        `SELECT ${columns} FROM tool_invocations
      WHERE scope_key=? AND tool_id=? AND finished_at IS NULL ORDER BY started_at`,
      )
      .all(Date.now(), this.scope, toolId)
      .map((row) => this.view(row));
  }

  cancel(id: string) {
    const entry = this.active.get(id);
    if (!entry) throw Error('INVOCATION_NOT_ACTIVE');
    if (entry.job) throw Error('USE_JOB_CANCEL');
    if (entry.dispatched && !entry.cancellable) throw Error('NOT_CANCELLABLE');
    if (entry.request.cancelJob && !entry.stopping) entry.request.cancelJob();
    if (!entry.stopping) entry.veto = this.policy.suppress(id, entry.request);
    this.stop(id, 'cancelled');
    return this.get(id);
  }

  private view(row: unknown) {
    if (!row) throw Error('INVOCATION_NOT_FOUND');
    const record = row as InvocationRow;
    const active = this.active.get(record.invocationId);
    return {
      ...record,
      cancellable: !!active && !active.job && (!active.dispatched || active.cancellable) && !active.stopping,
    };
  }

  list() {
    // Never hide a live call behind a flood of short completed invocations.
    const now = Date.now();
    const rows = this.db
      .prepare(
        `SELECT ${columns} FROM tool_invocations WHERE scope_key=? AND finished_at IS NULL
      ORDER BY started_at DESC`,
      )
      .all(now, this.scope);
    const recent = this.db
      .prepare(
        `SELECT ${columns} FROM tool_invocations WHERE scope_key=? AND finished_at IS NOT NULL
      ORDER BY started_at DESC, rowid DESC LIMIT 100`,
      )
      .all(now, this.scope);
    return [...rows, ...recent].map((row) => this.view(row));
  }

  get(id: string) {
    return this.view(
      this.db
        .prepare(`SELECT ${columns} FROM tool_invocations WHERE scope_key=? AND invocation_id=?`)
        .get(Date.now(), this.scope, id),
    );
  }

  private deleted(jobId: string | null) {
    return jobId && !this.db.memory && this.db.prepare(
      'SELECT 1 FROM motor_job_deletions WHERE scope_key=? AND job_id=?',
    ).get(this.scope, jobId);
  }

  ownerDetail(id: string) {
    const row = this.get(id);
    if (this.deleted(row.jobId)) throw Error('INVOCATION_NOT_FOUND');
    const cached = this.reports.get(id);
    const report = cached && !cached.path ? cached : (row.principal === 'user' && row.finishedAt && !this.db.memory
      ? readToolReport(this.db.name, this.scope, row.finishedAt, id) : undefined);
    return report ? { ...row, report } : row;
  }

  ownerJobReports(jobId: string) {
    const rows = this.db.prepare(`SELECT invocation_id AS id FROM tool_invocations
      WHERE scope_key=? AND principal='user' AND job_id=? AND finished_at IS NOT NULL
      ORDER BY started_at DESC LIMIT 20`).all(this.scope, jobId) as { id: string }[];
    return rows.map(({id}) => this.ownerDetail(id));
  }

  ownerResult(id: string) {
    const item = this.results.get(id);
    if (!item || item.expires <= Date.now() || this.deleted(this.get(id).jobId)) {
      this.results.delete(id);
      throw Error('RESULT_UNAVAILABLE');
    }
    return item.data;
  }

  start(request: Request, execute: (handle: InvocationHandle) => Promise<ToolResult>) {
    if (this.closing || this.db.inTransaction) throw Error('INVOCATION_STORAGE_BUSY');
    const id = randomUUID();
    const caller = request.caller;
    const jobId = caller.principal === 'user' ? caller.jobId : undefined;
    const entry: Active = {
      dispatched: false,
      request,
      controller: new AbortController(),
      cancellable: request.cancellable,
      job: !!jobId && !request.cancelJob,
    };
    this.db
      .prepare(
        `INSERT INTO tool_invocations
      (invocation_id,scope_key,host_id,host_pid,principal,tool_id,capability,session_id,run_id,rule_id,
       tool_call_id,job_id,step_id,state,started_at,host_start_time) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'waiting',?,?)`,
      )
      .run(
        id,
        this.scope,
        runtimeIdentity.instanceId,
        process.pid,
        caller.principal,
        request.toolId,
        request.capability,
        request.sessionId ?? id,
        caller.principal === 'agent' ? caller.runId : null,
        caller.principal === 'automation' ? caller.ruleId : null,
        request.toolCallId ?? null,
        jobId ?? null,
        caller.principal === 'user' ? (caller.stepId ?? null) : null,
        Date.now(),
        (this.hostStart ??= identifyProcess(process.pid)?.startTime ?? ''),
      );
    this.active.set(id, entry);
    const abort = () => this.stop(id, 'cancelled');
    if (request.signal?.aborted) abort();
    else request.signal?.addEventListener('abort', abort, { once: true });
    let timer: NodeJS.Timeout | undefined;
    const handle = {
      caller,
      id,
      signal: entry.controller.signal,
      progress: (completed: number, total: number) => {
        if (
          !this.active.has(id) ||
          !Number.isSafeInteger(completed) ||
          !Number.isSafeInteger(total) ||
          completed < 0 ||
          total < completed
        )
          return;
        this.db
          .prepare(
            `UPDATE tool_invocations SET completed=?, total=? WHERE invocation_id=?
          AND (completed IS NULL OR completed<=?) AND finished_at IS NULL`,
          )
          .run(completed, total, id, completed);
      },
      running: () => {
        // No await between the final withdrawal check and the dispatch transition.
        entry.controller.signal.throwIfAborted();
        entry.dispatched = true;
        if (request.timeoutMs) timer = setTimeout(() => this.stop(id, 'timeout'), request.timeoutMs);
        this.db
          .prepare("UPDATE tool_invocations SET state='running' WHERE invocation_id=? AND state='waiting'")
          .run(id);
      },
    };
    const settle = async () => {
      let result: ToolResult;
      try {
        result = await execute(handle);
      } catch {
        result = { success: false, error: { code: 'EXECUTION_ERROR', message: '工具执行失败' } };
      } finally {
        if (timer) clearTimeout(timer);
        request.signal?.removeEventListener('abort', abort);
        this.active.delete(id);
      }
      const direct = caller.principal === 'user' && !!request.cancelJob;
      if (entry.stopping) {
        const timedOut = entry.stopping === 'timeout';
        result = {
          success: false,
          error: {
            code: timedOut ? 'TOOL_TIMEOUT' : entry.veto ? 'USER_STOPPED' : 'CANCELLED',
            message: timedOut
              ? '工具调用超时'
              : entry.veto
                ? '用户已停止，已完成的操作不会自动撤销'
                : '工具调用已取消',
          },
        };
      }
      if (direct && result.success && Buffer.byteLength(JSON.stringify(result.data) ?? '') > 65536)
        result = { success: false, error: { code: 'OUTPUT_LIMIT', message: '工具结果过大' } };
      const code = result.error?.code;
      const state = entry.stopping === 'cancelled' || (direct && code === 'CANCELLED') ? 'cancelled' : result.success ? 'succeeded' : 'failed';
      if (this.closing && !this.db.open) return result;
      this.db
        .prepare(
          'UPDATE tool_invocations SET state=?, finished_at=?, error_code=? WHERE invocation_id=? AND finished_at IS NULL',
        )
        .run(
          state,
          Date.now(),
          result.success ? null : code && /^[A-Z0-9_]{1,64}$/.test(code) ? code : 'EXECUTION_ERROR',
          id,
        );
      if (!this.closing && caller.principal === 'user' && !request.ownerBridge && request.reportPolicy) {
        let detail: string | undefined;
        let path: string | undefined;
        try {
          const row = this.get(id);
          const summary = reportSummary(request.reportPolicy, result.success ? undefined : result.error?.message,
            result.success ? result.data : undefined);
          detail = summary.detail;
          if (!this.db.memory) path = saveToolReport(this.db.name, this.scope, {
            invocationId: id, startedAt: row.startedAt, finishedAt: row.finishedAt!, elapsedMs: row.elapsedMs,
            toolId: row.toolId, capability: row.capability, jobId: row.jobId, stepId: row.stepId,
            state, errorCode: row.errorCode, ...summary,
          });
        } catch {
          console.warn('工具报告未保存', id);
        }
        if (this.reports.size >= 100) this.reports.delete(this.reports.keys().next().value!);
        this.reports.set(id, { path, detail });
      }
      if (!this.closing && direct && result.success) {
        if (this.results.size >= 100) this.results.delete(this.results.keys().next().value!);
        this.results.set(id, { data: result.data, expires: Date.now() + 30 * 60000 });
      }
      return result;
    };
    const completion = settle();
    this.pending.add(completion);
    const remove = () => this.pending.delete(completion);
    void completion.then(remove, remove);
    return { invocationId: id, completion };
  }

  async onModuleDestroy() {
    this.closing = true;
    for (const [id, entry] of this.active) {
      if (!entry.job && (!entry.dispatched || entry.cancellable)) this.stop(id, 'cancelled');
    }
    this.reports.clear();
    this.results.clear();
    if (this.pending.size) {
      // Bound shutdown, not the provider promise. A late exit must not free a live lease early.
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.allSettled(this.pending),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 3000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      if (this.pending.size && this.db.open) {
        this.db
          .prepare(
            "UPDATE tool_invocations SET state='unknown', finished_at=?, error_code='HOST_CLOSED' WHERE host_id=? AND finished_at IS NULL",
          )
          .run(Date.now(), runtimeIdentity.instanceId);
      }
    }
    if (this.db.memory && this.db.open && !this.pending.size && this.ownsConnection) this.db.close();
  }
}
