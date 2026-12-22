import { randomUUID } from 'node:crypto';
import { MotorResourcePool } from '../../resources/resource-pool.service';
import { JobSchedulerService, type Candidate, type RunnableUnit } from '../scheduler/job-scheduler.service';
import { PlanUnitAdapter } from './plan-unit-adapter';
import { schedulerLimits } from '../jobs.config';
import { isManagedState } from '../persistence/job-queue.repository';
import type { JobSnapshot, PlanStatus, PlanStepSnapshot, UnitCapabilities } from '../jobs.types';
import { PlanTools, type PlanTool } from './plan-tools';
import { JobError } from '../jobs.errors';
import type { InputBinding, PlanRequest, PlanValue } from './plan-contract';
import type { PlanInspection, PlanStore } from './plan-store';

type Result = Record<string, PlanValue>;

function preflight(request: PlanRequest, tools: PlanTools) {
  if (!('steps' in request)) throw new JobError('JOB_EXECUTOR_UNAVAILABLE', 'Plan templates are not available on this entry');
  const outputs = new Map<string, Record<string, string>>();
  function outputType(reference: { stepId: string; key: string }) {
    const info = outputs.get(reference.stepId);
    if (!info || !Object.hasOwn(info, reference.key)) throw new JobError('JOB_INVALID_INPUT', 'Unknown step output');
    return info[reference.key];
  }

  return request.steps.map(step => {
    const tool = tools.resolve(step.toolId, step.version);
    if (!tool) {
      throw new JobError('JOB_EXECUTOR_UNAVAILABLE', 'The requested local tool version is unavailable');
    }
    if (Object.keys(step.inputs).length !== Object.keys(tool.inputs).length) {
      throw new JobError('JOB_INVALID_INPUT', 'Unexpected local tool input fields');
    }
    for (const [name, expected] of Object.entries(tool.inputs)) {
      const binding = step.inputs[name];
      if (!binding) throw new JobError('JOB_INVALID_INPUT', 'Missing local tool input');
      let actual: string;
      if ('literal' in binding) actual = typeof binding.literal;
      else if ('stepOutput' in binding) actual = outputType(binding.stepOutput);
      else {
        binding.template.forEach(part => { if (typeof part !== 'string') outputType(part); });
        actual = 'string';
      }
      if (actual !== expected) throw new JobError('JOB_INVALID_INPUT', 'Local tool input has the wrong type');
    }
    if (tool.validate && Object.values(step.inputs).every(binding => 'literal' in binding)) {
      tool.validate(Object.fromEntries(Object.entries(step.inputs).map(([name, binding]) =>
        [name, inputValue(binding, new Map())])));
    }
    outputs.set(step.id, tool.outputs);
    return { ...step, recovery: 'none' as const };
  });
}

function inputValue(binding: InputBinding, outputs: Map<string, Result>): PlanValue {
  const lookup = (reference: { stepId: string; key: string }) => {
    const result = outputs.get(reference.stepId);
    if (!result || !Object.hasOwn(result, reference.key)) throw new Error('Committed step output is unavailable');
    return result[reference.key];
  };
  if ('literal' in binding) return binding.literal;
  if ('stepOutput' in binding) return lookup(binding.stepOutput);
  return binding.template.map(part => typeof part === 'string' ? part : String(lookup(part))).join('');
}

export class LocalPlanRunner {
  private stopping = false;
  // Toolbox inputs stay in the submitting process. Never resolve this binding from a public plan.
  private readonly toolbox = new Map<string, { tool: PlanTool; finish: (job: PlanInspection) => void }>();

  hasToolboxJob(id: string) { return this.toolbox.has(id); }

  settleToolbox(scope: string, id: string) {
    const binding = this.toolbox.get(id);
    if (!binding) return;
    const job = this.store.inspect(scope, id);
    if (isManagedState(job.state)) return;
    this.toolbox.delete(id);
    binding.finish(job);
  }

  submitToolbox(scope: string, tool: PlanTool) {
    if (this.stopping) throw new JobError('JOB_NOT_READY', 'Job host is stopping');
    const step = { id: 'run', toolId: tool.toolId, version: tool.version, inputs: {} };
    const { jobId } = this.store.admit(scope, { kind: 'toolbox' },
      { schemaVersion: 1, idempotencyKey: randomUUID(), steps: [step] },
      () => [{ ...step, recovery: 'none' }], Date.now());
    const settled = new Promise<PlanInspection>(finish => this.toolbox.set(jobId, { tool, finish }));
    this.changed(scope, jobId);
    this.scheduler.schedule();
    return { jobId, settled, cancel: () => this.cancel(scope, jobId) };
  }
  readonly scheduler: JobSchedulerService;
  private readonly adapter: PlanUnitAdapter;
  private readonly changed: (scope: string, jobId: string) => void;

  constructor(private readonly store: PlanStore, reportError: () => void, readonly tools = new PlanTools(),
    pool = new MotorResourcePool(), options: {
      scheduler?: JobSchedulerService;
      changed?: (scope: string, jobId: string) => void;
      limits?: ReturnType<typeof schedulerLimits>;
    } = {}) {
    const limits = options.limits ?? schedulerLimits();
    this.changed = (scope: string, id: string) => {
      try { options.changed?.(scope, id); } catch { reportError(); }
    };
    this.adapter = new PlanUnitAdapter(store, pool, limits.graceMs, this.changed, reportError);
    this.scheduler = options.scheduler ?? new JobSchedulerService(store.queue, store.ownerInstanceId, pool,
      limits.running, item => this.unit(item), reportError, item => this.changed(item.scopeKey, item.jobId));
    if (!options.scheduler) this.scheduler.start();
  }

