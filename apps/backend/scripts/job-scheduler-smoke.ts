import assert from 'node:assert/strict';
import { setImmediate as turn, setTimeout as delay } from 'node:timers/promises';
import Sqlite from 'better-sqlite3';
import { MotorResourcePool } from '../src/motor/resources/resource-pool.service';
import { LocalPlanRunner } from '../src/motor/jobs/plan/local-plan-runner';
import { PlanStore } from '../src/motor/jobs/plan/plan-store';
import { PlanTools } from '../src/motor/jobs/plan/plan-tools';
import { initializeJobSchema } from '../src/motor/jobs/persistence/job-schema';

export async function schedulerCases() {
  const db = new Sqlite(':memory:');
  initializeJobSchema(db);
  const pool = new MotorResourcePool();
  const tools = new PlanTools();
  const store = new PlanStore(db, 'owner', 5000, 10);
  const errors: string[] = [];
  const runner = new LocalPlanRunner(store, () => errors.push('scheduler'), tools, pool, {
    limits: { managed: 10, running: 2, graceMs: 40 },
  });
  const base = tools.resolve('text.report', '1')!;
  const release = new Map<string, () => void>();
  const signals = new Map<string, AbortSignal>();
  const run: typeof base.run = async ({ text }, id, _key, signal) => {
    signals.set(id, signal);
    await new Promise<void>(resolve => {
      release.set(id, resolve);
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
    return { report: String(text) };
  };
  const key = 'engine:fixture-x';
  tools.register({ ...base, toolId: 'fixed', resources: [{ key }], run });
  tools.register({ ...base, toolId: 'timeout', timeoutMs: 15, resources: [{ key }],
    capabilities: { survivesHost: true }, run });
  tools.register({ ...base, toolId: 'derived', resources: values => [{ key: 'workspace:' + values.text }],
    capabilities: { cancellableInFlight: true }, run });
  tools.register({ ...base, toolId: 'multi', resources: [{ key }, { key: 'workspace:a' }], run });
  const step = (toolId: string, text = 'a') => ({ id: toolId, toolId, version: '1', inputs: { text: { literal: text } } });
  let count = 0;
  const submit = (...steps: ReturnType<typeof step>[]) => runner.submit('s', {
    schemaVersion: 1, idempotencyKey: 'test-' + ++count, steps,
  }).jobId;
  const state = (id: string) => runner.status('s', id).state;
  const waiting = (id: string) => store.queue.listByScope('s').find(row => row.jobId === id)!.waiting;
  const until = async (check: () => boolean) => {
    for (let n = 0; n < 150 && !check(); n++) await delay(2);
    assert(check());
  };
  try {
    const a = submit(step('derived'));
    const both = submit(step('multi'));
    const fixed = submit(step('fixed'));
    const b = submit(step('derived', 'b'));
    await turn();
    assert.equal(waiting(both)!.resourceKey, 'workspace:a');
    assert.equal(waiting(b)!.kind, 'global_capacity');
    assert.deepEqual([...signals.keys()], [a, fixed]);
    assert.throws(() => runner.cancel('s', fixed), { code: 'JOB_CANCEL_UNSUPPORTED' });
    assert.equal(state(fixed), 'running');
    assert.equal(runner.cancel('s', both).state, 'cancelled');
    assert.equal(runner.cancel('s', a).state, 'cancelling');
    await until(() => state(b) === 'running');
    assert(signals.get(a)?.aborted);
    assert.equal(state(a), 'cancelled');
    assert(!signals.has(both));
    const partial = submit(step('text.report'), step('fixed'));
    release.get(b)!();
    await until(() => waiting(partial)?.resourceKey === key);
    runner.cancel('s', partial);
    assert.equal(runner.result('s', partial).steps[0].outputs?.report, 'a');
    release.get(fixed)!();
    await until(() => state(fixed) === 'succeeded');

    const slow = submit(step('timeout'), step('text.report'));
    const next = submit(step('fixed'));
    await until(() => state(slow) === 'timing_out');
    assert.throws(() => runner.result('s', slow), { code: 'JOB_RESULT_NOT_READY' });
    assert.equal(signals.get(slow)?.aborted, false);
    assert.equal(db.prepare("SELECT json_extract(execution_identity_json,'$.resourceKeys[0]') FROM motor_job_plan_steps WHERE job_id=? AND position=0").pluck().get(slow), key);
    await until(() => state(slow) === 'unknown');
    const unknown = runner.result('s', slow);
    assert.deepEqual(unknown.steps.map(s => s.state), ['needs_reconciliation', 'skipped']);
    assert.equal(store.queue.listFencedResources().length, 1);
    assert.equal(pool.inspect(key).drainingCount, 1);
    assert.equal(state(next), 'accepted');
    const one = submit(step('derived'));
    const two = submit(step('derived', 'b'));
    await until(() => state(one) === 'running' && state(two) === 'running');
    release.get(one)!();
    await until(() => state(one) === 'succeeded');
    assert.equal(state(next), 'accepted');
    release.get(slow)!();
    await until(() => state(next) === 'running');
    assert.deepEqual(runner.result('s', slow), unknown);
    assert.equal(store.queue.listFencedResources().length, 0);
    const closing = runner.shutdown();
    assert(signals.get(two)?.aborted);
    assert(!signals.get(next)?.aborted);
    assert.equal(pool.inspect(key).drainingCount, 1);
    release.get(next)!();
    await closing;
    assert.deepEqual(pool.snapshot(), []);
    assert.deepEqual(errors, []);
    console.log('PASS: scheduler capacity, skip blocked, withdrawal, cancellation, timeout fence, late settle and shutdown');
  } finally {
    for (const finish of release.values()) finish();
    await runner.shutdown();
    db.close();
  }
}
