import type { ResourceBusyInfo } from '../../resources/resource.types';
import type { Database } from 'better-sqlite3';
import { JobError } from '../jobs.errors';
import type { JobFailure, JobFenceInfo, JobProgress, JobState, StoredJobKind, UnitCapabilities, WaitingSnapshot } from '../jobs.types';
import { insertJobResult } from './job-result';
import { assertJobOwner } from './job-owner-row';
import { jobTransaction } from './job-database';
import { parseWaitingSnapshot } from './job-row';

const managed = new Set(['accepted', 'running', 'awaiting_approval', 'cancelling', 'timing_out']);
export const managedStates = `('${[...managed].join("','")}')`;
export function isManagedState(state: string): boolean { return managed.has(state); }

// Standalone legacy stores can still opt into single-slot admission by omitting max.
export function admissionLimit(db: Database, max?: number): boolean | 'full' {
  if (max === undefined) {
    return !!db.prepare(`SELECT 1 FROM motor_jobs WHERE state IN ${managedStates} OR execution_fenced=1 LIMIT 1`).get();
  }
  if (!Number.isSafeInteger(max) || max < 1) throw new RangeError('Invalid queue capacity');
  const count = db.prepare(`SELECT count(*) FROM motor_jobs WHERE state IN ${managedStates}`).pluck().get() as number;
  return count >= max ? 'full' : false;
}

export interface ExecutionFence {
  fenceId: string;
  resourceKeys: string[];
  executionIdentity: unknown;
  reason: string;
  fencedAt: number;
}

interface QueueRow {
  jobId: string; kind: StoredJobKind; agentId: string | null; state: JobState; seq: number;
  createdAt: number; enqueuedAt: number; startedAt: number | null; finishedAt: number | null;
  cancelRequestedAt: number | null; timeoutRequestedAt: number | null;
  source: 'conversation' | 'test' | 'toolbox' | null; currentStepId: string | null;
  waiting: string | null; capabilities: string | null;
  reason: string | null; error: string | null; progress: string | null;
  executionFenced: number; fenceJson: string | null;
}

function parseFenceInfo(raw: string | null): JobFenceInfo | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<ExecutionFence>;
    if (!parsed?.fenceId || !Array.isArray(parsed.resourceKeys) || !parsed.resourceKeys.length
      || !parsed.resourceKeys.every(key => typeof key === 'string' && key.trim())) {
      return undefined;
    }
    const identity = parsed.executionIdentity && typeof parsed.executionIdentity === 'object'
      ? (parsed.executionIdentity as { pid?: unknown; processGroupId?: unknown })
      : undefined;
    const pid = typeof identity?.pid === 'number' && Number.isSafeInteger(identity.pid) && identity.pid > 0
      ? identity.pid : undefined;
    const processGroupId = typeof identity?.processGroupId === 'number' && Number.isSafeInteger(identity.processGroupId) && identity.processGroupId > 0
      ? identity.processGroupId : undefined;
    return {
      fenceId: String(parsed.fenceId),
      resourceKeys: [...parsed.resourceKeys],
      fencedAt: typeof parsed.fencedAt === 'number' && Number.isSafeInteger(parsed.fencedAt) ? parsed.fencedAt : 0,
      reason: typeof parsed.reason === 'string' ? parsed.reason : 'Execution outcome could not be confirmed',
      ...(pid === undefined ? {} : { pid }),
      ...(processGroupId === undefined ? {} : { processGroupId }),
    };
  } catch {
    return undefined;
  }
}

// Pending alone is insufficient: a predecessor may still be running.
const currentStep = `SELECT s.step_id FROM motor_job_plan_steps s WHERE s.job_id=j.job_id
  AND s.state <> 'succeeded' ORDER BY s.position LIMIT 1`;
export const eligibleJobPredicate = `j.execution_fenced=0 AND j.cancel_requested_at IS NULL AND j.fence_json IS NULL AND (
  (j.kind <> 'execution-plan' AND j.state='accepted' AND (j.started_at IS NULL OR j.kind='pi-workspace-durable')) OR
  (j.kind='execution-plan' AND j.state IN ('accepted','running')
    AND EXISTS (SELECT 1 FROM motor_job_plan_steps p WHERE p.job_id=j.job_id
      AND p.state='pending' AND p.step_id=(${currentStep}))
    AND NOT EXISTS (SELECT 1 FROM motor_job_plan_steps p WHERE p.job_id=j.job_id
      AND (p.state NOT IN ('pending','succeeded') OR
        (p.state='pending' AND (p.attempt<>0 OR p.execution_key IS NOT NULL OR p.execution_identity_json IS NOT NULL)))))
)`;
const eligible = eligibleJobPredicate;

export class JobQueueRepository {
  constructor(private readonly db: Database) {}

