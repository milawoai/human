import { JobQueueRepository, admissionLimit, managedStates } from '../persistence/job-queue.repository';
import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { decideJobAdmission } from '../core/job-admission';
import { JobError } from '../jobs.errors';
import { jobTransaction } from '../persistence/job-database';
import { assertJobOwner } from '../persistence/job-owner-row';
import { fingerprintPlanRequest, parsePlanRequest, type PlanRequest, type PlanStep, type PlanValue } from './plan-contract';

export interface PlanSource {
  kind: 'conversation' | 'test';
  conversationId?: string;
  triggerId?: string;
}

type FrozenStep = PlanStep & { recovery: 'resume' | 'replay' | 'reconcile' | 'none' };
type StepOutcome =
  | { state: 'succeeded'; outputs: Record<string, PlanValue> }
  | { state: 'failed'; error: { code: string; message: string } };

interface PlanAdmissionRow {
  job_id: string;
  spec_hash: string;
  hash_version: number | null;
}

const INITIAL_PLAN_BUDGET_MS = 900_000;

/** Internal admission. The caller owns authentication, tool preflight and dispatch. */
export class PlanStore {
  constructor(private readonly db: Database, private readonly ownerInstanceId: string,
    private readonly capacity = 5000, private readonly maxManagedJobs?: number) {}

  admit(scopeKey: string, source: PlanSource, raw: unknown,
    freeze: (request: PlanRequest) => readonly FrozenStep[], now: number): { jobId: string; reused: boolean } {
    if (!scopeKey || !Number.isSafeInteger(now) || now < 0) throw new JobError('JOB_INVALID_INPUT', 'Invalid plan admission context');
    const request = parsePlanRequest(raw);
    const { hash, hashVersion } = fingerprintPlanRequest(request);
    const identity = { scopeKey, idempotencyKey: request.idempotencyKey, specHash: hash };
    return jobTransaction(this.db, () => {
      assertJobOwner(this.db, this.ownerInstanceId);
      const existing = this.db.prepare(`SELECT j.job_id,j.spec_hash,p.hash_version FROM motor_jobs j
        LEFT JOIN motor_job_plans p ON j.job_id=p.job_id WHERE j.scope_key=? AND j.idempotency_key=?`)
        .get(scopeKey, request.idempotencyKey) as PlanAdmissionRow | undefined;
      if (existing && existing.hash_version !== hashVersion) {
        throw new JobError('JOB_IDEMPOTENCY_CONFLICT', 'Idempotency key belongs to another admission contract');
      }
      const busy = admissionLimit(this.db, this.maxManagedJobs);
      const decision = decideJobAdmission(identity, existing
        ? { ...identity, specHash: existing.spec_hash, jobId: existing.job_id, state: 'unknown' }
        : undefined, busy);
      if (decision.kind === 'reuse') return { jobId: decision.jobId, reused: true };
      const retained = this.db.prepare(`SELECT count(*) FROM motor_jobs
        WHERE state NOT IN ${managedStates}`).pluck().get() as number;
      if (retained >= this.capacity) throw new JobError('JOB_CAPACITY', 'Job retention limit reached');
      // Only synchronous validation and plan lookup inside the transaction; no tool calls.
      const steps = freeze(request);
      parsePlanRequest({ schemaVersion: 1, idempotencyKey: request.idempotencyKey,
        steps: steps.map(({ recovery, ...step }) => step) });
      if (steps.some(step => !['resume', 'replay', 'reconcile', 'none'].includes(step.recovery))) {
        throw new JobError('JOB_INVALID_INPUT', 'Frozen plan contains an invalid recovery policy');
      }
      const jobId = randomUUID();
      this.db.prepare(`INSERT INTO motor_jobs (job_id,scope_key,idempotency_key,spec_hash,spec_json,kind,state,seq,
        owner_instance_id,created_at,enqueued_at) VALUES (?,?,?,?,?,'execution-plan','accepted',1,?,?,?)`)
        .run(jobId, scopeKey, request.idempotencyKey, hash, JSON.stringify(request), this.ownerInstanceId, now, now);
      this.db.prepare(`INSERT INTO motor_job_plans (job_id,hash_version,plan_json,source_json,conversation_id,
        budget_initial_ms,budget_remaining_ms) VALUES (?,?,?,?,?,?,?)`)
        .run(jobId, hashVersion, JSON.stringify({ schemaVersion: 1, steps }), JSON.stringify(source),
          source.conversationId ?? null, INITIAL_PLAN_BUDGET_MS, INITIAL_PLAN_BUDGET_MS);
      const insert = this.db.prepare(`INSERT INTO motor_job_plan_steps (job_id,step_id,position,state)
        VALUES (?,?,?,'pending')`);
      steps.forEach((step, position) => insert.run(jobId, step.id, position));
      return { jobId, reused: false };
    });
  }
  read(scope: string, jobId: string) {
    const job = this.db.prepare(`SELECT j.state,j.seq,j.reason,p.plan_json FROM motor_jobs j
      JOIN motor_job_plans p ON p.job_id=j.job_id WHERE j.job_id=? AND j.scope_key=?`)
      .get(jobId, scope) as { state: string; seq: number; reason: string | null; plan_json: string } | undefined;
    if (!job) throw new JobError('JOB_NOT_FOUND', 'Plan Job is not in this scope');
    const rows = this.db.prepare(`SELECT step_id,state,result_json,error_json FROM motor_job_plan_steps
      WHERE job_id=? ORDER BY position`).all(jobId) as Array<{
      step_id: string; state: string; result_json: string | null; error_json: string | null;
    }>;
    return {
      jobId, state: job.state, seq: job.seq, reason: job.reason,
      plan: JSON.parse(job.plan_json) as { schemaVersion: 1; steps: FrozenStep[] },
      steps: rows.map(row => ({
        stepId: row.step_id, state: row.state,
        outputs: row.result_json === null ? undefined : JSON.parse(row.result_json) as Record<string, PlanValue>,
        error: row.error_json === null ? undefined : JSON.parse(row.error_json) as { code: string; message: string },
      })),
    };
  }

