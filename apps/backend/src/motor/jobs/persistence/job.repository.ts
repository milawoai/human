import { rejectDeletedKey } from './job-history';
import { admissionLimit, managedStates } from '../persistence/job-queue.repository';
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { JobError } from '../jobs.errors';
import type { JobApproval, JobApprovalTarget, JobSnapshot, JobProgress, WorkerOutcome } from '../jobs.types';
import { parseSubmitJob, fingerprintJob } from '../core/job-input';
import { decideJobAdmission } from '../core/job-admission';
import { transitionJob, type JobTransition } from '../core/job-state';
import { jobDatabase, jobTransaction } from './job-database';
import { initializeJobSchema } from './job-schema';
import { jobSnapshot, storedSpec, type JobRow } from './job-row';
import { validateJobProgress } from '../core/job-progress';
import { insertJobResult, readJobResult } from './job-result';
import { assertJobOwner } from './job-owner-row';
import { DEFAULT_JOB_PROMPT_MAX_CHARS } from '../jobs.config';

export class JobRepository {
  private readonly db;
  private initialized = false;

  constructor(source: DataSource, private readonly ownerInstanceId: string, private readonly capacity = 5000,
    private readonly maxPromptChars = DEFAULT_JOB_PROMPT_MAX_CHARS, private readonly maxManagedJobs?: number) {
    this.db = jobDatabase(source);
    if (!ownerInstanceId.trim() || !Number.isSafeInteger(capacity) || capacity < 1
      || !Number.isSafeInteger(maxPromptChars) || maxPromptChars < 1) {
      throw new JobError('JOB_INVALID_INPUT', 'Invalid host identity or retention capacity');
    }
  }

  initialize(): void {
    this.initialized = false;
    initializeJobSchema(this.db);
    this.initialized = true;
  }

  /** Workspace authorization and proven host ownership must precede this internal API. */
  submit(scopeKey: string, value: unknown, now: number): { job: JobSnapshot; reused: boolean } {
    this.ready();
    if (!scopeKey.trim() || !Number.isSafeInteger(now) || now < 0) {
      throw new JobError('JOB_INVALID_INPUT', 'Invalid scope or timestamp');
    }
    const input = parseSubmitJob(value, this.maxPromptChars);
    const request = { scopeKey, idempotencyKey: input.idempotencyKey, specHash: fingerprintJob(input) };
    return jobTransaction(this.db, () => {
      rejectDeletedKey(this.db, scopeKey, input.idempotencyKey);
      const row = this.db.prepare('SELECT * FROM motor_jobs WHERE scope_key = ? AND idempotency_key = ?')
        .get(scopeKey, input.idempotencyKey) as JobRow | undefined;
      const busy = admissionLimit(this.db, this.maxManagedJobs);
      const decision = decideJobAdmission(request, row ? { scopeKey: row.scope_key,
        idempotencyKey: row.idempotency_key, specHash: row.spec_hash, jobId: row.job_id, state: row.state } : undefined, busy);
      if (decision.kind === 'reuse') return { job: jobSnapshot(row!), reused: true };
      assertJobOwner(this.db, this.ownerInstanceId);
      const count = this.db.prepare(`SELECT count(*) AS n FROM motor_jobs WHERE state NOT IN ${managedStates}`)
        .get() as { n: number };
      if (count.n >= this.capacity) throw new JobError('JOB_CAPACITY', 'Job retention limit reached; explicit maintenance is required');
      const jobId = randomUUID();
      this.db.prepare(`INSERT INTO motor_jobs (job_id, scope_key, idempotency_key, spec_hash, spec_json, kind,
        state, seq, owner_instance_id, created_at, enqueued_at) VALUES (?, ?, ?, ?, ?, ?, 'accepted', 1, ?, ?, ?)`)
        .run(jobId, scopeKey, input.idempotencyKey, request.specHash, JSON.stringify(input.spec), input.kind, this.ownerInstanceId, now, now);
      return { job: jobSnapshot(this.row(scopeKey, jobId)), reused: false };
    });
  }

  get(scopeKey: string, jobId: string): JobSnapshot {
    this.ready();
    const job = jobSnapshot(this.row(scopeKey, jobId));
    if (job.state === 'awaiting_approval') {
      job.awaitingApproval = this.db.prepare(`SELECT approval_id approvalId, operation, canonical_path path,
        expires_at expiresAt FROM motor_job_approvals WHERE job_id=? AND job_seq=? AND status='pending'`)
        .get(jobId, job.seq) as JobSnapshot['awaitingApproval'];
    }
    return job;
  }

  /** Safe event/internal snapshot without approval path fields. */
  eventSnapshot(scopeKey: string, jobId: string): JobSnapshot {
    this.ready();
    return jobSnapshot(this.row(scopeKey, jobId));
  }

