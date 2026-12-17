import 'reflect-metadata';
import assert from 'node:assert/strict';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import Sqlite from 'better-sqlite3';
import { MotorResourcePool } from '../src/motor/resources/resource-pool.service';
import { ToolExecutor } from '../src/motor/motor-tool-runner/core/tool-executor';
import type { ToolRegistry } from '../src/motor/motor-tool-runner/core/tool-registry';
import type { ToolInstance } from '../src/motor/motor-tool-runner/core/tool-descriptor';
import type { MotorGateway } from '../src/motor/motor-tool-runner/neural/motor-gateway';
import { PlanTools, resolvePlanToolResources, ttsSource } from '../src/motor/jobs/plan/plan-tools';
import { PlanStore } from '../src/motor/jobs/plan/plan-store';
import { LocalPlanRunner } from '../src/motor/jobs/plan/local-plan-runner';
import { initializeJobSchema } from '../src/motor/jobs/persistence/job-schema';

export async function toolLeaseCases() {
  const pool = new MotorResourcePool();
  const db = new Sqlite(':memory:');
  initializeJobSchema(db);
  const key = 'instance:qwen3-mlx';
  const calls: string[] = [];
  let finish!: () => void;
  const plugin: ToolInstance = {
    status: 'ready',
    descriptor: { id: 'qwen3-mlx', name: 'fixture', type: 'builtin', version: '1',
      category: 'tts', contractVersion: '1.0', config: {}, capabilities: [{ name: 'tts.synthesize' }] },
    async execute(_cap, { text }, context) {
      assert(!('resourceLeases' in context));
      assert.equal(pool.inspect(key).activeCount, 1);
      calls.push(String(text));
      if (text === 'hold') await new Promise<void>(resolve => { finish = resolve; });
      if (text === 'error') throw new Error('fixture');
      return { success: true, data: { format: 'wav',
        audioUrl: context.publicBaseUrl + '/tts-cache/qwen3-mlx/speech-123.wav' } };
    },
  };
  const registry = { get: () => plugin } as unknown as ToolRegistry;
  const executor = new ToolExecutor(registry, { emit: async () => {} } as unknown as MotorGateway, pool);
  const direct = (text: string, timeout = 500, signal?: AbortSignal) =>
    executor.execute('qwen3-mlx', 'tts.synthesize', { text },
      { sessionId: 'direct', signal, interactiveWaitTimeoutMs: timeout });
  const tools = new PlanTools();
  tools.include(() => ttsSource(registry, executor));
  const store = new PlanStore(db, 'owner');
  const runner = new LocalPlanRunner(store, () => assert.fail('runner failed'), tools, pool);
  const submit = (id: string, text: string) => runner.submit('scope', { schemaVersion: 1, idempotencyKey: id,
    steps: [{ id: 'say', toolId: 'qwen3-mlx.tts.synthesize', version: '1.0', inputs: { text: { literal: text } } }] }).jobId;
  const turn = async (test: () => boolean) => {
    for (let i = 0; i < 50 && !test(); i++) await setImmediate();
    assert(test());
  };
  try {
    assert.deepEqual(resolvePlanToolResources(tools.resolve('text.count', '1')!, {}), []);
    const base = tools.resolve('text.report', '1')!;
    assert.deepEqual(resolvePlanToolResources({ ...base, providerInstanceId: 'legacy', resources: undefined }, {}), [{ key: 'instance:legacy' }]);
    assert.deepEqual(resolvePlanToolResources({ ...base, resources: v => [{ key: 'directory:' + v.dir }] }, { dir: 'one' }),
      [{ key: 'directory:one' }]);
    assert.deepEqual(resolvePlanToolResources({ ...base, providerInstanceId: 'fixture',
      resources: () => [{ key: 'workspace:a' }] }, {}), [{ key: 'workspace:a' }, { key: 'instance:fixture' }]);
    const id = submit('first', 'hold');
    await turn(() => calls.length === 1);
    assert.equal(pool.inspect(key).holders[0].ownerId, id);
    assert.equal(pool.inspect(key).interactiveWaitingCount, 0);
    const timedOut = await direct('timeout', 5);
    assert.equal(timedOut.error?.code, 'RESOURCE_WAIT_TIMEOUT');
    assert.match(timedOut.error?.message ?? '', /资源正被其他任务占用/);
    const abort = new AbortController();
    const cancelled = direct('abort', 500, abort.signal);
    abort.abort();
    assert.equal((await cancelled).error?.code, 'CANCELLED');
    const after = direct('later');
    assert.equal(pool.inspect(key).interactiveWaitingCount, 1);
    assert.deepEqual(calls, ['hold']);
    finish();
    assert((await after).success);
    assert.equal(runner.result('scope', id).state, 'succeeded');

    const running = direct('hold');
    await turn(() => calls.length === 3);
    const next = submit('next', 'next');
    await setImmediate();
    assert.equal(runner.status('scope', next).state, 'accepted');
    assert.equal(calls.length, 3);
    finish();
    await running;
    await turn(() => runner.status('scope', next).state === 'succeeded');
    assert.deepEqual(calls, ['hold', 'later', 'hold', 'next']);
    assert.equal((await direct('error')).error?.code, 'EXECUTION_ERROR');
    assert.deepEqual(pool.snapshot(), []);

    const inflight = new AbortController();
    const active = direct('hold', 500, inflight.signal);
    await turn(() => calls.at(-1) === 'hold');
    inflight.abort();
    assert.equal(pool.inspect(key).drainingCount, 1);
    assert.equal((await direct('too-early', 0)).error?.code, 'RESOURCE_WAIT_TIMEOUT');
    finish();
    await active;
    assert.deepEqual(pool.snapshot(), []);

    const grant = pool.tryAcquireAll([{ key }], { class: 'background', ownerId: 'job', label: 'job' });
    assert(grant.ok);
    const [lease] = grant.leases;
    const borrowed = (sessionId: string, credit = lease) => executor.execute('qwen3-mlx', 'tts.synthesize',
      { text: 'borrowed' }, { sessionId, resourceLeases: [credit] });
    assert.equal((await borrowed('other')).error?.code, 'RESOURCE_LEASE_INVALID');
    assert.equal((await borrowed('job', { ...lease })).error?.code, 'RESOURCE_LEASE_INVALID');
    assert((await borrowed('job')).success);
    assert(pool.owns(lease));
    pool.markDraining(lease);
    assert.equal((await borrowed('job')).error?.code, 'RESOURCE_LEASE_INVALID');
    pool.release(lease);

    let complete!: () => void;
    tools.register({ ...base, toolId: 'slow', timeoutMs: 5, resources: [{ key }],
      async run() {
        await new Promise<void>(resolve => { complete = resolve; });
        return { report: 'late' };
      } });
    const slow = runner.submit('scope', { schemaVersion: 1, idempotencyKey: 'slow',
      steps: [{ id: 'wait', toolId: 'slow', version: '1', inputs: { text: { literal: 'a' } } }] }).jobId;
    await setImmediate();
    await delay(20);
    assert.equal(pool.inspect(key).drainingCount, 1);
    assert.equal((await direct('during-drain', 0)).error?.code, 'RESOURCE_WAIT_TIMEOUT');
    complete();
    await turn(() => runner.status('scope', slow).state === 'failed');
    assert.equal(runner.result('scope', slow).steps[0].error?.code, 'TOOL_TIMEOUT');
    assert.deepEqual(pool.snapshot(), []);
    console.log('PASS: Job and direct tool leases, serialization, ownership, wait cancellation and late completion');
  } finally {
    await runner.shutdown();
    db.close();
  }
}
