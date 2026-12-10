import { setImmediate as yieldExecution } from 'node:timers/promises';
import { JobError } from '../jobs.errors';
import type { InputBinding, PlanRequest, PlanStep, PlanValue } from './plan-contract';
import type { PlanStore } from './plan-store';

type Result = Record<string, PlanValue>;

const localTools = {
  'text.count': {
    inputs: { text: 'string' }, output: 'count', outputType: 'number',
    run: ({ text }: Result): Result => ({ count: [...String(text)].length }),
  },
  'text.report': {
    inputs: { text: 'string' }, output: 'report', outputType: 'string',
    run: ({ text }: Result): Result => ({ report: String(text) }),
  },
} as const;

function preflight(request: PlanRequest) {
  if (!('steps' in request)) throw new JobError('JOB_EXECUTOR_UNAVAILABLE', 'Plan templates are not available on this entry');
  const outputs = new Map<string, { key: string; type: string }>();
  function outputType(reference: { stepId: string; key: string }) {
    const info = outputs.get(reference.stepId);
    if (!info || info.key !== reference.key) throw new JobError('JOB_INVALID_INPUT', 'Unknown step output');
    return info.type;
  }

  return request.steps.map(step => {
    if (!Object.hasOwn(localTools, step.toolId) || step.version !== '1') {
      throw new JobError('JOB_EXECUTOR_UNAVAILABLE', 'The requested local tool version is unavailable');
    }
    const tool = localTools[step.toolId as keyof typeof localTools];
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
    outputs.set(step.id, { key: tool.output, type: tool.outputType });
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
  private stopping = false;

  constructor(private readonly store: PlanStore, private readonly reportError: () => void) {}

  submit(scope: string, request: unknown) {
    if (this.stopping) throw new JobError('JOB_NOT_READY', 'Plan runner is stopping');
    const receipt = this.store.admit(scope, { kind: 'test' }, request, preflight, Date.now());
    const current = this.status(scope, receipt.jobId);
    if (!receipt.reused) {
      const task = this.run(scope, receipt.jobId).catch(this.reportError).finally(() => this.running.delete(task));
      this.running.add(task);
    }
    return { ...receipt, state: current.state, seq: current.seq };
  }

  status(scope: string, id: string) {
    const { plan: _plan, steps, ...job } = this.store.read(scope, id);
    return { ...job, steps: steps.map(({ stepId, state }) => ({ stepId, state })) };
  }

  result(scope: string, id: string) {
    const { plan: _plan, ...job } = this.store.read(scope, id);
    if (job.state === 'accepted' || job.state === 'running') {
      throw new JobError('JOB_RESULT_NOT_READY', 'Plan Job has not settled');
    }
    return { schemaVersion: 1, ...job };
  }

  async shutdown() {
    this.stopping = true;
    await Promise.all(this.running);
  }

  private async run(scope: string, id: string) {
    const { plan, seq } = this.store.read(scope, id);
    let version = seq;
    for (const step of plan.steps) {
      await yieldExecution();
      if (this.stopping) return;
      const started = this.store.beginStep(scope, id, version, Date.now());
      const { steps } = this.store.read(scope, id);
      const committed = new Map(steps.flatMap(row => row.outputs ? [[row.stepId, row.outputs] as const] : []));
      const outcome = this.execute(step, committed);
      const result = this.store.settleStep(scope, id, started.seq, started.executionKey, outcome, Date.now());
      if (result.state !== 'running') return;
      version = result.seq;
    }
  }

  private execute(step: PlanStep, committed: Map<string, Result>) {
    try {
      const input = Object.fromEntries(Object.entries(step.inputs).map(([key, value]) => [key, inputValue(value, committed)]));
      return { state: 'succeeded' as const, outputs: localTools[step.toolId as keyof typeof localTools].run(input) };
    } catch {
      return { state: 'failed' as const, error: { code: 'JOB_PLAN_STEP_FAILED', message: 'Local step could not produce its result' } };
    }
  }
}