  result(scopeKey: string, jobId: string) {
    this.ready();
    this.row(scopeKey, jobId); // scope/not-found validation before looking up results
    return readJobResult(this.db, jobId);
  }

  recoveryScope(jobId: string): string {
    this.ready();
    assertJobOwner(this.db, this.ownerInstanceId);
    const row = this.db.prepare('SELECT scope_key FROM motor_jobs WHERE job_id=? AND owner_instance_id=?')
      .get(jobId, this.ownerInstanceId) as { scope_key: string } | undefined;
    if (!row) throw new JobError('JOB_OWNER_MISMATCH', 'Job belongs to a different host instance');
    return row.scope_key;
  }

  executionSpec(scopeKey: string, jobId: string) {
    this.ready();
    return storedSpec(this.ownedRow(scopeKey, jobId));
  }

  reserveDurableTime(scope: string, jobId: string, initialMs: number, sliceMs: number): number {
    return jobTransaction(this.db, () => {
      this.ownedRow(scope, jobId);
      const remaining = this.db.prepare('SELECT durable_budget_ms FROM motor_jobs WHERE job_id=?').pluck().get(jobId) as number | null;
      const available = remaining ?? initialMs;
      const reserved = Math.min(available, sliceMs);
      this.db.prepare('UPDATE motor_jobs SET durable_budget_ms=? WHERE job_id=?').run(available - reserved, jobId);
      return reserved;
    });
  }

  refundDurableTime(scope: string, jobId: string, timeMs: number): void {
    jobTransaction(this.db, () => {
      this.ownedRow(scope, jobId);
      this.db.prepare('UPDATE motor_jobs SET durable_budget_ms=durable_budget_ms+? WHERE job_id=?').run(timeMs, jobId);
    });
  }

  beginApproval(scope: string, jobId: string, target: JobApprovalTarget, now: number, expiresAt: number) {
    this.ready();
    return jobTransaction(this.db, () => {
      const row = this.ownedRow(scope, jobId);
      const job = transitionJob(jobSnapshot(row), row.seq, { type: 'await-approval' }, now);
      const approval: JobApproval = { ...target, approvalId: randomUUID(), jobId, seq: job.seq, expiresAt };
      this.db.prepare(`INSERT INTO motor_job_approvals
        (approval_id,job_id,job_seq,operation,canonical_path,workspace_root,status,created_at,expires_at)
        VALUES (?,?,?,?,?,?,'pending',?,?)`).run(approval.approvalId, jobId, job.seq, target.operation,
        target.path, target.workspaceRoot, now, expiresAt);
      this.update(row, job);
      return { job: jobSnapshot(this.row(scope, jobId)), approval };
    });
  }

  finishApproval(scope: string, request: JobApproval, status: 'approved' | 'denied' | 'expired', now: number) {
    this.ready();
    return jobTransaction(this.db, () => {
      const row = this.ownedRow(scope, request.jobId);
      const job = transitionJob(jobSnapshot(row), request.seq, { type: 'resume-approval' }, now);
      const updated = this.db.prepare(`UPDATE motor_job_approvals SET status=?, decided_at=?, decision_source=?
        WHERE approval_id=? AND job_id=? AND job_seq=? AND status='pending'`)
        .run(status, now, status === 'expired' ? 'timeout' : 'electron', request.approvalId, request.jobId, request.seq);
      if (updated.changes !== 1) throw new JobError('JOB_STALE_VERSION', 'Approval is no longer pending');
      this.update(row, job);
      return jobSnapshot(this.row(scope, request.jobId));
    });
  }

  progress(scopeKey: string, jobId: string, update: JobProgress, now: number): JobSnapshot {
    this.ready();
    const progress = validateJobProgress(update);
    return jobTransaction(this.db, () => {
      const row = this.ownedRow(scopeKey, jobId);
      if (row.state !== 'running' && row.state !== 'cancelling') {
        throw new JobError('JOB_INVALID_TRANSITION', 'Only an active executor can update progress');
      }
      const current = jobSnapshot(row);
      if (!Number.isSafeInteger(now) || now < Math.max(current.createdAt, current.startedAt ?? 0, current.cancelRequestedAt ?? 0)
        || !Number.isSafeInteger(current.seq + 1)) throw new JobError('JOB_INVALID_INPUT', 'Invalid progress time or version');
      const next = { ...current, progress, seq: row.seq + 1 };
      this.update(row, next);
      return jobSnapshot(this.row(scopeKey, jobId));
    });
  }