  isDispatchable(jobId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM motor_jobs j WHERE j.job_id=? AND ${eligible}`).get(jobId);
  }

  /** A continued Durable run is authorized only in the live host; takeover must reconcile it again. */
  canRecoverPending(jobId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM motor_jobs j WHERE j.job_id=? AND ${eligible}
      AND (j.kind='execution-plan' OR j.started_at IS NULL)`).get(jobId);
  }

  listDispatchableCandidates() {
    return this.db.prepare(`SELECT j.job_id jobId,j.scope_key scopeKey,j.kind,j.seq,j.enqueued_at enqueuedAt,
      (${currentStep}) stepId FROM motor_jobs j WHERE ${eligible}
      ORDER BY j.enqueued_at,j.created_at,j.rowid`).all() as Array<{
        jobId: string; scopeKey: string; kind: string; seq: number; enqueuedAt: number; stepId: string | null;
      }>;
  }

  wait(owner: string, item: { jobId: string; seq: number; stepId: string | null },
    kind: 'global_capacity' | 'resource_busy', busy?: ResourceBusyInfo, aheadCount?: number):
    { since: number; changed: boolean; seq: number } | undefined {
    return jobTransaction(this.db, () => {
      assertJobOwner(this.db, owner);
      const row = this.db.prepare(`SELECT waiting_json FROM motor_jobs j WHERE job_id=? AND seq=?
        AND owner_instance_id=? AND ${eligible}`).get(item.jobId, item.seq, owner) as { waiting_json: string | null } | undefined;
      if (!row) return;
      const previous = JSON.parse(row.waiting_json ?? 'null') as WaitingSnapshot | null;
      const stepId = item.stepId ?? undefined;
      const since: number = previous?.kind === kind
        && previous.resourceKey === busy?.key
        && previous.stepId === stepId
        ? previous.since
        : Date.now();
      const blockerSummary = busy && (busy.fenced ? 'fenced' : busy.drainingCount ? 'draining'
        : busy.interactiveWaitingCount ? 'interactive' : 'occupied');
      const waiting = JSON.stringify({ kind, since, resourceKey: busy?.key, stepId, aheadCount, blockerSummary });
      if (waiting === row.waiting_json) return { since, changed: false, seq: item.seq };
      const nextSeq = item.seq + 1;
      const updated = this.db.prepare('UPDATE motor_jobs SET waiting_json=?,seq=? WHERE job_id=? AND seq=? AND owner_instance_id=?')
        .run(waiting, nextSeq, item.jobId, item.seq, owner);
      if (updated.changes !== 1) return;
      return { since, changed: true, seq: nextSeq };
    });
  }

  countManaged(): number {
    return this.db.prepare(`SELECT count(*) FROM motor_jobs WHERE state IN ${managedStates}`).pluck().get() as number;
  }

  listByScope(scopeKey: string, recent = 50, historyIds?: string[]) {
    if (!Number.isSafeInteger(recent) || recent < 0) throw new RangeError('Invalid history limit');
    const window = historyIds
      ? "j.state NOT IN ('succeeded','failed','cancelled') OR j.job_id IN (SELECT value FROM json_each(?))"
      : `j.finished_at IS NULL OR j.execution_fenced=1 OR j.job_id IN
        (SELECT job_id FROM motor_jobs WHERE scope_key=? AND finished_at IS NOT NULL
         ORDER BY finished_at DESC,rowid DESC LIMIT ?)`;
    const rows = this.db.prepare(`SELECT j.job_id jobId,j.kind,
      CASE WHEN j.kind='agent-delegation' THEN json_extract(j.spec_json,'$.agentId') END agentId,
      j.state,j.seq,j.created_at createdAt,COALESCE(j.enqueued_at,j.created_at) enqueuedAt,
      j.started_at startedAt,j.finished_at finishedAt,j.cancel_requested_at cancelRequestedAt,
      j.timeout_requested_at timeoutRequestedAt,
      j.waiting_json waiting,j.capabilities_json capabilities,
      j.reason,j.error_json error,j.progress_json progress,
      j.execution_fenced executionFenced,j.fence_json fenceJson,
      (SELECT json_extract(p.source_json,'$.kind') FROM motor_job_plans p WHERE p.job_id=j.job_id) source,
      CASE WHEN j.state IN ${managedStates} THEN (${currentStep}) END currentStepId
      FROM motor_jobs j WHERE j.scope_key=? AND (${window})
      ORDER BY j.finished_at IS NOT NULL,j.finished_at DESC,j.enqueued_at,j.created_at,j.rowid`)
      .all(scopeKey, ...(historyIds ? [JSON.stringify(historyIds)] : [scopeKey, recent])) as QueueRow[];
    return rows.map(row => {
      const waiting = parseWaitingSnapshot(row.waiting);
      const capabilities = row.capabilities ? (JSON.parse(row.capabilities) as UnitCapabilities) : undefined;
      const fence = row.executionFenced === 1 ? parseFenceInfo(row.fenceJson) : undefined;
      return {
        jobId: row.jobId,
        kind: row.kind,
        ...(row.agentId === null ? {} : { agentId: row.agentId }),
        state: row.state,
        seq: row.seq,
        createdAt: row.createdAt,
        enqueuedAt: row.enqueuedAt,
        ...(row.startedAt === null ? {} : { startedAt: row.startedAt }),
        ...(row.finishedAt === null ? {} : { finishedAt: row.finishedAt }),
        ...(row.cancelRequestedAt === null ? {} : { cancelRequestedAt: row.cancelRequestedAt }),
        ...(row.timeoutRequestedAt === null ? {} : { timeoutRequestedAt: row.timeoutRequestedAt }),
        ...(row.source === null ? {} : { source: row.source }),
        ...(row.currentStepId === null ? {} : { currentStepId: row.currentStepId }),
        title: row.currentStepId ?? row.kind,
        ...(waiting === undefined ? {} : { waiting }),
        ...(capabilities === undefined ? {} : { capabilities }),
        ...(row.reason === null ? {} : { reason: row.reason }),
        ...(row.error === null ? {} : { error: JSON.parse(row.error) as JobFailure }),
        ...(row.progress === null ? {} : { progress: JSON.parse(row.progress) as JobProgress }),
        ...(fence === undefined ? {} : { fence }),
      };
    });
  }

  listFencedResources(): ExecutionFence[] {
    const rows = this.db.prepare('SELECT fence_json FROM motor_jobs WHERE execution_fenced=1').pluck().all();
    return rows.map(raw => {
      const fence = JSON.parse(String(raw));
      if (!fence?.fenceId || !Array.isArray(fence.resourceKeys) || !fence.resourceKeys.length ||
        !fence.resourceKeys.every((key: unknown) => typeof key === 'string' && key.trim())) {
        throw new JobError('JOB_NOT_READY', 'Cannot establish isolated resources');
      }
      return fence;
    });
  }

  rejectPending(owner: string, jobId: string, seq: number, reason: string): void {
    jobTransaction(this.db, () => {
      assertJobOwner(this.db, owner);
      if (!this.isDispatchable(jobId)) throw new JobError('JOB_INVALID_TRANSITION', 'No pending unit');
      const failure = { code: 'JOB_EXECUTOR_UNAVAILABLE', message: reason };
      const now = Date.now();
      const kind = this.db.prepare('SELECT kind FROM motor_jobs WHERE job_id=?').pluck().get(jobId);
      const resultRef = kind === 'execution-plan' ? null :
        insertJobResult(this.db, jobId, { outcome: 'failed', error: failure }, now);
      const changed = this.db.prepare(`UPDATE motor_jobs SET state='failed',waiting_json=NULL,finished_at=?,seq=seq+1,
        reason=?,error_json=?,result_ref=? WHERE owner_instance_id=? AND job_id=? AND seq=?`)
        .run(now, reason, JSON.stringify(failure), resultRef, owner, jobId, seq);
      if (!changed.changes) throw new JobError('JOB_STALE_VERSION', 'Pending Job changed');
      this.db.prepare(`UPDATE motor_job_plan_steps SET state='failed',error_json=? WHERE job_id=? AND position=(
        SELECT min(position) FROM motor_job_plan_steps WHERE job_id=? AND state='pending')`).run(JSON.stringify(failure), jobId, jobId);
      this.db.prepare(`UPDATE motor_job_plan_steps SET state='skipped' WHERE job_id=? AND state='pending'`).run(jobId);
    });
  }

  readFence(scopeKey: string, jobId: string): { state: JobState; executionFenced: number; fence?: JobFenceInfo } | undefined {
    const row = this.db.prepare('SELECT state, execution_fenced executionFenced, fence_json fenceJson FROM motor_jobs WHERE scope_key=? AND job_id=?')
      .get(scopeKey, jobId) as { state: JobState; executionFenced: number; fenceJson: string | null } | undefined;
    if (!row) return undefined;
    return {
      state: row.state,
      executionFenced: row.executionFenced,
      fence: row.executionFenced === 1 ? parseFenceInfo(row.fenceJson) : undefined,
    };
  }

  clearFence(owner: string, jobId: string, fenceId: string): boolean {
    return jobTransaction(this.db, () => {
      assertJobOwner(this.db, owner);
      return this.db.prepare(`UPDATE motor_jobs SET execution_fenced=0,fence_json=NULL
        WHERE job_id=? AND execution_fenced=1 AND json_extract(fence_json,'$.fenceId')=?`)
        .run(jobId, fenceId).changes === 1;
    });
  }

  clearFenceByHost(owner: string, scopeKey: string, jobId: string, fenceId: string): void {
    jobTransaction(this.db, () => {
      assertJobOwner(this.db, owner);
      const updated = this.db.prepare(`UPDATE motor_jobs SET execution_fenced=0,fence_json=NULL,seq=seq+1
        WHERE scope_key=? AND job_id=? AND state='unknown' AND execution_fenced=1 AND json_extract(fence_json,'$.fenceId')=?`)
        .run(scopeKey, jobId, fenceId);
      if (updated.changes !== 1) throw new JobError('JOB_STALE_VERSION', 'Resource fence state changed');
    });
  }
}
