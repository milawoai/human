import { MotorResourcePool } from '../../resources/resource-pool.service';
import { JobSchedulerService, type Candidate, type RunnableUnit } from '../scheduler/job-scheduler.service';
import { PlanUnitAdapter } from './plan-unit-adapter';
import { schedulerLimits } from '../jobs.config';
import { isManagedState } from '../persistence/job-queue.repository';
import { PlanTools } from './plan-tools';
import { JobError } from '../jobs.errors';
import type { InputBinding, PlanRequest, PlanValue } from './plan-contract';
import type { PlanStore } from './plan-store';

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
  readonly scheduler: JobSchedulerService;
  private readonly adapter: PlanUnitAdapter;

  constructor(private readonly store: PlanStore, reportError: () => void, readonly tools = new PlanTools(),
    pool = new MotorResourcePool(), options: {
      scheduler?: JobSchedulerService;
      changed?: (scope: string, jobId: string) => void;
      limits?: ReturnType<typeof schedulerLimits>;
    } = {}) {
    const limits = options.limits ?? schedulerLimits();
    const changed = (scope: string, id: string) => {
      try { options.changed?.(scope, id); } catch { reportError(); }
    };
    this.adapter = new PlanUnitAdapter(store, pool, limits.graceMs, changed, reportError);
    this.scheduler = options.scheduler ?? new JobSchedulerService(store.queue, store.ownerInstanceId, pool,
      limits.running, item => this.unit(item), reportError, item => changed(item.scopeKey, item.jobId));
    if (!options.scheduler) this.scheduler.start();
  }

  unit(item: Candidate): RunnableUnit {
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
    if (!receipt.reused) this.scheduler.schedule();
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

  status(scope: string, id: string) {
    const { plan: _plan, steps, ...job } = this.store.read(scope, id);
    return { ...job, steps: steps.map(({ stepId, state }) => ({ stepId, state })) };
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