  transition(scopeKey: string, jobId: string, seq: number, event: Exclude<JobTransition, { type: 'settle' }>, now: number): JobSnapshot {
    this.ready();
    return jobTransaction(this.db, () => {
      const row = this.ownedRow(scopeKey, jobId);
      const current = jobSnapshot(row);
      const next = transitionJob(current, seq, event, now);
      if (event.type === 'dispatch' && current.kind === 'agent-delegation') {
        const resourceKeys = ['agent:' + current.agentId];
        const intent = { fenceId: randomUUID(), resourceKeys, executionIdentity: { resourceKeys },
          reason: 'External execution has not confirmed termination', fencedAt: now };
        this.db.prepare('UPDATE motor_jobs SET fence_json=? WHERE job_id=?').run(JSON.stringify(intent), jobId);
      }
      if (event.type === 'continue') {
        const limit = admissionLimit(this.db, this.maxManagedJobs);
        if (limit) throw new JobError(limit === 'full' ? 'JOB_QUEUE_FULL' : 'JOB_BUSY', 'No admission capacity');
        this.db.prepare('UPDATE motor_jobs SET enqueued_at=? WHERE job_id=?').run(now, jobId);
      }
      if (row.state === 'awaiting_approval' && event.type === 'cancel') {
        this.db.prepare("UPDATE motor_job_approvals SET status='invalidated', decided_at=? WHERE job_id=? AND status='pending'")
          .run(now, jobId);
      }
      if (next !== current) {
        this.update(row, next);
        return jobSnapshot(this.row(scopeKey, jobId));
      }
      return current;
    });
  }

  recordExternalProcess(scope: string, id: string, pid: number, processGroup: boolean) {
    jobTransaction(this.db, () => {
      this.ownedRow(scope, id);
      const saved = this.db.prepare(`UPDATE motor_jobs SET fence_json=json_set(fence_json,
        '$.executionIdentity.pid',?, '$.executionIdentity.processGroupId',?, '$.executionIdentity.observedAt',?)
        WHERE job_id=? AND kind='agent-delegation' AND state='running' AND fence_json IS NOT NULL`)
        .run(pid, processGroup ? pid : null, Date.now(), id);
      if (!saved.changes) throw new JobError('JOB_STALE_VERSION', 'External execution intent changed');
    });
  }

  settle(scopeKey: string, jobId: string, seq: number, outcome: WorkerOutcome, now: number): JobSnapshot {
    this.ready();
    return jobTransaction(this.db, () => {
      const row = this.ownedRow(scopeKey, jobId);
      // Validate lifecycle/CAS before allocating any result record.
      const next = transitionJob(jobSnapshot(row), seq, { type: 'settle', outcome: outcome.outcome, error: outcome.error }, now);
      next.resultRef = insertJobResult(this.db, jobId, outcome, now);
      if (row.kind === 'agent-delegation') this.db.prepare('UPDATE motor_jobs SET fence_json=NULL WHERE job_id=?').run(jobId);
      this.update(row, next);
      return jobSnapshot(this.row(scopeKey, jobId));
    });
  }

  private ready(): void {
    if (!this.initialized) throw new JobError('JOB_SCHEMA_INCOMPATIBLE', 'Job schema has not been validated');
    if (this.db.inTransaction) throw new JobError('JOB_STORAGE_BUSY', 'Another operation owns the shared transaction');
  }

  private row(scopeKey: string, jobId: string): JobRow {
    const row = this.db.prepare('SELECT * FROM motor_jobs WHERE job_id = ? AND scope_key = ?').get(jobId, scopeKey) as JobRow | undefined;
    if (!row && this.db.prepare('SELECT 1 FROM motor_job_deletions WHERE job_id=? AND scope_key=?').get(jobId, scopeKey)) {
      throw new JobError('JOB_DELETED', '任务记录已删除');
    }
    if (!row) throw new JobError('JOB_NOT_FOUND', 'Job not found in this scope');
    return row;
  }

  private ownedRow(scopeKey: string, jobId: string): JobRow {
    assertJobOwner(this.db, this.ownerInstanceId);
    const row = this.row(scopeKey, jobId);
    if (row.owner_instance_id !== this.ownerInstanceId) throw new JobError('JOB_OWNER_MISMATCH', 'Job belongs to a different host instance');
    return row;
  }

  private update(row: JobRow, next: JobSnapshot): void {
    const result = this.db.prepare(`UPDATE motor_jobs SET waiting_json = ?, state = ?, seq = ?, started_at = ?, finished_at = ?,
      cancel_requested_at = ?, result_ref = ?, error_json = ?, reason = ?, progress_json = ?
      WHERE job_id = ? AND scope_key = ? AND state = ? AND seq = ? AND owner_instance_id = ?`)
      .run(next.state === 'awaiting_approval' ? JSON.stringify({ kind: 'approval', since: Date.now() }) : null,
        next.state, next.seq, next.startedAt ?? null, next.finishedAt ?? null, next.cancelRequestedAt ?? null,
        next.resultRef ?? null, next.error ? JSON.stringify(next.error) : null, next.reason ?? null,
        next.progress ? JSON.stringify(next.progress) : null,
        row.job_id, row.scope_key, row.state, row.seq, this.ownerInstanceId);
    if (result.changes !== 1) throw new JobError('JOB_STALE_VERSION', 'Job owner or state changed before commit');
  }
}
