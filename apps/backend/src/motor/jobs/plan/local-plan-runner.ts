import { MotorResourcePool } from '../../resources/resource-pool.service';
import type { ResourceLease } from '../../resources/resource.types';
import { isManagedState } from '../persistence/job-queue.repository';
import { PlanTools, StepFailure, resolvePlanToolResources } from './plan-tools';
import { setImmediate as yieldExecution } from 'node:timers/promises';
import { JobError } from '../jobs.errors';
import type { InputBinding, PlanRequest, PlanStep, PlanValue } from './plan-contract';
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
  private readonly running = new Set<Promise<void>>();
  private readonly shutdownSignal = new AbortController();
  private stopping = false;
  private closed = false;

  constructor(private readonly store: PlanStore, private readonly reportError: () => void, readonly tools = new PlanTools(),
    private readonly pool = new MotorResourcePool()) {}

  submit(scope: string, request: unknown) {
    if (this.stopping) throw new JobError('JOB_NOT_READY', 'Plan runner is stopping');
    const receipt = this.store.admit(scope, { kind: 'test' }, request, input => preflight(input, this.tools), Date.now());
    const current = this.status(scope, receipt.jobId);
    if (!receipt.reused) this.schedule(scope, receipt.jobId);
    return { ...receipt, state: current.state, seq: current.seq };
  }

  checkPending(scope: string, id: string) {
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
  }

  schedule(scope: string, jobId: string) {
    const task = this.run(scope, jobId).catch(this.reportError).finally(() => this.running.delete(task));
    this.running.add(task);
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
    this.shutdownSignal.abort();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all(this.running), new Promise<void>(resolve => {
      timer = setTimeout(resolve, 3000);
    })]);
    clearTimeout(timer);
    this.closed = true;
  }

  private async run(scope: string, id: string) {
    const { plan, steps: saved, seq } = this.store.read(scope, id);
    let version = seq;
    for (const [index, step] of plan.steps.entries()) {
      if (saved[index]?.state === 'succeeded') continue;
      await yieldExecution();
      if (this.stopping) return;
      const { steps } = this.store.read(scope, id);
      const committed = new Map(steps.flatMap(row => row.outputs ? [[row.stepId, row.outputs] as const] : []));
      let leases: ResourceLease[] = [];
      let preparationError: unknown;
      try {
        const granted = await this.waitForResources(step, committed, id);
        if (!granted) return;
        leases = granted;
      } catch (error) {
        preparationError = error;
      }
      try {
        if (this.stopping) return;
        const started = this.store.beginStep(scope, id, version, Date.now());
        const outcome = await this.execute(step, committed, id, started.executionKey, leases, preparationError);
        if (this.closed) return;
        const result = this.store.settleStep(scope, id, started.seq, started.executionKey, outcome, Date.now());
        if (result.state !== 'running') return;
        version = result.seq;
      } finally {
        for (const lease of leases) this.pool.release(lease);
      }
    }
  }

  // Single background slot until the unified scheduler takes over this scan.
  private async waitForResources(step: PlanStep, committed: Map<string, Result>, jobId: string) {
    const signal = this.shutdownSignal.signal;
    const since = Date.now();
    try {
      while (!signal.aborted) {
        const { requirements } = this.prepare(step, committed);
        const claim = this.pool.tryAcquireAll(requirements, {
          class: 'background', ownerId: jobId, label: 'Job ' + jobId, stepId: step.id,
        });
        if (claim.ok) return claim.leases;
        this.pool.replaceBackgroundWaiters([{ blockedBy: claim.blockedBy, since }]);
        await new Promise<void>(resolve => {
          const done = () => {
            unsubscribe();
            signal.removeEventListener('abort', done);
            resolve();
          };
          const unsubscribe = this.pool.onReleased(key => { if (key === claim.blockedBy.key) done(); });
          signal.addEventListener('abort', done, { once: true });
        });
      }
    } finally {
      this.pool.replaceBackgroundWaiters([]);
    }
  }

  private prepare(step: PlanStep, committed: Map<string, Result>) {
    const tool = this.tools.resolve(step.toolId, step.version);
    if (!tool) throw new StepFailure('JOB_EXECUTOR_UNAVAILABLE', '后台工具已不可用');
    const input = Object.fromEntries(Object.entries(step.inputs).map(([name, binding]) =>
      [name, inputValue(binding, committed)]));
    tool.validate?.(input);
    return { tool, input, requirements: resolvePlanToolResources(tool, input) };
  }

  private async execute(step: PlanStep, committed: Map<string, Result>, jobId: string, key: string,
    leases: ResourceLease[], preparationError?: unknown) {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      if (preparationError) throw preparationError;
      const { tool, input, requirements } = this.prepare(step, committed);
      if (!this.pool.covers(leases, requirements, jobId, step.id)) {
        throw new StepFailure('RESOURCE_LEASE_INVALID', '工具资源声明已变化');
      }
      if (tool.timeoutMs) timer = setTimeout(() => {
        for (const lease of leases) this.pool.markDraining(lease);
        controller.abort();
      }, tool.timeoutMs);
      const outputs = await tool.run(input, jobId, key, controller.signal, leases, step.id);
      controller.signal.throwIfAborted();
      if (Object.keys(outputs).length !== Object.keys(tool.outputs).length ||
        Object.entries(tool.outputs).some(([name, type]) => typeof outputs[name] !== type ||
          (type === 'number' && !Number.isFinite(outputs[name])))) {
        throw new StepFailure('CONTRACT_VIOLATION', '工具返回值不符合声明');
      }
      return { state: 'succeeded' as const, outputs };
    } catch (cause) {
      const error = controller.signal.aborted ? new StepFailure('TOOL_TIMEOUT', '工具调用超时')
        : cause instanceof StepFailure ? cause : new StepFailure('JOB_PLAN_STEP_FAILED', '后台步骤执行失败');
      return { state: 'failed' as const, error: { code: error.code, message: error.message } };
    } finally {
      clearTimeout(timer);
    }
  }
}
