import { JobHistory } from '../persistence/job-history';
import { JobSchedulerService } from '../scheduler/job-scheduler.service';
import { LegacyUnitAdapter } from '../scheduler/legacy-unit-adapter';
import { MotorResourcePool } from '../../resources/resource-pool.service';
import { JobQueueRepository } from '../persistence/job-queue.repository';
import { PlanTools } from '../plan/plan-tools';
import { Injectable, Logger, OnModuleInit, OnApplicationBootstrap, BeforeApplicationShutdown } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { lstat, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { runtimeIdentity } from '../../../runtime/identity';
import { JobRepository } from '../persistence/job.repository';
import { JobOwner } from './job-owner';
import { JobExecutorRegistry } from './executor-registry';
import { JobDispatcher } from './job-dispatcher';
import { JobService } from './job.service';
import { PlanStore } from '../plan/plan-store';
import { LocalPlanRunner } from '../plan/local-plan-runner';
import { jobDatabase } from '../persistence/job-database';
import { legacyJobCapabilities } from '../persistence/job-row';
import { JobError } from '../jobs.errors';
import { schedulerLimits, configuredJobPromptMaxChars } from '../jobs.config';
import { JobEvents } from '../neural/job-events';
import {
  DURABLE_JOB_KIND,
  type JobExecutor,
  type JobQueueItem,
  type JobQueueSnapshot,
  type JobSnapshot,
  type NeuralJobQueueItem,
  type NeuralJobQueueSnapshot,
  type PiWorkspaceSpec,
  type WorkerOutcome,
} from '../jobs.types';
import { parseSubmitJob } from './job-input';
import type { AcpAgentRegistry } from '@/motor/agent-delegation/acp/acp-agent-registry';

@Injectable()
export class JobsHostService implements OnModuleInit, OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(JobsHostService.name);
  private readonly registry = new JobExecutorRegistry();
  private retentionTimer?: NodeJS.Timeout;
  private history?: JobHistory;
  private durable?: JobExecutor<typeof DURABLE_JOB_KIND> & {
    isOpen?(jobId: string): boolean;
    remove?(jobId: string): void;
    validateResume(spec: PiWorkspaceSpec, jobId: string, previouslyStarted: boolean): Promise<void>;
    reconcile(jobId: string, cancelled: boolean): Promise<WorkerOutcome | undefined>;
  };
  private resolveWorkspace?: (workspaceId: string | undefined, workspace: string | undefined, cwd: string) => string;
  private agentProfiles?: AcpAgentRegistry;
  private repository?: JobRepository;
  private owner?: JobOwner;
  private dispatcher?: JobDispatcher;
  private service?: JobService;
  private scheduler?: JobSchedulerService;
  private plans?: LocalPlanRunner;
  private queueRepo?: JobQueueRepository;
  private limits?: ReturnType<typeof schedulerLimits>;
  private accepting = false;
  private owns = false;
  private failure?: JobError;
  private closing?: Promise<void>;
  private scopeKey = '';
  private promptMaxChars = 0;
  private unsubscribePool?: () => void;

  constructor(private readonly source: DataSource, private readonly events: JobEvents, readonly planTools: PlanTools = new PlanTools(),
    private readonly pool: MotorResourcePool = new MotorResourcePool()) {}

  onModuleInit(): void {
    try {
      const promptMaxChars = configuredJobPromptMaxChars();
      if (!promptMaxChars) throw new JobError('JOB_NOT_READY', 'HUMAN_JOB_PROMPT_MAX_CHARS must be an integer from 1 to 1000000');
      this.promptMaxChars = promptMaxChars;
      const limits = schedulerLimits();
      this.limits = limits;
      this.repository = new JobRepository(this.source, runtimeIdentity.instanceId, undefined, promptMaxChars, limits.managed);
      this.repository.initialize();
      this.owner = new JobOwner(this.source, runtimeIdentity);
      this.dispatcher = new JobDispatcher(this.repository, this.registry, {
        wake: () => this.scheduler!.schedule(),
        changed: job => this.events.changed(job), diagnostic: () => this.logger.warn('Job background operation failed; inspect persisted state'),
      });
      const legacy = new LegacyUnitAdapter(this.repository, this.dispatcher, (item, spec) => {
        if (!this.resolveWorkspace || !spec.workspaceId ||
          this.resolveWorkspace(spec.workspaceId, spec.workspace, spec.cwd) !== spec.workspaceId) throw new Error('Workspace changed');
        if ('agentId' in spec) {
          if (!this.agentProfiles) throw new Error('Missing profiles');
          this.agentProfiles.require(spec.agentId);
        }
        if (item.kind === DURABLE_JOB_KIND) this.requireDurable();
        const kind = this.repository!.get(item.scopeKey, item.jobId).kind;
        if (kind === 'execution-plan') throw new Error('Unexpected plan job in legacy adapter');
        this.registry.require(kind);
      });
      const store = new PlanStore(jobDatabase(this.source), runtimeIdentity.instanceId, undefined, limits.managed);
      this.queueRepo = store.queue;
      const diagnostic = () => this.logger.warn('Job scheduler operation failed; inspect persisted state');
      const changed = (scope: string, id: string) => {
        this.plans?.settleToolbox(scope, id);
        if (scope === this.scopeKey) this.events.changed(this.eventSnapshot(scope, id));
      };
      this.scheduler = new JobSchedulerService(store.queue, store.ownerInstanceId, this.pool, limits.running, item => {
        if (item.scopeKey !== this.scopeKey) throw new Error('Deployment scope changed');
        if (item.kind !== 'execution-plan') return legacy.unit(item);
        if (!this.plans!.hasToolboxJob(item.jobId)) this.checkPlanAccess();
        return this.plans!.unit(item);
      }, diagnostic, item => changed(item.scopeKey, item.jobId));
      this.plans = new LocalPlanRunner(store, diagnostic, this.planTools, this.pool,
        { limits, scheduler: this.scheduler, changed });
      this.service = new JobService(this.repository, this.dispatcher);
    } catch { this.failure = new JobError('JOB_NOT_READY', 'Job storage or prompt configuration is unavailable'); }
  }

  registerExecutor(executor: JobExecutor,
    resolveWorkspace: (workspaceId: string | undefined, workspace: string | undefined, cwd: string) => string): void {
    this.registry.register('pi-workspace', executor);
    this.resolveWorkspace = resolveWorkspace;
  }

  registerDurableExecutor(factory: (directory: string) => NonNullable<JobsHostService['durable']>): void {
    if (this.source.options.type !== 'better-sqlite3') return;
    this.durable = factory(join(dirname(this.source.options.database), 'durable-jobs'));
    this.registry.register(DURABLE_JOB_KIND, this.durable);
  }

  registerAgentDelegationExecutor(executor: JobExecutor<'agent-delegation'>, profiles: AcpAgentRegistry): void {
    this.registry.register('agent-delegation', executor);
    this.agentProfiles = profiles;
  }

  async onApplicationBootstrap(): Promise<void> {
    if (this.failure) return;
    try {
      if (this.agentProfiles) this.registry.require('agent-delegation');
      const recovered = this.owner!.acquire();
      this.owns = true;
      this.scopeKey = createHash('sha256').update(JSON.stringify([
        process.getuid?.() ?? 'local', runtimeIdentity.deploymentId,
      ])).digest('hex');
      const queue = new JobQueueRepository(jobDatabase(this.source));
      const fences = queue.listFencedResources();
      for (const fence of fences) {
        for (const key of fence.resourceKeys) this.pool.installFence(fence.fenceId, key, 'Unconfirmed previous execution');
      }
      for (const job of recovered) {
        if (job.state === 'accepted' || (job.kind === 'execution-plan' && job.state !== 'unknown')) continue;
        let state = job;
        if (job.kind === 'execution-plan') {
          try {
            state = this.plans!.eventSnapshot(this.repository!.recoveryScope(job.jobId), job.jobId);
          } catch { this.logger.warn('Plan Job recovery snapshot failed'); }
        }
        if (job.kind === DURABLE_JOB_KIND) {
          const recoveryScope = this.repository!.recoveryScope(job.jobId);
          let outcome: WorkerOutcome | undefined;
          try {
            if (!this.durable) throw new Error('Durable Job executor unavailable');
            outcome = await this.durable.reconcile(job.jobId, job.cancelRequestedAt !== undefined);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || job.startedAt !== undefined) {
              state = this.repository!.transition(recoveryScope, job.jobId, job.seq, {
                type: 'recover', reason: 'Durable execution storage could not be confirmed',
              }, Date.now());
            }
          }
          if (outcome) state = this.repository!.settle(recoveryScope, job.jobId, job.seq, outcome, Date.now());
        }
        try { this.events.changed(state); } catch { this.logger.warn('Job recovery notification failed'); }
      }
      const durable = this.durable;
      this.history = new JobHistory(jobDatabase(this.source), runtimeIdentity.instanceId, this.scopeKey,
        durable?.isOpen && durable.remove ? { isOpen: durable.isOpen.bind(durable), remove: durable.remove.bind(durable) } : undefined,
        () => new Map(this.planTools.list().map(t => [t.toolId + '\0' + t.version, t.name])));
      if (this.history.retry()) this.logger.warn('Durable history cleanup pending');
      this.unsubscribePool = this.pool.onChanged(event => {
        try { this.events.queueChanged?.(event); } catch { this.logger.warn('Job queue notification failed'); }
      });
      this.accepting = true;
      this.scheduler!.start();
      this.retentionTimer = setInterval(() => {
        if (!this.accepting) return;
        try {
          if (this.history!.runDue().length) this.notifyHistory();
        } catch { this.logger.warn('Job retention check failed; will retry'); }
      }, 60_000);
      this.retentionTimer.unref();
    } catch (error) {
      this.accepting = false;
      this.failure = error instanceof JobError ? error : new JobError('JOB_NOT_READY', 'Job host initialization failed');
      this.logger.warn(this.failure.message);
    }
  }

  submit(value: unknown) {
    this.ready();
    const input = parseSubmitJob(value, this.promptMaxChars);
    if (input.kind === DURABLE_JOB_KIND) this.requireDurable();
    if (input.kind === 'agent-delegation') {
      if (!this.agentProfiles) throw new JobError('JOB_EXECUTOR_UNAVAILABLE', 'ACP Agent profiles are not configured');
      this.agentProfiles.require(input.spec.agentId);
    }
    if (!this.resolveWorkspace) throw new JobError('JOB_EXECUTOR_UNAVAILABLE', 'Job workspace executor is not registered');
    const workspaceId = this.resolveWorkspace(input.spec.workspaceId, input.spec.workspace, input.spec.cwd);
    const spec = { ...input.spec };
    delete spec.workspace;
    return this.service!.submit(this.scopeKey, { ...input, spec: { ...spec, workspaceId } });
  }
  private checkPlanAccess() {
    this.ready();
    if (process.env.HUMAN_ENABLE_PLAN_JOBS !== '1') {
      throw new JobError('JOB_EXECUTOR_UNAVAILABLE', 'Plan Job pilot is disabled');
    }
  }
  listPlanTools() {
    this.checkPlanAccess();
    return this.planTools.list().map(({ toolId, version, name, inputs, description, inputMeta }) => ({
      toolId, version, name, inputs, ...(description && { description }), ...(inputMeta && { inputMeta }),
    }));
  }
  submitToolbox(tool: import('../plan/plan-tools').PlanTool) {
    this.ready();
    return this.plans!.submitToolbox(this.scopeKey, tool);
  }

  submitPlan(request: unknown) {
    this.checkPlanAccess();
    return this.plans!.submit(this.scopeKey, request);
  }
  cancelPlan(jobId: string) { this.ready(); return this.plans!.cancel(this.scopeKey, jobId); }
  planStatus(jobId: string) { this.ready(); return this.plans!.status(this.scopeKey, jobId); }
  planResult(jobId: string) { this.ready(); return this.plans!.result(this.scopeKey, jobId); }

  listHistory(input: unknown) {
    this.ready();
    const { ids, ...history } = this.history!.list(input);
    const jobs = this.buildQueueItems(0, ids);
    const byId = new Map(jobs.map(job => [job.jobId,job]));
    return { history, jobs: [...jobs.filter(job => !ids.includes(job.jobId)), ...ids.map(id => byId.get(id)!)],
      resources: this.pool.snapshot(), limits: this.queueLimits() };
  }

  async historyUsage() {
    this.ready();
    const root = process.env.TTS_CACHE_DIR ?? join(homedir(), '.ai_secretary', 'tts_cache');
    let cacheBytes: number | undefined;
    try {
      if ((await lstat(root)).isDirectory()) {
        let total = 0;
        for (const plugin of await readdir(root, {withFileTypes:true})) {
          if (!plugin.isDirectory()) continue;
          const folder = join(root,plugin.name);
          for (const file of await readdir(folder, {withFileTypes:true})) {
            if (file.isFile() && file.name.endsWith('.wav')) total += (await lstat(join(folder,file.name))).size;
          }
        }
        cacheBytes = total;
      }
    } catch { /* Cache metrics are optional; missing or changing files never block settings. */ }
    this.ready();
    return { ...this.history!.usage(), cacheBytes };
  }
  previewRetention(input: unknown) { this.ready(); return this.history!.previewPolicy(input); }
  saveRetention(input: unknown) { this.ready(); return this.history!.savePolicy(input); }

  previewHistory(input: unknown) { this.ready(); return this.history!.preview(input); }
  confirmHistory(input: unknown) {
    this.ready();
    const result = this.history!.confirm(input);
    this.notifyHistory();
    return result;
  }

  private notifyHistory() {
    try { this.events.queueChanged?.({ reason: 'history_deleted', timestamp: Date.now() }); }
    catch { this.logger.warn('Job history notification failed'); }
  }

  clearFence(jobId: string): { jobId: string; clearedResourceKeys: string[] } {
    this.ready();
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(jobId)) {
      throw new JobError('JOB_INVALID_INPUT', 'Invalid jobId');
    }
    const record = this.queueRepo!.readFence(this.scopeKey, jobId);
    if (!record) throw new JobError('JOB_NOT_FOUND', 'Job is not in this scope');
    if (record.executionFenced !== 1 || !record.fence) {
      throw new JobError('JOB_INVALID_TRANSITION', 'Job has no active resource fence');
    }
    if (record.state !== 'unknown') {
      throw new JobError('JOB_INVALID_TRANSITION', 'Only unknown jobs can clear a resource fence');
    }
    if (!this.pool.hasFence(record.fence.fenceId)) {
      throw new JobError('JOB_INVALID_TRANSITION', 'Resource is still draining in the current host');
    }
    this.queueRepo!.clearFenceByHost(runtimeIdentity.instanceId, this.scopeKey, jobId, record.fence.fenceId);
    this.pool.clearFence(record.fence.fenceId);
    this.logger.warn(`Cleared resource fence for job ${jobId}: ${record.fence.resourceKeys.join(', ')}`);
    try { this.events.changed(this.eventSnapshot(this.scopeKey, jobId)); } catch { this.logger.warn('Fence clear notification failed'); }
    this.scheduler!.schedule();
    return { jobId, clearedResourceKeys: record.fence.resourceKeys };
  }

  queue(recent = 50): JobQueueSnapshot {
    this.ready();
    if (!Number.isSafeInteger(recent) || recent < 0 || recent > 200) {
      throw new JobError('JOB_INVALID_INPUT', 'Invalid queue history limit');
    }
    return {
      jobs: this.buildQueueItems(recent),
      resources: this.pool.snapshot(),
      limits: this.queueLimits(),
    };
  }

  queueForNeural(recent = 50): NeuralJobQueueSnapshot {
    this.ready();
    if (!Number.isSafeInteger(recent) || recent < 0 || recent > 50) {
      throw new JobError('JOB_INVALID_INPUT', 'Invalid queue history limit');
    }
    const jobs: NeuralJobQueueItem[] = this.buildQueueItems(recent).map(item => ({
      jobId: item.jobId,
      kind: item.kind,
      ...(item.agentId === undefined ? {} : { agentId: item.agentId }),
      state: item.state,
      seq: item.seq,
      createdAt: item.createdAt,
      enqueuedAt: item.enqueuedAt,
      ...(item.startedAt === undefined ? {} : { startedAt: item.startedAt }),
      ...(item.finishedAt === undefined ? {} : { finishedAt: item.finishedAt }),
      ...(item.cancelRequestedAt === undefined ? {} : { cancelRequestedAt: item.cancelRequestedAt }),
      ...(item.timeoutRequestedAt === undefined ? {} : { timeoutRequestedAt: item.timeoutRequestedAt }),
      ...(item.waiting === undefined ? {} : { waiting: item.waiting }),
      ...(item.capabilities === undefined ? {} : { capabilities: item.capabilities }),
      ...(item.currentStepId === undefined ? {} : { currentStepId: item.currentStepId }),
      ...(item.steps === undefined ? {} : { steps: item.steps }),
      ...(item.source === undefined ? {} : { source: item.source }),
      title: item.title,
    }));
    return {
      jobs,
      resources: this.pool.publicSnapshot(),
      limits: this.queueLimits(),
    };
  }

  private buildQueueItems(recent: number, ids?: string[]): JobQueueItem[] {
    const rows = this.queueRepo!.listByScope(this.scopeKey, recent, ids);
    const planIds = rows.filter(row => row.kind === 'execution-plan').map(row => row.jobId);
    const planStatuses = planIds.length ? this.plans!.statuses(this.scopeKey, planIds) : new Map();
    return rows.map(row => {
      const activeFence = row.fence && this.pool.hasFence(row.fence.fenceId) ? row.fence : undefined;
      if (row.kind === 'execution-plan') {
        const plan = planStatuses.get(row.jobId);
        if (!plan) {
          const { fence: _dropped, ...rest } = row;
          return activeFence ? { ...rest, fence: activeFence } : rest;
        }
        return {
          jobId: plan.jobId,
          kind: plan.kind,
          state: plan.state,
          seq: plan.seq,
          createdAt: plan.createdAt,
          enqueuedAt: plan.enqueuedAt ?? row.enqueuedAt,
          ...(plan.startedAt === undefined ? {} : { startedAt: plan.startedAt }),
          ...(plan.finishedAt === undefined ? {} : { finishedAt: plan.finishedAt }),
          ...(plan.cancelRequestedAt === undefined ? {} : { cancelRequestedAt: plan.cancelRequestedAt }),
          ...(plan.timeoutRequestedAt === undefined ? {} : { timeoutRequestedAt: plan.timeoutRequestedAt }),
          ...(plan.waiting === undefined ? {} : { waiting: plan.waiting }),
          capabilities: plan.capabilities,
          ...(plan.currentStepId === undefined ? {} : { currentStepId: plan.currentStepId }),
          steps: plan.steps,
          ...(plan.source === undefined ? {} : { source: plan.source }),
          title: plan.title ?? row.title,
          ...(plan.error === undefined ? {} : { error: plan.error }),
          ...(plan.reason === null ? {} : { reason: plan.reason }),
          ...(activeFence === undefined ? {} : { fence: activeFence }),
        };
      }
      const { fence: _dropped, ...rest } = row;
      return {
        ...rest,
        capabilities: legacyJobCapabilities(row.kind, row.state),
        ...(activeFence === undefined ? {} : { fence: activeFence }),
      };
    });
  }

  private queueLimits(): JobQueueSnapshot['limits'] {
    const limits = this.limits!;
    return {
      managed: limits.managed,
      running: limits.running,
      graceMs: limits.graceMs,
      managedCount: this.queueRepo!.countManaged(),
      runningCount: this.scheduler!.activeRunningUnits,
    };
  }

  get(jobId: string) {
    this.ready();
    const job = this.service!.get(this.scopeKey, jobId);
    if (job.kind === 'execution-plan') throw new JobError('JOB_NOT_FOUND', 'Job is not available through this entry');
    return job;
  }
  result(jobId: string) { this.get(jobId); return this.service!.result(this.scopeKey, jobId); }
  cancel(jobId: string) { this.get(jobId); return this.service!.cancel(this.scopeKey, jobId); }

  async continue(jobId: string, seq: number) {
    this.ready();
    const executor = this.requireDurable();
    const current = this.repository!.get(this.scopeKey, jobId);
    if (current.kind !== DURABLE_JOB_KIND || current.state !== 'interrupted') {
      throw new JobError('JOB_INVALID_TRANSITION', 'Only interrupted Durable Jobs can continue');
    }
    if (current.seq !== seq) throw new JobError('JOB_STALE_VERSION', 'Job changed; refresh to continue');
    try {
      await executor.validateResume(this.repository!.executionSpec(this.scopeKey, jobId) as PiWorkspaceSpec, jobId, current.startedAt !== undefined);
    } catch {
      this.ready();
      const reason = 'Durable Job model, credentials or workspace could not be verified';
      const interrupted = this.repository!.transition(this.scopeKey, jobId, seq, { type: 'interrupt', reason }, Date.now());
      this.events.changed(interrupted);
      throw new JobError('JOB_WORKSPACE_DENIED', reason);
    }
    this.ready();
    const job = this.repository!.transition(this.scopeKey, jobId, seq, { type: 'continue' }, Date.now());
    this.dispatcher!.schedule(this.scopeKey, job);
    return job;
  }

  private requireDurable() {
    if (process.env.HUMAN_ENABLE_DURABLE_JOBS !== '1' || !this.durable) {
      throw new JobError('JOB_EXECUTOR_UNAVAILABLE', 'Durable Job pilot is disabled');
    }
    return this.durable;
  }

  beforeApplicationShutdown(): Promise<void> { return this.closing ??= this.shutdown(); }
  private async shutdown(): Promise<void> {
    clearInterval(this.retentionTimer);
    this.accepting = false;
    if (!this.owns) return;
    await Promise.all([this.plans!.shutdown(), this.dispatcher!.shutdown(3000)]);
    for (const job of this.owner!.markUncertain('host shutdown before result confirmation')) {
      try {
        const snapshot = job.kind === 'execution-plan'
          ? this.plans!.eventSnapshot(this.repository!.recoveryScope(job.jobId), job.jobId)
          : job;
        this.events.changed(snapshot);
      } catch { this.logger.warn('Job shutdown notification failed'); }
    }
    this.unsubscribePool?.();
    this.unsubscribePool = undefined;
    this.owner!.release();
    this.owns = false;
  }
  private eventSnapshot(scope: string, id: string): JobSnapshot {
    const job = this.repository!.eventSnapshot(scope, id);
    return job.kind === 'execution-plan' ? this.plans!.eventSnapshot(scope, id) : job;
  }
  private ready(): void {
    if (!this.accepting) throw this.failure ?? new JobError('JOB_NOT_READY', 'Job host is starting or stopping');
  }
}