  unit(item: Candidate): RunnableUnit {
    const binding = this.toolbox.get(item.jobId);
    if (binding) return this.adapter.unit(item, { tool: binding.tool, input: {} });
    if (this.store.inspect(item.scopeKey, item.jobId).source === 'toolbox')
      throw new JobError('JOB_EXECUTOR_UNAVAILABLE', 'Toolbox inputs expired on host restart');
    return this.adapter.unit(item, this.checkPending(item.scopeKey, item.jobId));
  }

  cancel(scope: string, id: string) {
    this.adapter.cancel(scope, id);
    this.scheduler.schedule();
    return this.status(scope, id);
  }

  submit(scope: string, request: unknown) {
    if (this.stopping) throw new JobError('JOB_NOT_READY', 'Plan runner is stopping');
    const receipt = this.store.admit(scope, { kind: 'test' }, request, input => preflight(input, this.tools), Date.now());
    const current = this.status(scope, receipt.jobId);
    if (!receipt.reused) {
      this.changed(scope, receipt.jobId);
      this.scheduler.schedule();
    }
    return { ...receipt, state: current.state, seq: current.seq };
  }

  private checkPending(scope: string, id: string) {
    const { plan, steps } = this.store.read(scope, id);
    const index = steps.findIndex(row => row.state !== 'succeeded');
    const step = plan.steps[index];
    if (!step || steps[index].stepId !== step.id || steps[index].state !== 'pending') {
      throw new JobError('JOB_INVALID_TRANSITION', 'No pending step');
    }
    const tool = this.tools.resolve(step.toolId, step.version);
    if (!tool) throw new JobError('JOB_EXECUTOR_UNAVAILABLE', 'Tool unavailable after restart');
    const committed = new Map(steps.flatMap(row => row.outputs ? [[row.stepId, row.outputs] as const] : []));
    const inputs = Object.fromEntries(Object.entries(step.inputs).map(([name, value]) => [name, inputValue(value, committed)]));
    if (Object.keys(inputs).length !== Object.keys(tool.inputs).length ||
      Object.entries(tool.inputs).some(([name, type]) => typeof inputs[name] !== type)) {
      throw new JobError('JOB_INVALID_INPUT', 'Tool input contract changed');
    }
    tool.validate?.(inputs);
    return { tool, input: inputs };
  }

  status(scope: string, id: string): PlanStatus {
    return this.buildStatus(this.store.inspect(scope, id), this.toolIndex());
  }

  statuses(scope: string, ids: readonly string[]): Map<string, PlanStatus> {
    const inspections = this.store.inspectMany(scope, ids);
    const result = new Map<string, PlanStatus>();
    if (!inspections.size) return result;
    const tools = this.toolIndex();
    for (const [id, info] of inspections) {
      result.set(id, this.buildStatus(info, tools));
    }
    return result;
  }

  private toolIndex(): Map<string, PlanTool> {
    return new Map(this.tools.list().map(tool => [`${tool.toolId}\0${tool.version}`, tool]));
  }

  private buildStatus(info: PlanInspection, tools: Map<string, PlanTool>): PlanStatus {
    const planSteps = new Map(info.plan.steps.map(step => [step.id, step]));
    const steps: PlanStepSnapshot[] = info.steps.map(step => {
      const def = planSteps.get(step.stepId);
      const tool = def ? tools.get(`${def.toolId}\0${def.version}`) : undefined;
      return {
        stepId: step.stepId,
        state: step.state,
        ...(def ? { toolId: def.toolId } : {}),
        ...(tool ? { toolName: tool.name } : {}),
      };
    });
    const currentStep = info.currentStepId ? info.steps.find(step => step.stepId === info.currentStepId) : undefined;
    const capabilities: UnitCapabilities = info.dispatchable
      ? { canWithdraw: true, canCancel: false, canContinue: false, canRetryStep: false }
      : info.state === 'running' && currentStep?.state === 'running' && !info.cancelRequested
        ? { canWithdraw: false, canCancel: this.adapter.canCancelInFlight(info.jobId), canContinue: false, canRetryStep: false }
        : { canWithdraw: false, canCancel: false, canContinue: false, canRetryStep: false };
    const title = steps.map(step => step.toolName ?? step.toolId ?? step.stepId).join(' → ') || 'execution-plan';
    return {
      jobId: info.jobId,
      kind: 'execution-plan',
      state: info.state,
      seq: info.seq,
      createdAt: info.createdAt,
      enqueuedAt: info.enqueuedAt,
      ...(info.startedAt === undefined ? {} : { startedAt: info.startedAt }),
      ...(info.finishedAt === undefined ? {} : { finishedAt: info.finishedAt }),
      ...(info.cancelRequestedAt === undefined ? {} : { cancelRequestedAt: info.cancelRequestedAt }),
      ...(info.timeoutRequestedAt === undefined ? {} : { timeoutRequestedAt: info.timeoutRequestedAt }),
      reason: info.reason,
      ...(info.error === undefined ? {} : { error: info.error }),
      ...(info.waiting === undefined ? {} : { waiting: info.waiting }),
      capabilities,
      ...(info.currentStepId === undefined ? {} : { currentStepId: info.currentStepId }),
      steps,
      source: info.source,
      title,
    };
  }

  eventSnapshot(scope: string, id: string): JobSnapshot {
    const { reason, ...rest } = this.status(scope, id);
    return reason === null ? rest : { ...rest, reason };
  }

  result(scope: string, id: string) {
    const { plan: _plan, ...job } = this.store.read(scope, id);
    if (isManagedState(job.state)) {
      throw new JobError('JOB_RESULT_NOT_READY', 'Plan Job has not settled');
    }
    return { schemaVersion: 1, ...job };
  }

  async shutdown() {
    this.stopping = true;
    await this.scheduler.shutdown();
    this.adapter.close();
  }
}
