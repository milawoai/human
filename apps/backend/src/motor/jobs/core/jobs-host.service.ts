import { PlanTools } from '../plan/plan-tools';
import { Injectable, Logger, OnModuleInit, OnApplicationBootstrap, BeforeApplicationShutdown } from '@nestjs/common';
import { DataSource } from 'typeorm';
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
import { JobError } from '../jobs.errors';
import { configuredJobPromptMaxChars } from '../jobs.config';
import { JobEvents } from '../neural/job-events';
import { DURABLE_JOB_KIND, type JobExecutor, type PiWorkspaceSpec, type WorkerOutcome } from '../jobs.types';
import { parseSubmitJob } from './job-input';
import type { AcpAgentRegistry } from '@/motor/agent-delegation/acp/acp-agent-registry';

@Injectable()
export class JobsHostService implements OnModuleInit, OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(JobsHostService.name);
  private readonly registry = new JobExecutorRegistry();
  private durable?: JobExecutor<typeof DURABLE_JOB_KIND> & {
    validateResume(spec: PiWorkspaceSpec, jobId: string, previouslyStarted: boolean): Promise<void>;
    reconcile(jobId: string, cancelled: boolean): Promise<WorkerOutcome | undefined>;
  };
  private resolveWorkspace?: (workspaceId: string | undefined, workspace: string | undefined, cwd: string) => string;
  private agentProfiles?: AcpAgentRegistry;
  private repository?: JobRepository;
  private owner?: JobOwner;
  private dispatcher?: JobDispatcher;
  private service?: JobService;
  private plans?: LocalPlanRunner;
  private accepting = false;
  private owns = false;
  private failure?: JobError;
  private closing?: Promise<void>;
  private scopeKey = '';
  private promptMaxChars = 0;

  constructor(private readonly source: DataSource, private readonly events: JobEvents, readonly planTools: PlanTools = new PlanTools()) {}

  onModuleInit(): void {
    try {
      const promptMaxChars = configuredJobPromptMaxChars();
      if (!promptMaxChars) throw new JobError('JOB_NOT_READY', 'HUMAN_JOB_PROMPT_MAX_CHARS must be an integer from 1 to 1000000');
      this.promptMaxChars = promptMaxChars;
      this.repository = new JobRepository(this.source, runtimeIdentity.instanceId, undefined, promptMaxChars);
      this.repository.initialize();
      this.plans = new LocalPlanRunner(new PlanStore(jobDatabase(this.source), runtimeIdentity.instanceId),
        () => this.logger.warn('Local plan Job could not settle; inspect persisted state'), this.planTools);
      this.owner = new JobOwner(this.source, runtimeIdentity);
      this.dispatcher = new JobDispatcher(this.repository, this.registry, {
        changed: job => this.events.changed(job), diagnostic: () => this.logger.warn('Job background operation failed; inspect persisted state'),
      });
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
      for (const job of recovered) {
        let state = job;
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
      this.accepting = true;
    } catch (error) {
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
    return this.planTools.list().map(({ toolId, version, name, inputs }) => ({ toolId, version, name, inputs }));
  }
  submitPlan(request: unknown) {
    this.checkPlanAccess();
    return this.plans!.submit(this.scopeKey, request);
  }
  planStatus(jobId: string) { this.ready(); return this.plans!.status(this.scopeKey, jobId); }
  planResult(jobId: string) { this.ready(); return this.plans!.result(this.scopeKey, jobId); }

  get(jobId: string) {
    this.ready();
    const job = this.service!.get(this.scopeKey, jobId);
    if (String(job.kind) === 'execution-plan') throw new JobError('JOB_NOT_FOUND', 'Job is not available through this entry');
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
    this.accepting = false;
    if (!this.owns) return;
    await this.plans?.shutdown();
    await this.dispatcher!.shutdown();
    for (const job of this.owner!.markUncertain('host shutdown before result confirmation')) {
      try { this.events.changed(job); } catch { this.logger.warn('Job shutdown notification failed'); }
    }
    this.owner!.release();
    this.owns = false;
  }
  private ready(): void {
    if (!this.accepting) throw this.failure ?? new JobError('JOB_NOT_READY', 'Job host is starting or stopping');
  }
}