  beginStep(scope: string, jobId: string, seq: number, now: number, identity?: { resourceKeys: string[]; externalId?: string }) {
    return jobTransaction(this.db, () => {
      this.execution(scope, jobId, seq);
      if (identity && (!identity.resourceKeys.length || identity.resourceKeys.some(key => !key.trim()))) {
        throw new JobError('JOB_INVALID_INPUT', 'External execution requires resource keys');
      }
      if (!new JobQueueRepository(this.db).isDispatchable(jobId)) {
        throw new JobError('JOB_INVALID_TRANSITION', 'Job is not available for dispatch');
      }
      const next = this.db.prepare(`SELECT step_id,state FROM motor_job_plan_steps
        WHERE job_id=? AND state<>'succeeded' ORDER BY position LIMIT 1`).get(jobId) as
        { step_id: string; state: string } | undefined;
      if (next?.state !== 'pending') throw new JobError('JOB_INVALID_TRANSITION', 'No pending plan step can start');
      const key = randomUUID();
      this.db.prepare(`UPDATE motor_job_plan_steps SET state='running',attempt=attempt+1,execution_key=?,execution_identity_json=?
        WHERE job_id=? AND step_id=?`).run(key, identity ? JSON.stringify(identity) : null, jobId, next.step_id);
      this.db.prepare(`UPDATE motor_jobs SET state='running',seq=seq+1,started_at=COALESCE(started_at,?)
        WHERE job_id=?`).run(now, jobId);
      return { stepId: next.step_id, executionKey: key, seq: seq + 1 };
    });
  }

  settleStep(scope: string, jobId: string, seq: number, executionKey: string, outcome: StepOutcome, now: number) {
    let result: string | null = outcome.state === 'succeeded' ? JSON.stringify(outcome.outputs) : null;
    if (result !== null && Buffer.byteLength(result) > 64 * 1024) {
      outcome = { state: 'failed', error: { code: 'JOB_RESULT_TOO_LARGE', message: 'Use an artifact reference for large output' } };
      result = null;
    }
    // Persist a bounded diagnostic even when the executor returns a very large error.
    const error = outcome.state === 'failed' ? JSON.stringify({
      code: outcome.error.code.slice(0, 128), message: outcome.error.message.slice(0, 2048),
    }) : null;
    return jobTransaction(this.db, () => {
      const job = this.execution(scope, jobId, seq);
      if (job.state !== 'running') throw new JobError('JOB_INVALID_TRANSITION', 'Job has no running plan step');
      const updated = this.db.prepare(`UPDATE motor_job_plan_steps SET state=?,result_json=?,error_json=?
        WHERE job_id=? AND execution_key=? AND state='running'`).run(outcome.state, result, error, jobId, executionKey);
      if (updated.changes !== 1) throw new JobError('JOB_STALE_VERSION', 'Plan step attempt changed before result commit');
      if (outcome.state === 'failed') this.db.prepare(`UPDATE motor_job_plan_steps SET state='skipped'
        WHERE job_id=? AND state='pending'`).run(jobId);
      const remaining = this.db.prepare(`SELECT 1 FROM motor_job_plan_steps WHERE job_id=? AND state='pending'`).get(jobId);
      const state = outcome.state === 'failed' ? 'failed' : remaining ? 'running' : 'succeeded';
      this.db.prepare(`UPDATE motor_jobs SET state=?,seq=seq+1,finished_at=?,error_json=? WHERE job_id=?`)
        .run(state, state === 'running' ? null : now, error, jobId);
      return { seq: seq + 1, state };
    });
  }

  private execution(scope: string, jobId: string, seq: number) {
    assertJobOwner(this.db, this.ownerInstanceId);
    const job = this.db.prepare(`SELECT j.state,j.seq,j.owner_instance_id FROM motor_jobs j
      JOIN motor_job_plans p ON p.job_id=j.job_id WHERE j.job_id=? AND j.scope_key=?`)
      .get(jobId, scope) as { state: string; seq: number; owner_instance_id: string } | undefined;
    if (!job) throw new JobError('JOB_NOT_FOUND', 'Plan Job is not in this scope');
    if (job.owner_instance_id !== this.ownerInstanceId) throw new JobError('JOB_OWNER_MISMATCH', 'Plan Job has another owner');
    if (job.seq !== seq) throw new JobError('JOB_STALE_VERSION', 'Plan Job sequence changed');
    return job;
  }

}
