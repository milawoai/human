import {
  DURABLE_JOB_KIND,
  type JobKind,
  type JobSnapshot,
  type JobState,
  type StoredJobKind,
  type SubmitJob,
  type UnitCapabilities,
  type WaitingSnapshot,
} from '../jobs.types';

export interface JobRow {
  job_id: string; scope_key: string; idempotency_key: string; spec_hash: string;
  spec_json: string; kind: StoredJobKind; state: JobState; seq: number; owner_instance_id: string;
  created_at: number; enqueued_at?: number | null; started_at: number | null; finished_at: number | null;
  cancel_requested_at: number | null; timeout_requested_at?: number | null; progress_json: string | null;
  result_ref: string | null; error_json: string | null; reason: string | null;
  waiting_json?: string | null; capabilities_json?: string | null;
}

export function legacyJobCapabilities(kind: JobKind, state: JobState): UnitCapabilities {
  switch (state) {
    case 'accepted':
      return { canWithdraw: true, canCancel: false, canContinue: false, canRetryStep: false };
    case 'running':
    case 'awaiting_approval':
      return { canWithdraw: false, canCancel: true, canContinue: false, canRetryStep: false };
    case 'interrupted':
      return {
        canWithdraw: true,
        canCancel: false,
        canContinue: kind === DURABLE_JOB_KIND,
        canRetryStep: false,
      };
    default:
      return { canWithdraw: false, canCancel: false, canContinue: false, canRetryStep: false };
  }
}

export function parseWaitingSnapshot(raw: string | null | undefined): WaitingSnapshot | undefined {
  return raw ? (JSON.parse(raw) as WaitingSnapshot) : undefined;
}

export function jobSnapshot(row: JobRow): JobSnapshot {
  const waiting = parseWaitingSnapshot(row.waiting_json);
  const capabilities = row.kind === 'execution-plan'
    ? (row.capabilities_json ? (JSON.parse(row.capabilities_json) as UnitCapabilities) : undefined)
    : legacyJobCapabilities(row.kind, row.state);
  return {
    jobId: row.job_id, kind: row.kind, state: row.state, seq: row.seq,
    ...(row.kind === 'agent-delegation' ? { agentId: JSON.parse(row.spec_json).agentId as string } : {}),
    createdAt: row.created_at,
    ...(row.enqueued_at == null ? {} : { enqueuedAt: row.enqueued_at }),
    ...(row.started_at === null ? {} : { startedAt: row.started_at }),
    ...(row.finished_at === null ? {} : { finishedAt: row.finished_at }),
    ...(row.cancel_requested_at === null ? {} : { cancelRequestedAt: row.cancel_requested_at }),
    ...(row.timeout_requested_at == null ? {} : { timeoutRequestedAt: row.timeout_requested_at }),
    ...(row.progress_json === null ? {} : { progress: JSON.parse(row.progress_json) }),
    ...(row.result_ref === null ? {} : { resultRef: row.result_ref }),
    ...(row.error_json === null ? {} : { error: JSON.parse(row.error_json) }),
    ...(row.reason === null ? {} : { reason: row.reason }),
    ...(waiting === undefined ? {} : { waiting }),
    ...(capabilities === undefined ? {} : { capabilities }),
  };
}

export function storedSpec(row: JobRow): SubmitJob['spec'] { return JSON.parse(row.spec_json); }
