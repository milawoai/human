export type JobState = 'accepted' | 'running' | 'awaiting_approval' | 'cancelling'
  | 'succeeded' | 'failed' | 'cancelled' | 'unknown' | 'interrupted';

export interface PiWorkspaceSpec {
  prompt: string; workspaceId?: string; workspace?: string; cwd: string; profileName?: string;
}
export interface AgentDelegationSpec {
  agentId: string; mode: 'read-only'; prompt: string; workspaceId?: string; workspace?: string; cwd: string;
}
export const DURABLE_JOB_KIND = 'pi-workspace-durable';
export type JobKind = 'pi-workspace' | 'agent-delegation' | typeof DURABLE_JOB_KIND;
export type JobSpec = PiWorkspaceSpec | AgentDelegationSpec;
export type SubmitJob =
  | { idempotencyKey: string; kind: 'pi-workspace'; spec: PiWorkspaceSpec }
  | { idempotencyKey: string; kind: typeof DURABLE_JOB_KIND; spec: PiWorkspaceSpec }
  | { idempotencyKey: string; kind: 'agent-delegation'; spec: AgentDelegationSpec };

export interface JobFailure { code: string; message: string }
export interface JobProgress { message: string; completed?: number; total?: number }
export interface JobApprovalTarget { operation: 'read' | 'write' | 'ls'; path: string; workspaceRoot: string }
export interface JobApproval extends JobApprovalTarget { approvalId: string; jobId: string; seq: number; expiresAt: number }
export type JobApprovalDecision = 'once' | 'directory' | 'deny';
export interface JobSnapshot {
  jobId: string;
  kind: JobKind;
  agentId?: string;
  state: JobState;
  seq: number;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  progress?: JobProgress;
  resultRef?: string;
  error?: JobFailure;
  cancelRequestedAt?: number;
  reason?: string;
  awaitingApproval?: Pick<JobApproval, 'approvalId' | 'operation' | 'path' | 'expiresAt'>;
}

export interface WorkerOutcome {
  outcome: 'succeeded' | 'failed' | 'cancelled';
  report?: string;
  evidence?: Array<{ path: string; startLine?: number; endLine?: number; contentHash?: string }>;
  error?: JobFailure;
}

export type JobExecutionContext = {
    jobId: string;
    signal: AbortSignal;
    shutdownSignal?: AbortSignal;
    previouslyStarted?: boolean;
    recordExternalProcess?(pid: number, processGroup: boolean): void;
    progress(update: JobProgress): Promise<void>;
    approve?(target: JobApprovalTarget): Promise<boolean>;
  };
export interface JobExecutor<K extends JobKind = JobKind> {
  execute(spec: Extract<SubmitJob, { kind: K }>['spec'], context: JobExecutionContext): Promise<WorkerOutcome>;
}

/** Internal identity: scope comes from the host, never from the submit payload. */
export interface JobAdmissionIdentity {
  scopeKey: string;
  idempotencyKey: string;
  specHash: string;
}
export interface JobAdmissionRecord extends JobAdmissionIdentity {
  jobId: string;
  state: JobState;
}
