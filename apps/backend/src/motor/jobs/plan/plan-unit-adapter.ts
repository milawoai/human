import type { MotorResourcePool } from '../../resources/resource-pool.service';
import type { Candidate, RunnableUnit, UnitExecutionContext } from '../scheduler/job-scheduler.service';
import type { PlanValue } from './plan-contract';
import type { PlanStore } from './plan-store';
import { resolvePlanToolResources, StepFailure, type PlanTool } from './plan-tools';

type Prepared = { tool: PlanTool; input: Record<string, PlanValue> };

export class PlanUnitAdapter {
  private closed = false;
  private readonly cancels = new Map<string, (seq: number) => void>();

  constructor(private readonly store: PlanStore, private readonly pool: MotorResourcePool,
    private readonly graceMs: number, private readonly changed: (scope: string, id: string) => void,
    private readonly diagnostic: () => void) {}

  close() { this.closed = true; }

  canCancelInFlight(jobId: string): boolean {
    return this.cancels.has(jobId);
  }

  cancel(scope: string, id: string) {
    const cancel = this.cancels.get(id);
    const seq = this.store.cancel(scope, id, this.store.read(scope, id).seq, !!cancel);
    if (seq) {
      cancel?.(seq);
      this.changed(scope, id);
    }
  }

  unit(item: Candidate, prepared: Prepared): RunnableUnit {
    const { tool, input } = prepared;
    const resources = resolvePlanToolResources(tool, input);
    if (tool.capabilities?.survivesHost && !resources.length) throw new Error('Missing external resource identity');
    return { resources, execute: ctx => this.execute(item, prepared, ctx) };
  }

  private async execute(item: Candidate, { tool, input }: Prepared, ctx: UnitExecutionContext) {
    const { scopeKey: scope, jobId: id } = item;
    const resourceKeys = ctx.leases.map(lease => lease.key);
    const identity = tool.capabilities?.survivesHost ? { resourceKeys } : undefined;
    const attempt = this.store.beginStep(scope, id, item.seq, Date.now(), identity);
    const { executionKey: key, stepId } = attempt;
    let seq = attempt.seq;
    const controller = new AbortController();
    const cancellable = tool.capabilities?.cancellableInFlight === true;
    let timer: NodeJS.Timeout | undefined;
    let grace: NodeJS.Timeout | undefined;
    let timedOut = false;
    let lost = false;
    let settling = false;
    const abort = () => { if (cancellable) controller.abort(); };
    const drain = () => {
      if (settling) return;
      clearTimeout(timer);
      ctx.markDraining();
      grace = setTimeout(() => {
        if (this.closed) return;
        try {
          this.store.loseAttempt(scope, id, seq, key, resourceKeys);
          lost = true;
          ctx.yieldSlot();
          this.changed(scope, id);
        } catch { this.diagnostic(); }
      }, this.graceMs);
      grace.unref();
      abort();
    };
    if (cancellable) this.cancels.set(id, next => { seq = next; drain(); });
    ctx.shutdown.addEventListener('abort', abort, { once: true });
    if (tool.timeoutMs) {
      timer = setTimeout(() => {
        if (this.closed) return;
        try {
          seq = this.store.markStepTimingOut(scope, id, seq, key,
            cancellable ? '已超时，正在停止工具' : '已超时，等待底层调用自然结束');
          timedOut = true;
          drain();
          this.changed(scope, id);
        } catch { this.diagnostic(); }
      }, tool.timeoutMs);
      timer.unref();
    }
    this.changed(scope, id);
    const invoke = async () => {
      controller.signal.throwIfAborted();
      if (!this.pool.covers(ctx.leases, resolvePlanToolResources(tool, input), id, stepId)) {
        throw new StepFailure('RESOURCE_LEASE_INVALID', '工具资源声明已变化');
      }
      return tool.run(input, id, key, controller.signal, ctx.leases, stepId);
    };
    const execute = async () => {
      try {
        // Never race this promise with logical timeout or shutdown.
        const outputs = await invoke().finally(ctx.releaseLeases);
        if (Object.keys(outputs).length !== Object.keys(tool.outputs).length ||
          Object.entries(tool.outputs).some(([name, type]) => typeof outputs[name] !== type ||
            (type === 'number' && !Number.isFinite(outputs[name])))) {
          throw new StepFailure('CONTRACT_VIOLATION', '工具返回值不符合声明');
        }
        return { state: 'succeeded' as const, outputs };
      } catch (cause) {
        const error = cause instanceof StepFailure ? cause : new StepFailure('JOB_PLAN_STEP_FAILED', '后台步骤执行失败');
        return { state: 'failed' as const, error: { code: error.code, message: error.message } };
      } finally {
        settling = true;
        clearTimeout(timer);
        clearTimeout(grace);
        ctx.shutdown.removeEventListener('abort', abort);
      }
    };
    try {
      const result = await execute();
      if (this.closed) return;
      if (lost) {
        if (resourceKeys.length) this.store.queue.clearFence(this.store.ownerInstanceId, id, key);
        return;
      }
      if (timedOut && result.state === 'succeeded') {
        console.info('[jobs] discarded late output', { id, stepId, fields: Object.keys(tool.outputs) });
      }
      this.store.settleStep(scope, id, seq, key, timedOut
        ? { state: 'failed', error: { code: 'TOOL_TIMEOUT', message: '工具调用超时' } } : result, Date.now());
      this.changed(scope, id);
    } finally {
      this.cancels.delete(id);
    }
  }
}
