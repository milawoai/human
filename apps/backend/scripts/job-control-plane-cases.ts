import { ToolInvocationLedger } from '../src/motor/invocations/tool-invocation-ledger';
import { ToolAdapterService } from '../src/motor/motor-tool-runner/core/tool-adapter.service';
import fs from 'node:fs';
import { ToolManagementController } from '../src/motor/tool-config/tool-management.controller';
import { registeredPlanToolsSource } from '../src/motor/jobs/plan/plan-tools';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { io } from 'socket.io-client';
import { DataSource } from 'typeorm';
import { JobsHostService } from '../src/motor/jobs/core/jobs-host.service';
import { jobDatabase } from '../src/motor/jobs/persistence/job-database';
import { JobHandler } from '../src/motor/jobs/neural/job-handler';
import { MotorResourcePool } from '../src/motor/resources/resource-pool.service';
import { NeuralHttpService } from '../src/neural/neural-http/neural-http.service';
import { RuntimeService } from '../src/runtime/runtime.service';
import { runtimeIdentity } from '../src/runtime/identity';
import { jobHttpFixture, pollJob } from './job-http-fixture';

type JobEvent = { topic: string; payload: any };

async function httpJson(url: string, init: RequestInit = {}) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(5000) });
  return { status: response.status, body: response.status === 401 ? undefined : await response.json() };
}

async function waitUntil(check: () => Promise<boolean> | boolean, timeoutMs = 4000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(15);
  }
  assert.fail('Condition timed out');
}

function assertSafeQueueItem(item: any) {
  assert.equal('spec' in item, false, 'queue item must not leak spec');
  assert.equal('prompt' in item, false, 'queue item must not leak prompt');
  assert.equal('outputs' in item, false, 'queue item must not leak outputs');
  assert.equal('report' in item, false, 'queue item must not leak report');
  assert.equal('fence_json' in item, false, 'queue item must not leak fence_json');
  assert.equal('executionIdentity' in item, false, 'queue item must not leak executionIdentity');
  assert.equal('awaitingApproval' in item, false, 'queue item must not leak approval path');
}

function assertNeuralWhitelistedQueue(queue: any) {
  for (const item of queue.jobs) {
    assertSafeQueueItem(item);
    assert.equal('error' in item, false, 'Neural queue item must omit internal error');
    assert.equal('reason' in item, false, 'Neural queue item must omit internal reason');
    assert.equal('progress' in item, false, 'Neural queue item must omit internal progress');
    assert.equal('fence' in item, false, 'Neural queue item must omit fence');
  }
  for (const res of queue.resources) {
    assert.equal('holders' in res, false, 'Neural queue resources must omit holders');
  }
}

export async function verifyJobControlPlane(
  f: Awaited<ReturnType<typeof jobHttpFixture>>,
  events: JobEvent[],
) {
  const ownerToken = randomBytes(32).toString('hex');
  f.app.get(RuntimeService).configure({ ownerToken, expectedServiceInstanceId: runtimeIdentity.instanceId });
  const authHeaders = { 'x-human-owner-token': ownerToken, 'content-type': 'application/json' };
  const host = f.app.get(JobsHostService);

  const releases = new Map<string, () => void>();
  const signals = new Map<string, AbortSignal>();
  const unregisterTools = host.planTools.include(() => [
    {
      toolId: 'cp.fixed',
      version: '1',
      name: '控制面固定资源工具',
      inputs: { label: 'string' },
      outputs: { ok: 'string' },
      resources: [{ key: 'engine:control-plane', defaultCapacity: 1 }],
      capabilities: { cancellableInFlight: false },
      async run({ label }, jobId, _key, signal) {
        signals.set(jobId, signal);
        await new Promise<void>(resolve => {
          releases.set(jobId, resolve);
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return { ok: String(label) };
      },
    },
    {
      toolId: 'cp.cancellable',
      version: '1',
      name: '控制面可中止工具',
      inputs: { label: 'string' },
      outputs: { ok: 'string' },
      resources: [{ key: 'engine:control-plane', defaultCapacity: 1 }],
      capabilities: { cancellableInFlight: true },
      async run({ label }, jobId, _key, signal) {
        signals.set(jobId, signal);
        await new Promise<void>(resolve => {
          releases.set(jobId, resolve);
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return { ok: String(label) };
      },
    },
  ]);

  try {
    // 1. HTTP owner-token & CORS guards
    assert.equal((await httpJson(`${f.baseUrl}/runtime/jobs/queue`)).status, 401);
    assert.equal((await httpJson(`${f.baseUrl}/runtime/jobs/queue`, {
      headers: { 'x-human-owner-token': 'wrong' },
    })).status, 401);
    assert.equal((await httpJson(`${f.baseUrl}/runtime/jobs/queue`, {
      headers: { ...authHeaders, origin: 'http://evil.example' },
    })).status, 401);
    assert.equal((await httpJson(`${f.baseUrl}/runtime/plan-jobs/missing/cancel`, { method: 'POST' })).status, 401);
    assert.equal((await httpJson(`${f.baseUrl}/runtime/plan-jobs/missing/cancel`, {
      method: 'POST', headers: { ...authHeaders, origin: 'http://evil.example' },
    })).status, 401);
    const badRecent = await httpJson(`${f.baseUrl}/runtime/jobs/queue?recent=abc`, { headers: authHeaders });
    assert.equal(badRecent.body.code, 'JOB_INVALID_INPUT');
    const hugeRecent = await httpJson(`${f.baseUrl}/runtime/jobs/queue?recent=201`, { headers: authHeaders });
    assert.equal(hugeRecent.body.code, 'JOB_INVALID_INPUT');
    const missingCancel = await httpJson(`${f.baseUrl}/runtime/plan-jobs/missing/cancel`, {
      method: 'POST', headers: authHeaders,
    });
    assert.equal(missingCancel.body.code, 'JOB_NOT_FOUND');

    // 2. Neural motor.job.queue.get server-verified caller auth & input validation
    const triggerQueueHttp = async (payload: unknown = {}, headers: Record<string, string> = {}, source?: unknown) => {
      const response = await fetch(`${f.baseUrl}/neural/trigger`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ kind: 'query', topic: 'motor.job.queue.get', payload, ...(source === undefined ? {} : { source }) }),
        signal: AbortSignal.timeout(5000),
      });
      return response.json() as Promise<any>;
    };
    const neuralHttp = f.app.get(NeuralHttpService);
    const jobHandler = f.app.get(JobHandler);
    // Unauthenticated external HTTP must be rejected regardless of omitted or spoofed body.source
    assert.equal((await f.trigger('motor.job.queue.get', {}, 'query')).code, 'JOB_SCOPE_MISMATCH');
    assert.equal((await triggerQueueHttp({}, {}, { actorId: 'body-panel', runtime: 'electron', system: 'body' })).code, 'JOB_SCOPE_MISMATCH');
    assert.equal((await triggerQueueHttp({}, {}, { actorId: 'neural-http', runtime: 'nest', system: 'neural' })).code, 'JOB_SCOPE_MISMATCH');
    assert.equal((await triggerQueueHttp({}, { 'x-human-owner-token': 'wrong' }, { actorId: 'body-panel', runtime: 'electron', system: 'body' })).code, 'JOB_SCOPE_MISMATCH');
    assert.equal((await triggerQueueHttp({}, { ...authHeaders, origin: 'http://evil.example' })).code, 'JOB_SCOPE_MISMATCH');
    // Direct handler call without server-verified context must also fail closed
    assert.equal((await jobHandler.handleCommand({
      id: 'direct-unverified', kind: 'query', topic: 'motor.job.queue.get',
      source: { actorId: 'body-panel', runtime: 'electron', system: 'body' }, timestamp: Date.now(), payload: {},
    })).code, 'JOB_SCOPE_MISMATCH');
    // Verified callers (owner-authenticated HTTP or in-process Nest) succeed and still enforce input validation
    assert.equal((await f.trigger('motor.job.queue.get', {}, 'command')).success, false);
    assert.equal((await triggerQueueHttp({ scopeKey: 'spoof' }, authHeaders)).code, 'JOB_INVALID_INPUT');
    assert.equal((await triggerQueueHttp({ recent: -1 }, authHeaders)).code, 'JOB_INVALID_INPUT');
    assert.equal((await triggerQueueHttp({ recent: 51 }, authHeaders)).code, 'JOB_INVALID_INPUT');
    assert.equal((await triggerQueueHttp({}, authHeaders)).success, true);
    const inProcessQueueRes = await neuralHttp.trigger({ kind: 'query', topic: 'motor.job.queue.get', payload: {} });
    assert.equal(inProcessQueueRes.success, true, JSON.stringify(inProcessQueueRes));
    assertNeuralWhitelistedQueue(inProcessQueueRes.data);

    // 3. Submit Plan A (non-cancellable in-flight) + Plan B (queued behind Plan A), check HTTP cancel & snapshots
    const planASubmit = await httpJson(`${f.baseUrl}/runtime/plan-jobs`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        schemaVersion: 1,
        idempotencyKey: 'cp-plan-a',
        steps: [{ id: 'hold', toolId: 'cp.fixed', version: '1', inputs: { label: { literal: 'A' } } }],
      }),
    });
    assert.equal(planASubmit.status, 202);
    assert.equal(planASubmit.body.success, true);
    const planAId: string = planASubmit.body.data.jobId;
    await waitUntil(() => releases.has(planAId));

    const planAStatus = await httpJson(`${f.baseUrl}/runtime/plan-jobs/${planAId}`, { headers: authHeaders });
    assert.equal(planAStatus.body.data.kind, 'execution-plan');
    assert.equal(planAStatus.body.data.state, 'running');
    assert.equal(planAStatus.body.data.currentStepId, 'hold');
    assert.equal(planAStatus.body.data.capabilities.canWithdraw, false);
    assert.equal(planAStatus.body.data.capabilities.canCancel, false);
    assert.equal(planAStatus.body.data.steps[0].toolId, 'cp.fixed');
    assert.equal(planAStatus.body.data.steps[0].toolName, '控制面固定资源工具');

    const unsupportedCancel = await httpJson(`${f.baseUrl}/runtime/plan-jobs/${planAId}/cancel`, {
      method: 'POST', headers: authHeaders,
    });
    assert.equal(unsupportedCancel.body.success, false);
    assert.equal(unsupportedCancel.body.code, 'JOB_CANCEL_UNSUPPORTED');

    const planBSubmit = await httpJson(`${f.baseUrl}/runtime/plan-jobs`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        schemaVersion: 1,
        idempotencyKey: 'cp-plan-b',
        steps: [
          { id: 's1', toolId: 'cp.fixed', version: '1', inputs: { label: { literal: 'B1' } } },
          { id: 's2', toolId: 'text.count', version: '1', inputs: { text: { literal: 'hello' } } },
        ],
      }),
    });
    assert.equal(planBSubmit.status, 202);
    const planBId: string = planBSubmit.body.data.jobId;

    // Wait for scheduler to record Plan B waiting reason (global_capacity on this limit=1 fixture)
    await waitUntil(async () => {
      const res = await httpJson(`${f.baseUrl}/runtime/plan-jobs/${planBId}`, { headers: authHeaders });
      return Boolean(res.body.data?.waiting);
    });

    const planBStatus = (await httpJson(`${f.baseUrl}/runtime/plan-jobs/${planBId}`, { headers: authHeaders })).body.data;
    const httpQueue = (await httpJson(`${f.baseUrl}/runtime/jobs/queue`, { headers: authHeaders })).body.data;
    const neuralQueueRes = await triggerQueueHttp({}, authHeaders);
    assert.equal(neuralQueueRes.success, true, JSON.stringify(neuralQueueRes));
    const neuralQueue = neuralQueueRes.data;

    assert.equal(httpQueue.limits.running, 1);
    assert.equal(httpQueue.limits.managed, 3);
    assert.equal(httpQueue.limits.runningCount, 1);
    assert.equal(httpQueue.limits.managedCount, 2);
    assert.deepEqual(neuralQueue.limits, httpQueue.limits);
    const httpPoolEntry = httpQueue.resources.find((r: any) => r.key === 'engine:control-plane' && r.activeCount === 1);
    assert.ok(httpPoolEntry && Array.isArray(httpPoolEntry.holders) && httpPoolEntry.holders.length === 1);
    const neuralPoolEntry = neuralQueue.resources.find((r: any) => r.key === 'engine:control-plane' && r.activeCount === 1);
    assert.ok(neuralPoolEntry);
    assertNeuralWhitelistedQueue(neuralQueue);

    const httpPlanB = httpQueue.jobs.find((j: any) => j.jobId === planBId);
    const neuralPlanB = neuralQueue.jobs.find((j: any) => j.jobId === planBId);
    assert.ok(httpPlanB && neuralPlanB);
    for (const item of httpQueue.jobs) assertSafeQueueItem(item);
    assert.deepEqual(httpPlanB.waiting, planBStatus.waiting);
    assert.deepEqual(neuralPlanB.waiting, planBStatus.waiting);
    assert.deepEqual(httpPlanB.capabilities, planBStatus.capabilities);
    assert.deepEqual(neuralPlanB.capabilities, planBStatus.capabilities);
    assert.equal(httpPlanB.enqueuedAt, planBStatus.enqueuedAt);
    assert.equal(httpPlanB.currentStepId, 's1');
    assert.equal(planBStatus.capabilities.canWithdraw, true);
    assert.equal(planBStatus.capabilities.canCancel, false);

    // Withdraw queued Plan B via HTTP POST /runtime/plan-jobs/:id/cancel
    const planBCancel = await httpJson(`${f.baseUrl}/runtime/plan-jobs/${planBId}/cancel`, {
      method: 'POST', headers: authHeaders,
    });
    assert.equal(planBCancel.status, 200);
    assert.equal(planBCancel.body.success, true);
    assert.equal(planBCancel.body.data.state, 'cancelled');
    assert.equal(planBCancel.body.data.waiting, undefined);
    assert.equal(planBCancel.body.data.capabilities.canWithdraw, false);
    assert.deepEqual(planBCancel.body.data.steps.map((s: any) => s.state), ['skipped', 'skipped']);

    // Release Plan A and verify events for both Plan A & Plan B
    releases.get(planAId)!();
    await waitUntil(async () => (await httpJson(`${f.baseUrl}/runtime/plan-jobs/${planAId}`, { headers: authHeaders })).body.data.state === 'succeeded');
    const planAEvents = events.filter(e => e.topic === 'motor.job.changed' && e.payload.jobId === planAId);
    assert.deepEqual(planAEvents.map(e => e.payload.state), ['accepted', 'running', 'succeeded']);
    assert.ok(planAEvents.every((e, i) => !i || e.payload.seq > planAEvents[i - 1].payload.seq));
    assert.ok(events.some(e => e.topic === 'motor.job.settled' && e.payload.jobId === planAId && e.payload.state === 'succeeded'));
    assert.ok(events.some(e => e.topic === 'motor.job.settled' && e.payload.jobId === planBId && e.payload.state === 'cancelled'));

    // 4. In-flight cancellable plan job via HTTP POST /runtime/plan-jobs/:id/cancel
    // Also verify canCancel tracks actual in-flight handle even if tool definition reloads/disappears mid-flight.
    const planCSubmit = await httpJson(`${f.baseUrl}/runtime/plan-jobs`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        schemaVersion: 1,
        idempotencyKey: 'cp-plan-c',
        steps: [
          { id: 'c1', toolId: 'cp.cancellable', version: '1', inputs: { label: { literal: 'C1' } } },
          { id: 'c2', toolId: 'text.count', version: '1', inputs: { text: { literal: 'after' } } },
        ],
      }),
    });
    const planCId: string = planCSubmit.body.data.jobId;
    await waitUntil(() => releases.has(planCId));
    const planCRunning = (await httpJson(`${f.baseUrl}/runtime/plan-jobs/${planCId}`, { headers: authHeaders })).body.data;
    assert.equal(planCRunning.capabilities.canCancel, true);
    assert.equal(planCRunning.capabilities.canWithdraw, false);

    // Unregister the tool while planC is in-flight: canCancel must stay true from the live cancel handle
    const named = await httpJson(f.baseUrl + '/runtime/jobs/history/list', {method:'POST',headers:authHeaders,
      body:JSON.stringify({filter:{state:'succeeded',query:'控制面固定资源工具'}})});
    assert.ok(named.body.data.jobs.some((j:any) => j.jobId === planAId));
    unregisterTools();
    const planCAfterUnload = (await httpJson(`${f.baseUrl}/runtime/plan-jobs/${planCId}`, { headers: authHeaders })).body.data;
    assert.equal(planCAfterUnload.capabilities.canCancel, true, 'in-flight canCancel must reflect actual cancel handle');

    const planCCancel = await httpJson(`${f.baseUrl}/runtime/plan-jobs/${planCId}/cancel`, {
      method: 'POST', headers: authHeaders,
    });
    assert.equal(planCCancel.body.success, true);
    assert.equal(planCCancel.body.data.state, 'cancelling');
    await waitUntil(async () => (await httpJson(`${f.baseUrl}/runtime/plan-jobs/${planCId}`, { headers: authHeaders })).body.data.state === 'cancelled');
    assert.ok(signals.get(planCId)?.aborted);
    const planCResult = (await httpJson(`${f.baseUrl}/runtime/plan-jobs/${planCId}/result`, { headers: authHeaders })).body.data;
    assert.deepEqual(planCResult.steps.map((s: any) => s.state), ['cancelled', 'skipped']);
    assert.ok(events.some(e => e.topic === 'motor.job.changed' && e.payload.jobId === planCId && e.payload.state === 'cancelling'));
    assert.ok(events.some(e => e.topic === 'motor.job.settled' && e.payload.jobId === planCId && e.payload.state === 'cancelled'));

    // 5. Legacy Job waiting/capabilities/enqueuedAt consistency across get + queue + Neural
    const runningLegacy = await f.trigger('motor.job.submit', {
      idempotencyKey: 'cp-legacy-run', kind: 'pi-workspace', spec: { cwd: '.', prompt: 'WAIT_FOR_CANCEL' },
    });
    await pollJob(f, runningLegacy.data.jobId, state => state === 'running');
    const queuedLegacy = await f.trigger('motor.job.submit', {
      idempotencyKey: 'cp-legacy-wait', kind: 'pi-workspace', spec: { cwd: '.', prompt: 'Read public.txt' },
    });
    await waitUntil(async () => Boolean((await f.trigger('motor.job.get', { jobId: queuedLegacy.data.jobId })).data.waiting));
    const legacyGet = (await f.trigger('motor.job.get', { jobId: queuedLegacy.data.jobId })).data;
    const legacyQueueItem = (await httpJson(`${f.baseUrl}/runtime/jobs/queue`, { headers: authHeaders }))
      .body.data.jobs.find((j: any) => j.jobId === queuedLegacy.data.jobId);
    const legacyNeuralItem = (await triggerQueueHttp({}, authHeaders))
      .data.jobs.find((j: any) => j.jobId === queuedLegacy.data.jobId);
    assert.deepEqual(legacyQueueItem.waiting, legacyGet.waiting);
    assert.deepEqual(legacyNeuralItem.waiting, legacyGet.waiting);
    assert.deepEqual(legacyQueueItem.capabilities, legacyGet.capabilities);
    assert.equal(legacyQueueItem.enqueuedAt, legacyGet.enqueuedAt);
    assert.equal(legacyGet.capabilities.canWithdraw, true);
    assert.equal(legacyGet.capabilities.canCancel, false);

    await f.trigger('motor.job.cancel', { jobId: queuedLegacy.data.jobId });
    await f.trigger('motor.job.cancel', { jobId: runningLegacy.data.jobId });
    await pollJob(f, runningLegacy.data.jobId, state => state === 'cancelled');
    const history = (op: string, value: unknown, headers: Record<string,string> = authHeaders) =>
      httpJson(`${f.baseUrl}/runtime/jobs/history/${op}`, { method:'POST', headers, body: JSON.stringify(value) });
    for (const op of ['list','preview','confirm','usage','policy-preview','policy-save']) {
      assert.equal((await history(op,{},{})).status, 401);
      assert.equal((await history(op,{}, {...authHeaders,origin:'http://evil.example'})).status, 401);
    }
    const usage = (await history('usage',{})).body.data;
    assert.equal(usage.policy.enabled,false);
    assert.ok(usage.databaseBytes > 0);
    const draft = (await history('policy-preview',{...usage.policy, days:45})).body.data;
    assert.equal(draft.count,0);
    assert.equal((await history('policy-save',{token:draft.token})).body.data.policy.days,45);
    const filter = { state:'succeeded', query:'cp.fixed' };
    const list = (await history('list',{filter})).body.data;
    assert.ok(list.jobs.some((j:any) => j.jobId === planAId));
    assert.ok(list.history.deletable.includes(planAId));
    const preview = (await history('preview',{jobId:planAId})).body.data;
    assert.equal(preview.count,1);
    const confirmed = (await history('confirm',{token:preview.token})).body.data;
    assert.deepEqual(confirmed.ids,[planAId]);
    assert.equal((await history('confirm',{token:preview.token})).body.code,'JOB_STALE_VERSION');
    const replay = await httpJson(`${f.baseUrl}/runtime/plan-jobs`, {method:'POST', headers:authHeaders,
      body: JSON.stringify({schemaVersion:1,idempotencyKey:'cp-plan-a',
        steps:[{id:'hold',toolId:'cp.fixed',version:'1',inputs:{label:{literal:'A'}}}]})});
    assert.equal(replay.body.code,'JOB_DELETED');
    assert.equal((await history('list',{filter})).body.data.history.total,0);
  } finally {
    for (const finish of releases.values()) finish();
    unregisterTools();
  }
  console.log('Job control plane (HTTP cancel, queue, Neural motor.job.queue.get & plan events): PASS');
}

export async function verifyPlanTimeoutAndResourceQueue() {
  const prevRunning = process.env.HUMAN_JOB_MAX_GLOBAL_RUNNING_UNITS;
  const prevManaged = process.env.HUMAN_JOB_MAX_MANAGED_JOBS;
  const prevGrace = process.env.HUMAN_JOB_TIMEOUT_GRACE_MS;
  const prevPlan = process.env.HUMAN_ENABLE_PLAN_JOBS;
  process.env.HUMAN_JOB_MAX_GLOBAL_RUNNING_UNITS = '2';
  process.env.HUMAN_JOB_MAX_MANAGED_JOBS = '10';
  process.env.HUMAN_JOB_TIMEOUT_GRACE_MS = '50';
  process.env.HUMAN_ENABLE_PLAN_JOBS = '1';

  const f = await jobHttpFixture(false, undefined, true);
  const socket = io(`${f.baseUrl}/neural`, { transports: ['websocket'], autoConnect: false });
  const events: JobEvent[] = [];
  const waitSocket = (name: string) => new Promise<void>((resolve, reject) => {
    const ready = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { socket.off(name, ready); reject(new Error(`WS ${name} timeout`)); }, 3000);
    socket.once(name, ready);
  });
  const releases = new Map<string, () => void>();
  try {
    const token = randomBytes(32).toString('hex');
    f.app.get(RuntimeService).configure({ ownerToken: token, expectedServiceInstanceId: runtimeIdentity.instanceId });
    const authHeaders = { 'x-human-owner-token': token, 'content-type': 'application/json' };
    const host = f.app.get(JobsHostService);

    await verifyPluginManagement(f, authHeaders);
    socket.on('message', msg => events.push(msg));
    const connected = waitSocket('connect'); socket.connect(); await connected;
    const registered = waitSocket('registered');
    socket.emit('register', { protocolVersion: 1, serviceInstanceId: 'cp-timeout-client',
      actor: { actorId: 'cp-timeout-client', runtime: 'electron', system: 'body' } });
    await registered;
    const subscribed = waitSocket('subscribed');
    socket.emit('subscribe', { topics: ['motor.job.*'], kinds: ['event'] });
    await subscribed;

    const unregister = host.planTools.include(() => [
      {
        toolId: 'cp.res.hold',
        version: '1',
        name: '资源占位工具',
        inputs: { label: 'string' },
        outputs: { ok: 'string' },
        resources: [{ key: 'engine:shared-cp', defaultCapacity: 1 }],
        async run({ label }, jobId) {
          await new Promise<void>(resolve => releases.set(jobId, resolve));
          return { ok: String(label) };
        },
      },
      {
        toolId: 'cp.res.slow',
        version: '1',
        name: '超时宽限工具',
        inputs: { label: 'string' },
        outputs: { ok: 'string' },
        timeoutMs: 25,
        resources: [{ key: 'engine:timeout-cp', defaultCapacity: 1 }],
        capabilities: { survivesHost: true },
        async run({ label }, jobId) {
          await new Promise<void>(resolve => releases.set(jobId, resolve));
          return { ok: String(label) };
        },
      },
    ]);

    try {
      // 1. Resource-busy waiting events (seq bump + aheadCount update + no duplicates) & partial withdrawal
      const first = (await httpJson(`${f.baseUrl}/runtime/plan-jobs`, {
        method: 'POST', headers: authHeaders,
        body: JSON.stringify({
          schemaVersion: 1, idempotencyKey: 'res-first',
          steps: [{ id: 'hold', toolId: 'cp.res.hold', version: '1', inputs: { label: { literal: 'one' } } }],
        }),
      })).body.data.jobId as string;
      await waitUntil(() => releases.has(first));

      const multi = (await httpJson(`${f.baseUrl}/runtime/plan-jobs`, {
        method: 'POST', headers: authHeaders,
        body: JSON.stringify({
          schemaVersion: 1, idempotencyKey: 'res-multi',
          steps: [
            { id: 'step1', toolId: 'text.count', version: '1', inputs: { text: { literal: 'abcde' } } },
            { id: 'step2', toolId: 'cp.res.hold', version: '1', inputs: { label: { literal: 'two' } } },
          ],
        }),
      })).body.data.jobId as string;

      await waitUntil(async () => {
        const status = (await httpJson(`${f.baseUrl}/runtime/plan-jobs/${multi}`, { headers: authHeaders })).body.data;
        return status.waiting?.kind === 'resource_busy' && status.waiting?.stepId === 'step2';
      });
      const behind = (await httpJson(`${f.baseUrl}/runtime/plan-jobs`, {
        method: 'POST', headers: authHeaders,
        body: JSON.stringify({
          schemaVersion: 1, idempotencyKey: 'res-behind',
          steps: [{ id: 'wait', toolId: 'cp.res.hold', version: '1', inputs: { label: { literal: 'three' } } }],
        }),
      })).body.data.jobId as string;

      await waitUntil(() => events.some(e => e.topic === 'motor.job.changed'
        && e.payload.jobId === behind && e.payload.waiting?.kind === 'resource_busy' && e.payload.waiting?.aheadCount === 1));
      const behindEventsBefore = events.filter(e => e.topic === 'motor.job.changed' && e.payload.jobId === behind).length;
      await delay(50);
      assert.equal(
        events.filter(e => e.topic === 'motor.job.changed' && e.payload.jobId === behind).length,
        behindEventsBefore,
        'unchanged waiting reason must not emit duplicate motor.job.changed events',
      );

      const multiStatus = (await httpJson(`${f.baseUrl}/runtime/plan-jobs/${multi}`, { headers: authHeaders })).body.data;
      const neuralHttp = f.app.get(NeuralHttpService);
      const neuralQueueRes = (await neuralHttp.trigger({ kind: 'query', topic: 'motor.job.queue.get', payload: {} })).data;
      assertNeuralWhitelistedQueue(neuralQueueRes);
      const multiQueue = neuralQueueRes.jobs.find((j: any) => j.jobId === multi);
      assert.equal(multiStatus.currentStepId, 'step2');
      assert.equal(multiStatus.capabilities.canWithdraw, true);
      assert.deepEqual(multiQueue.waiting, multiStatus.waiting);
      assert.equal(multiQueue.waiting.resourceKey, 'engine:shared-cp');
      assert.equal(multiQueue.waiting.aheadCount, 0);

      // Withdraw multi -> behind's aheadCount drops 1 -> 0 and emits motor.job.changed with bumped seq
      const withdrawn = (await httpJson(`${f.baseUrl}/runtime/plan-jobs/${multi}/cancel`, {
        method: 'POST', headers: authHeaders,
      })).body.data;
      assert.equal(withdrawn.state, 'cancelled');
      assert.deepEqual(withdrawn.steps.map((s: any) => s.state), ['succeeded', 'skipped']);
      const partialResult = (await httpJson(`${f.baseUrl}/runtime/plan-jobs/${multi}/result`, { headers: authHeaders })).body.data;
      assert.equal(partialResult.steps[0].outputs.count, 5);

      await waitUntil(() => events.some(e => e.topic === 'motor.job.changed'
        && e.payload.jobId === behind && e.payload.waiting?.kind === 'resource_busy' && e.payload.waiting?.aheadCount === 0));

      releases.get(first)!();
      await waitUntil(() => releases.has(behind));
      releases.get(behind)!();
      await waitUntil(() => events.some(e => e.topic === 'motor.job.settled' && e.payload.jobId === behind && e.payload.state === 'succeeded'));
      const behindChanged = events.filter(e => e.topic === 'motor.job.changed' && e.payload.jobId === behind);
      assert.ok(behindChanged.length >= 4);
      assert.ok(behindChanged.every((e, i) => !i || e.payload.seq > behindChanged[i - 1].payload.seq),
        'waiting updates and execution transitions must have strictly increasing seq');

      // 2. Interactive resource acquire/release emits motor.job.queue.changed without holders
      const pool = f.app.get(MotorResourcePool);
      const interactiveLease = await pool.acquireInteractive(
        { key: 'engine:interactive-only', defaultCapacity: 1 },
        { class: 'interactive', ownerId: 'fg-session', label: 'Foreground TTS' },
        { timeoutMs: 500 },
      );
      pool.release(interactiveLease);
      await waitUntil(() => events.some(e => e.topic === 'motor.job.queue.changed'
        && e.payload.key === 'engine:interactive-only' && e.payload.reason === 'released'));
      for (const qe of events.filter(e => e.topic === 'motor.job.queue.changed')) {
        assert.equal('holders' in qe.payload, false, 'motor.job.queue.changed must not expose holders');
      }

      // 3. timing_out -> unknown + timeoutRequestedAt + draining -> drained event + no settled event
      const slow = (await httpJson(`${f.baseUrl}/runtime/plan-jobs`, {
        method: 'POST', headers: authHeaders,
        body: JSON.stringify({
          schemaVersion: 1, idempotencyKey: 'timeout-plan',
          steps: [{ id: 'slow', toolId: 'cp.res.slow', version: '1', inputs: { label: { literal: 'late' } } }],
        }),
      })).body.data.jobId as string;

      await waitUntil(() => events.some(e => e.topic === 'motor.job.changed' && e.payload.jobId === slow && e.payload.state === 'timing_out'));
      const timingOutEvent = events.find(e => e.topic === 'motor.job.changed' && e.payload.jobId === slow && e.payload.state === 'timing_out')!;
      assert.ok(typeof timingOutEvent.payload.timeoutRequestedAt === 'number');
      assert.ok(!events.some(e => e.topic === 'motor.job.settled' && e.payload.jobId === slow));

      await waitUntil(async () => (await httpJson(`${f.baseUrl}/runtime/plan-jobs/${slow}`, { headers: authHeaders })).body.data.state === 'unknown');
      const slowStatus = (await httpJson(`${f.baseUrl}/runtime/plan-jobs/${slow}`, { headers: authHeaders })).body.data;
      const queueAfter = (await httpJson(`${f.baseUrl}/runtime/jobs/queue`, { headers: authHeaders })).body.data;
      const neuralQueueAfter = (await neuralHttp.trigger({ kind: 'query', topic: 'motor.job.queue.get', payload: {} })).data;
      assertNeuralWhitelistedQueue(neuralQueueAfter);
      const slowQueue = queueAfter.jobs.find((j: any) => j.jobId === slow);
      const slowNeural = neuralQueueAfter.jobs.find((j: any) => j.jobId === slow);
      assert.equal(slowQueue.timeoutRequestedAt, slowStatus.timeoutRequestedAt);
      assert.equal(slowQueue.capabilities.canWithdraw, false);
      assert.equal('fence' in slowQueue, false, 'in-process draining job must not expose manual restart fence clear');
      assert.ok(slowQueue.error && slowQueue.reason, 'HTTP owner queue retains error/reason diagnostics');
      assert.ok(slowNeural && !('error' in slowNeural) && !('reason' in slowNeural), 'Neural queue omits error/reason diagnostics');
      assert.ok(queueAfter.resources.some((r: any) => r.key === 'engine:timeout-cp' && r.drainingCount === 1 && r.holders.length === 1));
      assert.ok(neuralQueueAfter.resources.some((r: any) => r.key === 'engine:timeout-cp' && r.drainingCount === 1 && !('holders' in r)));
      assert.ok(events.some(e => e.topic === 'motor.job.changed' && e.payload.jobId === slow && e.payload.state === 'unknown'));
      assert.ok(!events.some(e => e.topic === 'motor.job.settled' && e.payload.jobId === slow));
      assert.ok(events.some(e => e.topic === 'motor.job.queue.changed' && e.payload.key === 'engine:timeout-cp' && e.payload.reason === 'draining'));

      // Cannot manually clear fence while the in-process call is still draining
      const clearWhileDraining = await httpJson(`${f.baseUrl}/runtime/jobs/${slow}/clear-fence`, {
        method: 'POST', headers: authHeaders,
      });
      assert.equal(clearWhileDraining.status, 200);
      assert.equal(clearWhileDraining.body.success, false);
      assert.equal(clearWhileDraining.body.code, 'JOB_INVALID_TRANSITION');

      releases.get(slow)!();
      await waitUntil(() => events.some(e => e.topic === 'motor.job.queue.changed'
        && e.payload.key === 'engine:timeout-cp' && e.payload.reason === 'drained'));
      await waitUntil(async () => {
        const res = (await httpJson(`${f.baseUrl}/runtime/jobs/queue`, { headers: authHeaders })).body.data;
        return !res.resources.some((r: any) => r.key === 'engine:timeout-cp');
      });

      // 4. Restart-installed fence: visible even with recent=0, omitted from Neural, owner-only clear-fence wakes waiters
      const db = jobDatabase(f.app.get(DataSource));
      const fencedAt = Date.now();
      const fenceId = 'restart-fence-cp';
      db.prepare('UPDATE motor_jobs SET execution_fenced=1, fence_json=? WHERE job_id=?').run(
        JSON.stringify({
          fenceId,
          resourceKeys: ['engine:timeout-cp'],
          executionIdentity: { pid: 43210, processGroupId: 43210, resourceKeys: ['engine:timeout-cp'] },
          reason: 'previous host exited; execution outcome could not be confirmed',
          fencedAt,
        }),
        slow,
      );
      pool.installFence(fenceId, 'engine:timeout-cp', 'Unconfirmed previous execution');

      const blockedByFence = (await httpJson(`${f.baseUrl}/runtime/plan-jobs`, {
        method: 'POST', headers: authHeaders,
        body: JSON.stringify({
          schemaVersion: 1, idempotencyKey: 'blocked-by-fence',
          steps: [{ id: 'slow', toolId: 'cp.res.slow', version: '1', inputs: { label: { literal: 'after-clear' } } }],
        }),
      })).body.data.jobId as string;

      await waitUntil(async () => {
        const q = (await httpJson(`${f.baseUrl}/runtime/jobs/queue?recent=0`, { headers: authHeaders })).body.data;
        const waitingJob = q.jobs.find((j: any) => j.jobId === blockedByFence);
        return waitingJob?.waiting?.kind === 'resource_busy' && waitingJob?.waiting?.blockerSummary === 'fenced';
      });

      const ownerQueueFenced = (await httpJson(`${f.baseUrl}/runtime/jobs/queue?recent=0`, { headers: authHeaders })).body.data;
      const fencedItem = ownerQueueFenced.jobs.find((j: any) => j.jobId === slow);
      assert.ok(fencedItem, 'fenced unknown job must remain visible even when recent=0');
      assert.deepEqual(fencedItem.fence, {
        fenceId,
        resourceKeys: ['engine:timeout-cp'],
        fencedAt,
        reason: 'previous host exited; execution outcome could not be confirmed',
        pid: 43210,
        processGroupId: 43210,
      });

      const neuralQueueFenced = (await neuralHttp.trigger({ kind: 'query', topic: 'motor.job.queue.get', payload: { recent: 0 } })).data;
      assertNeuralWhitelistedQueue(neuralQueueFenced);

      assert.equal((await httpJson(`${f.baseUrl}/runtime/jobs/${slow}/clear-fence`, { method: 'POST' })).status, 401);
      assert.equal((await httpJson(`${f.baseUrl}/runtime/jobs/${slow}/clear-fence`, {
        method: 'POST', headers: { ...authHeaders, origin: 'http://evil.example' },
      })).status, 401);

      const cleared = await httpJson(`${f.baseUrl}/runtime/jobs/${slow}/clear-fence`, {
        method: 'POST', headers: authHeaders,
      });
      assert.equal(cleared.status, 200);
      assert.equal(cleared.body.success, true);
      assert.deepEqual(cleared.body.data, { jobId: slow, clearedResourceKeys: ['engine:timeout-cp'] });

      await waitUntil(() => events.some(e => e.topic === 'motor.job.queue.changed'
        && e.payload.key === 'engine:timeout-cp' && e.payload.reason === 'fence_cleared'));
      await waitUntil(() => releases.has(blockedByFence));
      releases.get(blockedByFence)!();
      await waitUntil(() => events.some(e => e.topic === 'motor.job.settled'
        && e.payload.jobId === blockedByFence && e.payload.state === 'succeeded'));

      const clearAgain = await httpJson(`${f.baseUrl}/runtime/jobs/${slow}/clear-fence`, {
        method: 'POST', headers: authHeaders,
      });
      assert.equal(clearAgain.status, 200);
      assert.equal(clearAgain.body.success, false);
      assert.equal(clearAgain.body.code, 'JOB_INVALID_TRANSITION');

      const ownerQueueCleared = (await httpJson(`${f.baseUrl}/runtime/jobs/queue?recent=0`, { headers: authHeaders })).body.data;
      assert.equal(ownerQueueCleared.jobs.some((j: any) => j.jobId === slow), false);
    } finally {
      for (const finish of releases.values()) finish();
      unregister();
    }
  } finally {
    socket.disconnect();
    await f.close();
    if (prevRunning === undefined) delete process.env.HUMAN_JOB_MAX_GLOBAL_RUNNING_UNITS; else process.env.HUMAN_JOB_MAX_GLOBAL_RUNNING_UNITS = prevRunning;
    if (prevManaged === undefined) delete process.env.HUMAN_JOB_MAX_MANAGED_JOBS; else process.env.HUMAN_JOB_MAX_MANAGED_JOBS = prevManaged;
    if (prevGrace === undefined) delete process.env.HUMAN_JOB_TIMEOUT_GRACE_MS; else process.env.HUMAN_JOB_TIMEOUT_GRACE_MS = prevGrace;
    if (prevPlan === undefined) delete process.env.HUMAN_ENABLE_PLAN_JOBS; else process.env.HUMAN_ENABLE_PLAN_JOBS = prevPlan;
  }
  console.log('Job control plane timeout/resource queue: PASS');
}

async function verifyPluginManagement(
  f: Awaited<ReturnType<typeof jobHttpFixture>>,
  headers: Record<string, string>,
) {
  const { config, id, registry, motor, pool, executor, index, runs } = f.plugin!;
  const host = f.app.get(JobsHostService);
  const dispose = host.planTools.include(() => registeredPlanToolsSource(registry, executor));
  const url = f.baseUrl + '/runtime/tools/' + id + '/';
  const post = async (action: string) => (await httpJson(url + action, { method: 'POST', headers })).body;
  const catalog = async () =>
    (await httpJson(f.baseUrl + '/runtime/plan-jobs/tools', { headers })).body.data.find(
      (tool: any) => tool.toolId === id + '.items.json',
    );
  const disk = () => fs.readFileSync(index, 'utf8');
  const active = () => config.loadIndexStrict().tools.find((t) => t.id === id)?.enabled;
  let release!: () => void;
  await motor.registerTool({
    descriptor: {
      id: 'parallel',
      config: {},
      type: 'builtin',
      name: 'parallel',
      version: '1',
      capabilities: [{ name: 'wait', resources: [{ key: 'parallel:custom' }] }],
    },
    status: 'idle',
    async execute() {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { success: true };
    },
  });
  const other = registry.get('parallel');
  const pending = executor.execute('parallel', 'wait', {}, { sessionId: 'other' });
  const abort = new AbortController();
  try {
    await waitUntil(() => !!release);
    const original = disk();
    const directory = f.baseUrl + '/runtime/tools';
    const entry = async () => (await httpJson(directory, { headers })).body.data.find((t: any) => t.id === id);
    for (const auth of [{}, { ...headers, origin: 'https://invalid.example' }]) {
      assert.equal((await httpJson(directory, { headers: auth as HeadersInit })).status, 401);
      assert.equal((await httpJson(url + 'doctor', { method: 'POST', headers: auth as HeadersInit })).status, 401);
    }
    try {
      fs.writeFileSync(index, '{');
      assert.equal((await httpJson(directory, { headers })).body.code, 'TOOL_INDEX_CORRUPTED');
      fs.writeFileSync(index, JSON.stringify({ ...JSON.parse(original), tools: JSON.parse(original).tools.map(
        (item: any) => item.id === id ? { ...item, enabled: true } : item,
      ) }));
      const pendingLoad = await entry();
      assert.equal(pendingLoad.enabled, true);
      assert.equal(pendingLoad.loaded, false);
    } finally {
      fs.writeFileSync(index, original);
    }
    const initial = await entry();
    assert.equal(initial.enabled, false);
    assert.equal(initial.loaded, false);
    const detail = (await httpJson(directory + '/' + id, { headers })).body.data;
    assert.equal(detail.loaded, false);
    assert.equal(detail.removable, true);
    assert.equal(detail.dependencies[0].command, 'jq');
    assert(!('config' in detail) && !('lifecycle' in detail));
    assert.deepEqual(Object.keys(initial).sort(), ['enabled', 'id', 'loaded', 'name', 'status']);
    assert(Array.isArray((await post('doctor')).data));
    assert.equal(disk(), original);
    const controller = f.app.get(ToolManagementController);
    await assert.rejects(controller.enable({ headers, socket: { remoteAddress: '192.0.2.1' } } as any, id), {
      status: 401,
    });
    for (const action of ['enable', 'disable', 'remove']) {
      for (const auth of [
        {},
        { 'x-human-owner-token': 'bad' },
        { ...headers, origin: 'https://invalid.example' },
      ]) {
        assert.equal(
          (await httpJson(url + action, { method: 'POST', headers: auth as HeadersInit })).status,
          401,
        );
      }
    }
    assert.equal(disk(), original);
    assert.equal(await catalog(), undefined);
    const load = motor.loadSingleTool;
    try {
      motor.loadSingleTool = async () => {
        throw Error('TOOL_UNAVAILABLE');
      };
      assert.equal((await post('enable')).code, 'TOOL_UNAVAILABLE');
      assert.equal(active(), false);
      assert(!registry.has(id));
    } finally {
      motor.loadSingleTool = load;
    }
    const registration = config.describeRegistration(id);
    const grants = registration.capabilities.map(c => ({
      capability: c.name, user: 'allow', agent: 'allow', automation: 'deny',
    }));
    const enable = () => httpJson(url + 'enable', {
      method: 'POST', headers, body: JSON.stringify({ version: registration.version, grants }),
    });
    grants[0].automation = 'invalid';
    assert.equal((await enable()).body.code, 'INVALID_INPUT');
    assert.equal(active(), false);
    const afterFailure = (await httpJson(directory + '/' + id, { headers })).body.data;
    assert.deepEqual(afterFailure.grants, detail.grants);
    grants[0].automation = 'deny';
    assert.equal((await enable()).body.success, true);
    assert.equal(executor.grants().find(g => g.toolId === id)!.grants.automation.mode, 'deny');
    assert.equal(active(), true);
    assert.equal((await entry()).loaded, false);
    assert.equal((await entry()).status, 'unloaded');
    assert.equal((await httpJson(url + 'runtime')).status, 401);
    assert.equal((await httpJson(url + 'runtime/stop', {method:'POST'})).status, 401);
    assert.equal((await httpJson(url + 'runtime/start', {method:'POST'})).status, 401);
    assert.equal((await httpJson(url + 'runtime/acknowledge', {method:'POST'})).status, 401);
    assert.equal((await httpJson(url + 'runtime', {headers})).body.data.loaded, false);
    assert.equal((await entry()).enabled, true);
    const listed = await catalog();
    assert.equal(listed.description, '统计 JSON 列表');
    assert.equal(listed.inputMeta.text.label, 'JSON');

    // Exercise the real owner HTTP envelopes consumed by the desktop IPC bridge.
    const plans = f.baseUrl + '/runtime/plan-jobs';
    const submit = async (key: string) => (await httpJson(plans, {
      method: 'POST', headers, body: JSON.stringify({
        schemaVersion: 1, idempotencyKey: key,
        steps: [{ id: 'run', toolId: listed.toolId, version: listed.version, inputs: { text: { literal: 'mock' } } }],
      }),
    })).body;
    const instance = registry.get(id)!;
    const execute = instance.execute;
    try {
      instance.validate = () => 'INVALID_URL';
      const rejected = await submit('s4-submit');
      assert.equal(rejected.code, 'INVALID_URL');
      assert.match(rejected.msg, /仅支持公开 http\/https 链接，禁止访问本机或内网地址/);
      assert.equal(runs().length, 0);
      delete instance.validate;
      instance.execute = async () => ({ success: false, error: { code: 'SSRF_BLOCKED', message: 'private trace' } });
      const accepted = await submit('s4-step');
      assert(accepted.success);
      const job = plans + '/' + accepted.data.jobId;
      await waitUntil(async () => (await httpJson(job, { headers })).body.data.state === 'failed');
      const result = (await httpJson(job + '/result', { headers })).body;
      assert.equal(result.data.steps[0].error.code, 'SSRF_BLOCKED');
      assert.match(result.data.steps[0].error.message, /禁止访问本机或内网地址/);
      assert(!JSON.stringify(result).includes('private trace'));
      const reportsUrl = f.baseUrl + '/runtime/tool-invocations/jobs/' + accepted.data.jobId;
      assert.equal((await httpJson(reportsUrl)).status, 401);
      const reports = (await httpJson(reportsUrl, {headers})).body.data;
      assert.equal(reports.length, 1);
      assert.equal(reports[0].report.detail, 'private trace');
    } finally {
      delete instance.validate;
      instance.execute = execute;
    }
    const before = disk();
    const busy = async () => {
      for (const action of ['disable', 'remove']) {
        assert.equal((await post(action)).code, 'TOOL_BUSY');
        assert.equal(disk(), before);
        assert(registry.has(id));
      }
    };
    const running = executor.execute(
      id,
      'items.json',
      { text: 'hold' },
      { sessionId: 'jq', signal: abort.signal },
    );
    await waitUntil(() => runs().length === 1);
    assert.equal((await entry()).loaded, true);
    await busy();
    abort.abort();
    await running;
    const key = 'instance:' + id;
    const grant = pool.tryAcquireAll([{ key }], { class: 'background', ownerId: 'held', label: 'held' });
    assert(grant.ok);
    pool.markDraining(grant.leases[0]);
    await busy();
    pool.release(grant.leases[0]);
    pool.installFence('fixture-fence', key, 'external');
    await busy();
    pool.clearFence('fixture-fence');
    const rename = fs.renameSync;
    try {
      fs.renameSync = (from, to) => {
        if (to === index) throw Error('MOCK_IO');
        rename(from, to);
      };
      for (const action of ['disable', 'remove']) {
        assert.equal((await post(action)).code, 'TOOL_UPDATE_FAILED');
        assert.equal(disk(), before);
        assert(await catalog());
      }
    } finally {
      fs.renameSync = rename;
    }
    for (const cap of registration.capabilities) {
      executor.updateGrant({ toolId: id, version: registration.version, capability: cap.name,
        principal: 'automation', mode: 'allow' });
    }
    await verifyInvocations(f, headers);
    assert((await post('disable')).success);
    assert.equal(active(), false);
    assert(!registry.has(id));
    assert.equal(await catalog(), undefined);
    assert((await post('enable')).success);
    assert((await post('remove')).success);
    assert.equal(await entry(), undefined);
    const register = async (payload: unknown, auth = headers) => httpJson(url + 'register', {
      method: 'POST', headers: auth, body: JSON.stringify(payload),
    });
    const pkg = { packageName: 'human-fixture-jq-items', origin: 'installed' };
    assert.equal((await register(pkg, {})).status, 401);
    assert.equal((await register({ ...pkg, enabled: true })).body.code, 'INVALID_PACKAGE_REQUEST');
    assert.equal((await register(pkg)).body.success, true);
    assert.equal((await entry()).enabled, false);
    assert.equal((await entry()).loaded, false);
    assert.equal((await register(pkg)).body.code, 'TOOL_ALREADY_REGISTERED');
    assert((await post('remove')).success);
    assert.equal(active(), undefined);
    assert(!registry.has(id));
    assert.equal(await catalog(), undefined);
    const root = fs.realpathSync(f.directory) + '/local-source';
    fs.mkdirSync(root + '/config', { recursive: true });
    fs.writeFileSync(root + '/package.json', JSON.stringify({ name:'demo-local', version:'1', main:'index.js' }));
    fs.writeFileSync(root + '/config/demo.json', JSON.stringify({
      id:'demo', name:'Demo', type:'builtin', version:'1', providerModule:'demo-local',
      capabilities:[{name:'read'}],
    }));
    const script = 'require("node:fs").writeFileSync(__dirname + "/loaded","yes")';
    fs.writeFileSync(root + '/index.js', script);
    const dev = (path: string, body: unknown, auth = headers) => httpJson(directory + '/' + path, {
      method: 'POST', headers: auth, body:JSON.stringify(body),
    });
    for (const auth of [{}, {...headers, origin:'https://invalid.example'}]) {
      for (const path of ['development/preview','development/register','demo/development/reload','demo/development/revoke'])
        assert.equal((await dev(path, {root}, auth as Record<string,string>)).status, 401);
    }
    assert.equal((await register({...pkg, origin:'development'})).body.success, false);
    const preview = async () => (await dev('development/preview', {root})).body.data.token;
    const accept = async (token:string) => (await dev('development/register', {token})).body;
    fs.writeFileSync(root + '/sample.wasm', Buffer.from('\0asm token="binary fixture"'));
    fs.writeFileSync(root + '/sample.txt', 'token="literal"');
    assert.equal((await dev('development/preview',{root})).body.code,'TOOL_UPDATE_FAILED');
    fs.unlinkSync(root + '/sample.txt');
    const stale = await preview();
    fs.writeFileSync(root + '/index.js', script + ';');
    assert.equal((await accept(stale)).code,'TOOL_CONFIG_CHANGED');
    const token = await preview();
    assert.equal((await accept(token)).data.enabled,false);
    assert.equal((await accept(token)).success,false);
    assert.equal((await accept(await preview())).code,'TOOL_ALREADY_REGISTERED');
    assert.equal((await dev('demo/enable',{})).body.success,true);
    assert.equal(registry.loaded('demo'),false);
    const demo = () => config.loadToolConfig('tools/demo.json')!.development!;
    const originalSource = demo();
    const demoInstance = registry.get('demo')!;
    const ledger = executor.invocations;
    const activeFor = ledger.activeFor.bind(ledger);
    try {
      ledger.activeFor = key => key === 'demo' ? [{ state:'running', cancellable:false } as any] : activeFor(key);
      const draining = config.changeDevelopment('demo', true, motor, 100);
      assert(executor.draining.has('demo'));
      assert.equal(config.loadIndexStrict().tools.find(t => t.id === 'demo')?.enabled,true);
      config.registerPackageTool({toolId:id,...pkg, origin:'installed'});
      await assert.rejects(draining,/TOOL_BUSY/);
      assert.equal(registry.get('demo'),demoInstance);
      assert(!executor.revokedInstances.has(demoInstance));
      assert(!executor.draining.has('demo'));
      assert.equal(config.loadIndexStrict().tools.find(t => t.id === 'demo')?.enabled,true);
      config.unregisterTool(id);
    } finally { ledger.activeFor = activeFor; }
    for (const body of [{}, {version:'1', grants:[{capability:'read',user:'allow',agent:'deny',automation:'deny'}]}]) {
      const residual = registry.get('demo')!;
      executor.revokedInstances.add(residual);
      config.setToolEnabled('demo',false);
      assert.equal((await dev('demo/enable',body)).body.success,true);
      assert.notEqual(registry.get('demo'),residual);
    }
    const manifest = fs.readFileSync(root + '/package.json','utf8');
    fs.appendFileSync(root + '/package.json',' ');
    const reload = () => dev('demo/development/reload',{confirm:true});
    assert.equal((await reload()).body.code,'TOOL_CONFIG_CHANGED');
    assert(registry.has('demo'));
    fs.writeFileSync(root + '/package.json',manifest);
    fs.appendFileSync(root + '/index.js','// rebuilt');
    assert.equal((await dev('demo/doctor',{})).body.success,false);
    assert.equal((await reload()).body.data.restartRequired,true);
    assert.notEqual(demo().digest,originalSource.digest);
    assert.notEqual(demo().registration,originalSource.registration);
    assert.equal((await dev('demo/doctor',{})).body.success,true);
    assert(!registry.has('demo'));
    assert.equal((await dev('development/register',{token:await preview(),replace:true})).body.success,true);
    assert(!fs.readdirSync(config.getToolsDir()).some(f=>f.startsWith('demo-') && f.endsWith('.backup.json')));
    fs.renameSync(root,root + '-old');
    fs.cpSync(root + '-old',root,{recursive:true});
    assert.equal((await dev('demo/doctor',{})).body.success,false);
    fs.renameSync(root + '/index.js',root + '/original.js');
    fs.symlinkSync(root + '-old/index.js',root + '/index.js');
    assert.equal((await dev('development/preview',{root})).body.code,'PATH_ESCAPE');
    assert.equal((await dev('demo/development/revoke',{confirm:true})).body.data.revoked,true);
    assert.equal((await dev('demo/enable',{})).body.success,false);
    assert(fs.existsSync(root + '/original.js') && !fs.existsSync(root + '/loaded') && !fs.existsSync(root + '-old/loaded'));
    console.log('PASS: development Owner preview, replay, conflict, reload, identity, escape and revoke');
    assert.equal(registry.get('parallel'), other);
    assert.equal(pool.inspect('parallel:custom').activeCount, 1);
    await assert.rejects(motor.unloadSingleTool('parallel'), /TOOL_BUSY/);
    console.log(
      'PASS: owner-only tool HTTP, plan catalog, busy/drain/fence, rollback, other running tool preserved',
    );
  } finally {
    abort.abort();
    release?.();
    dispose();
    assert((await pending).success);
    await motor.unloadSingleTool('parallel');
  }
}

async function verifyInvocations(f: Awaited<ReturnType<typeof jobHttpFixture>>, headers: Record<string, string>) {
  const { registry, executor, runs, pool, id } = f.plugin!;
  const base = f.baseUrl + '/runtime/tool-invocations';
  const get = async (path = '') => (await httpJson(base + path, { headers })).body;
  const post = async (path: string, body = {}) =>
    (await httpJson(base + path, { headers, method: 'POST', body: JSON.stringify(body) })).body;
  const request = { toolId: id + '.items.json', version: '1', inputs: { text: 'hold' } };
  for (const auth of [{}, { ...headers, origin: 'https://invalid.example' }]) {
    assert.equal((await httpJson(base, { headers: auth as HeadersInit })).status, 401);
    assert.equal((await httpJson(base, { headers: auth as HeadersInit, method: 'POST' })).status, 401);
  }
  assert.equal((await post('', { ...request, principal: 'system' })).success, false);
  assert.equal((await post('', { ...request, inputs: { text: 'hold', extra: true } })).success, false);
  const publicTools = (await get('/tools')).data;
  assert(publicTools.some((item: any) => item.toolId === request.toolId));
  assert(!publicTools.some((item: any) => item.toolId.endsWith('.items.count')));
  const db = jobDatabase(f.source);
  const jobs = () => db.prepare('SELECT count(*) AS n FROM motor_jobs').get();
  const before = jobs() as { n: number };
  const offset = runs().length;
  const first = (await post('', request)).data.invocationId;
  await waitUntil(() => runs().length > offset);
  const live = (await get('/' + first)).data;
  assert.equal(live.state, 'running');
  assert.equal(live.principal, 'user');
  assert(live.elapsedMs >= 0);
  const next = (await post('', { ...request, inputs: { text: '["private_marker",2]' } })).data.invocationId;
  await waitUntil(async () => (await get('/' + next)).data.state === 'waiting');
  assert((await post('/' + first + '/cancel')).success);
  await waitUntil(async () => (await get('/' + first)).data.state === 'cancelled');
  assert(runs()[offset].closed && runs()[offset].signal.aborted);
  await waitUntil(async () => (await get('/' + next)).data.state === 'succeeded');
  assert.equal((await get('/' + next + '/result')).data.count, 2);
  assert(!runs()[offset + 1].signal.aborted);
  assert.deepEqual(jobs(), { n: before.n + 2 });
  assert.equal(f.app.get(JobsHostService).planStatus(live.jobId).source, 'toolbox');
  assert.equal(f.app.get(JobsHostService).planStatus(live.jobId).state, 'cancelled');
  assert(live.jobId && live.stepId === 'run');
  const nextRow = (await get('/' + next)).data;
  assert.notEqual(nextRow.jobId, live.jobId);
  const jobRow = db.prepare('SELECT state,spec_json FROM motor_jobs WHERE job_id=?').get(nextRow.jobId) as any;
  assert.equal(jobRow.state,'succeeded');
  assert(!jobRow.spec_json.includes('private_marker'));
  assert.equal(JSON.parse(fs.readFileSync(nextRow.report.path,'utf8')).output.count, 2);
  assert.equal(pool.inspect('instance:' + id).activeCount, 0);
  assert.equal((await post('/' + next + '/cancel')).success, false);
  const adapter = new ToolAdapterService(executor, registry);
  let vetoed = false;
  const agent = adapter.getAllTools(undefined, { sessionId: 'agent-session', runId: 'agent-run', stopped: () => { vetoed = true; } })
    .find(t => t.name === request.toolId)!;
  const reply = await agent.execute('agent-call', { text: '[3]' });
  assert.equal((reply.details as {count: number}).count, 1);
  const history = (await get()).data;
  const record = history.find((item: any) => item.principal === 'agent');
  assert.equal(record.sessionId, 'agent-session');
  assert.equal(record.runId, 'agent-run');
  assert.equal((await get('/' + record.invocationId + '/result')).success, false);
  assert(history.some((item: any) => item.jobId && item.stepId === 'run'));
  assert(history.some((item: any) => item.principal === 'system'));
  // A trusted automation entry point cannot inherit a user result handle.
  assert((await executor.executeAutomation('rule-1', id, 'items.json', { text: '[1]' },
    {sessionId: 'automation-session'})).success);
  const automation = (await get()).data.find((row: any) => row.principal === 'automation');
  assert.equal(automation.ruleId, 'rule-1');
  assert.equal((await get('/' + automation.invocationId + '/result')).success, false);
  assert.equal((await httpJson(base + '/' + next + '/result')).status, 401);
  assert.equal((await httpJson(base + '/' + first + '/cancel', { method: 'POST' })).status, 401);
  const held = agent.execute('agent-hold', { text: 'hold' });
  await waitUntil(async () => (await get()).data.some((r: any) => r.toolCallId === 'agent-hold' && r.state === 'running'));
  const activeAgent = (await get()).data.find((r: any) => r.toolCallId === 'agent-hold');
  assert((await post('/' + activeAgent.invocationId + '/cancel')).success);
  await held;
  assert(runs().at(-1)?.closed);
  assert.equal((await get('/' + activeAgent.invocationId)).data.state, 'cancelled');
  assert.equal((await get('/' + next + '/result')).data.count, 2);

  const stopped = (await get('/' + activeAgent.invocationId)).data;
  assert.equal(stopped.errorCode, 'USER_STOPPED');
  assert(vetoed);
  assert.deepEqual([stopped.completed,stopped.total],[23,100]);
  const retry = () => executor.executeAgent(id, 'items.json', { text: '[99]' }, { sessionId: 'agent-session' }, 'agent-run');
  assert.equal((await retry()).error?.code, 'USER_STOPPED');
  adapter.finishRun('agent-session','agent-run');
  assert.equal(typeof db.prepare('SELECT ended_at FROM tool_suppressions WHERE invocation=?')
    .pluck().get(stopped.invocationId), 'number');
  assert((await post('/' + stopped.invocationId + '/resume')).success);
  assert((await retry()).success);

  const neural = f.app.get(require('../src/neural/neural-http/neural-http.service').NeuralHttpService) as any;
  neural.registerCommandHandler(f.plugin!.motor);
  assert.equal((await f.plugin!.motor.handleCommand({topic:'motor.tool.execute'} as any)).success,false);
  assert.equal((await f.plugin!.motor.handleCommand({topic:'motor.tool.reload'} as any,
    {transport:'http',trustedHost:false})).success,false);
  for (const path of ['/grants','/approvals']) {
    assert.equal((await httpJson(base+path)).status,401);
    assert.equal((await httpJson(base+path,{headers:{...headers,origin:'https://example.org'}})).status,401);
  }
  const trigger = async (action: string, auth: HeadersInit) => (await httpJson(f.baseUrl + '/neural/trigger', {
    method: 'POST', headers: { 'content-type':'application/json', ...auth }, body: JSON.stringify({ kind:'command',topic:'motor.tool.' + action,
      payload:{tool:id,capability:'items.json',parameters:{text:'[1]'},principal:'system',sessionId:'forged'} })
  })).body;
  for (const action of ['execute','start','restart','stop','reload','install','list','status']) {
    for (const auth of [{}, {...headers,origin:'https://example.org'}, {...headers,'x-human-owner-token':'bad'}])
      assert.equal((await trigger(action,auth as HeadersInit)).code,'PERMISSION_DENIED');
  }
  const previousIds = new Set((await get()).data.map((r:any)=>r.invocationId));
  const ownerReply = await trigger('execute',headers);
  assert(ownerReply.success, JSON.stringify(ownerReply));
  const bridge = (await get()).data.find((r:any)=>!previousIds.has(r.invocationId));
  assert.equal(bridge?.principal,'user',JSON.stringify(ownerReply));
  assert.notEqual(bridge.sessionId,'forged');
  const descriptor = registry.get(id)!.descriptor;
  const cap = descriptor.capabilities.find(c=>c.name==='items.json')!;
  const grant = (mode:string) => post('/grants',{toolId:id,version:descriptor.version,capability:cap.name,principal:'agent',mode});
  assert((await grant('deny')).success);
  assert(!adapter.getAllTools().some(t=>t.name===request.toolId));
  assert.equal((await retry()).error?.code,'PERMISSION_DENIED');
  assert((await trigger('execute',headers)).success);
  assert((await grant('ask')).success);
  const pending = retry();
  const approval = (await get('/approvals')).data[0];
  assert.equal(approval.capability,cap.name);
  assert((await post('/approvals/'+approval.id,{allow:true})).success);
  assert((await pending).success);
  assert(!(await post('/approvals/'+approval.id,{allow:true})).success);
  assert((await grant('allow')).success);
  const blocker = (await post('',request)).data.invocationId;
  await waitUntil(async () => (await get('/'+blocker)).data.state==='running');
  const queued = retry();
  await waitUntil(async () => (await get()).data.some((r:any)=>r.runId==='agent-run' && r.state==='waiting'));
  assert((await grant('deny')).success);
  assert((await post('/'+blocker+'/cancel')).success);
  assert.equal((await queued).error?.code,'PERMISSION_DENIED');
  assert((await grant('allow')).success);
  // Withdrawing a queued call must not interrupt the non-cancellable holder.
  const previousCancellation = cap.job!.cancellableInFlight;
  cap.job!.cancellableInFlight = false;
  const release = pool.tryAcquireAll([{ key: 'instance:' + id }], { class: 'background', ownerId: 'hold', label: 'hold' });
  assert(release.ok);
  const beforeWithdraw = runs().length;
  try {
    const waiting = (await post('', request)).data.invocationId;
    await waitUntil(() => !!db.prepare('SELECT waiting_json FROM motor_jobs WHERE job_id=(SELECT job_id FROM tool_invocations WHERE invocation_id=?)').pluck().get(waiting));
    assert.equal((await get('/' + waiting)).data.cancellable, true);
    const waitingJob = (await get('/' + waiting)).data.jobId;
    f.app.get(JobsHostService).cancelPlan(waitingJob);
    await waitUntil(async () => (await get('/' + waiting)).data.state === 'cancelled');
    assert.equal(pool.inspect('instance:' + id).interactiveWaitingCount, 0);
    assert.equal(runs().length, beforeWithdraw);
    const automate = (sessionId: string) => executor.executeAutomation('rule-2', id, cap.name, {text:'[1]'}, {sessionId});
    const active = automate('trigger-1');
    await waitUntil(() => pool.inspect('instance:' + id).interactiveWaitingCount === 1);
    const row = (await get()).data.find((r:any) => r.sessionId === 'trigger-1');
    assert((await post('/' + row.invocationId + '/cancel')).success);
    assert.equal((await active).error?.code, 'USER_STOPPED');
    assert.equal((await automate('trigger-1')).error?.code, 'USER_STOPPED');
    const ended = () => db.prepare('SELECT ended_at FROM tool_suppressions WHERE invocation=?')
      .pluck().get(row.invocationId);
    assert.equal(ended(), null);
    executor.finishAutomationTrigger('rule-2','trigger-1');
    assert.equal(typeof ended(), 'number');
    assert.equal((await automate('trigger-1')).error?.code, 'USER_STOPPED');
  } finally {
    for (const lease of release.leases) pool.release(lease);
  }
  assert((await executor.executeAutomation('rule-2',id,cap.name,{text:'[1]'},{sessionId:'trigger-2'})).success);
  const running = (await post('', request)).data.invocationId;
  await waitUntil(async () => (await get('/'+running)).data.state === 'running');
  assert.equal((await get('/'+running)).data.cancellable, false);
  assert.equal((await post('/'+running+'/cancel')).code, 'NOT_CANCELLABLE');
  await waitUntil(async () => (await get('/'+running)).data.state === 'failed', 7000);
  cap.job!.cancellableInFlight = previousCancellation;
  const original = cap.audience;
  cap.audience=['system'];
  assert(!adapter.getAllTools().some(t=>t.name===request.toolId));
  assert(!(await get('/tools')).data.some((t:any)=>t.toolId===request.toolId));
  assert(!(await trigger('execute',headers)).success);
  assert.equal((await retry()).error?.code,'PERMISSION_DENIED');
  assert((await executor.execute(id,cap.name,{text:'[1]'},{sessionId:'internal'})).success);
  cap.audience=original;
  const oldRisk = cap.risk;
  cap.risk='private-read';
  assert(!executor.visible(id,cap.name,'system'));
  assert(executor.visible(id,cap.name,'user'));
  assert(!(await grant('allow')).success);
  cap.risk='bulk-write';
  assert(!executor.visible(id,cap.name,'automation'));
  assert(!(await grant('allow')).success);
  const params={text:'[1]'};
  const changed = executor.executeAgent(id,cap.name,params,{sessionId:'mutation'},'changed');
  const approvalId = (await get('/approvals')).data[0].id;
  params.text='[2]';
  assert((await post('/approvals/'+approvalId,{allow:true})).success);
  assert.equal((await changed).error?.code,'PERMISSION_DENIED');
  cap.risk='controlled-write';
  for (const invalid of [[], ['missing'], ['text','text']]) {
    cap.pathFields = invalid;
    assert(!executor.visible(id,cap.name,'user'));
  }
  cap.pathFields=['text'];
  assert(!(await grant('allow')).success);
  assert((await post('/grants',{toolId:id,version:descriptor.version,capability:cap.name,principal:'agent',
    mode:'allow',directory:f.directory})).success);
  assert.equal((await executor.executeAgent(id,cap.name,{text:process.cwd()},{sessionId:'paths'},'paths')).error?.code,
    'PERMISSION_DENIED');
  const authorizePath = (text:string) => executor.invocations.policy.authorize(descriptor,cap,
    {principal:'agent',runId:'paths'},'paths',{text},new AbortController().signal);
  const file = f.directory + '/existing-file';
  fs.writeFileSync(file,'test');
  await authorizePath(file);
  await authorizePath(f.directory);
  assert.throws(() => authorizePath(f.directory + '/not-created'), /PERMISSION_DENIED/);
  const link = f.directory + '/link';
  fs.symlinkSync(file,link);
  const recheck = await authorizePath(link);
  fs.unlinkSync(link);
  fs.symlinkSync(process.cwd(),link);
  assert.throws(recheck,/PERMISSION_DENIED/);
  cap.pathFields=undefined;
  assert(!executor.visible(id,cap.name,'user'));
  cap.risk=oldRisk;

  // Use the shipped video.info manifest but replace network access with a deterministic provider.
  const video = require('../../../packages/human-tools/yt-dlp-tool/config/yt-dlp.json');
  let failDownload = false;
  const capability = video.capabilities[0];
  const output = { title: 'offline', uploader: 'fixture', duration: 10, webpageUrl: 'https://example.org/video' };
  await registry.register({
    descriptor: { ...video, config: {}, capabilities: video.capabilities.map((c:any) => ({
      ...c, parametersSchema: c.parameters, returnsSchema: c.returns })) },
    status: 'idle',
    async execute(name) {
      if (name === 'video.download' && failDownload)
        return {success:false,error:{code:'EXECUTION_ERROR',message:'yt-dlp（退出码 1）ERROR: HTTP Error 403 https://example.org/?private_marker=1'}};
      return { success: true, data: name === 'video.download'
      ? {filePath: f.directory + '/demo.mp4', sizeBytes: 123} : output }; },
  });
  try {
    const toolId = video.id + '.' + capability.name;
    const inputs = { url: 'https://example.org/video?private_marker=1' };
    const call = (await post('', { toolId, version: capability.job.version, inputs })).data.invocationId;
    await waitUntil(async () => (await get('/' + call)).data.state === 'succeeded');
    assert.deepEqual((await get('/' + call + '/result')).data, output);
    const downloadId = 'yt-dlp.video.download';
    const download = (await get('/tools')).data.find((t:any) => t.toolId === downloadId);
    assert.equal(download.inputMeta.outputDir.pathKind, 'directory');
    assert(!executor.visible(video.id,'video.download','agent'));
    const saved = (await post('', {toolId: downloadId, version: download.version,
      inputs: {...inputs, outputDir: f.directory}})).data.invocationId;
    await waitUntil(async () => (await get('/' + saved)).data.state === 'succeeded');
    assert.equal((await get('/' + saved + '/result')).data.filePath, f.directory + '/demo.mp4');
    const successReport = (await get('/' + saved)).data.report;
    assert.equal(JSON.parse(fs.readFileSync(successReport.path,'utf8')).output.sizeBytes, 123);
    failDownload = true;
    const failedDownload = (await post('', {toolId: downloadId, version: download.version,
      inputs: {...inputs, outputDir: f.directory}})).data.invocationId;
    await waitUntil(async () => (await get('/' + failedDownload)).data.state === 'failed');
    const report = (await get('/' + failedDownload)).data.report;
    assert.match(report.detail, /HTTP Error 403/);
    const json = fs.readFileSync(report.path,'utf8');
    assert.equal(JSON.parse(json).detail, report.detail);
    assert(!json.includes('private_marker'));
    assert.equal(fs.statSync(report.path).mode & 0o077, 0);
    assert((await get('/' + call)).data.report.path);
    assert.equal((await get('/' + failedDownload + '/result')).success, false);
    const videoTool = adapter.getAllTools(undefined, {sessionId:'chat',runId:'turn'}).find(t=>t.name === toolId)!;
    const modelResult = await videoTool.execute('tool-call', inputs);
    assert.deepEqual(modelResult.details, output);
    const delegated = (await get()).data.find((item:any) => item.sessionId === 'chat');
    assert.equal(delegated.principal, 'agent');
    assert.notEqual(delegated.invocationId, call);
    assert.equal((await get('/' + delegated.invocationId + '/result')).success, false);
    assert.equal((await get('/' + delegated.invocationId)).data.report, undefined);
    const jobsHost = f.app.get(JobsHostService);
    const preview = jobsHost.previewHistory({ jobId: (await get('/' + saved)).data.jobId });
    assert.equal(jobsHost.confirmHistory({ token: preview.token }).deleted, 1);
    assert(!fs.existsSync(successReport.path));
    assert(fs.existsSync(report.path));
    assert.equal((await get('/' + saved + '/result')).success, false);
  } finally {
    await registry.unregister(video.id);
  }

  // Verify M4 L1 direct catalog controls (boolean, enum, default, persist, sensitive block) and Owner runtime REST.
  await registry.register({
    descriptor: {
      id: 'l1-fixture',
      name: 'L1 表单测试',
      type: 'builtin',
      version: '1.0',
      config: {},
      capabilities: [{
        name: 'video.convert',
        risk: 'public-read',
        job: { enabled: true, version: '1.0', cancellableInFlight: true },
        parametersSchema: {
          source: { type: 'string', label: '源文件', required: true },
          format: { type: 'string', enum: ['mp3', 'wav'], default: 'wav', required: false, persist: true },
          normalize: { type: 'boolean', default: true, required: false, persist: true },
          apiToken: { type: 'string', required: false, persist: true },
        } as any,
        returnsSchema: { summary: { type: 'string' }, loud: { type: 'boolean' } },
      }],
    },
    status: 'ready',
    async execute(_cap, params) {
      if (params.source === 'bad') return { success:false, error:{code:'EXECUTION_ERROR',message:'codec unavailable ' + params.apiToken} };
      return { success: true, data: { summary: `${params.source}:${params.format}`, loud: Boolean(params.normalize) } };
    },
  });
  try {
    const l1Item = (await get('/tools')).data.find((t: any) => t.toolId === 'l1-fixture.video.convert');
    assert(l1Item);
    assert.equal(l1Item.category, 'video');
    assert.equal(l1Item.inputMeta.format.persist, true);
    assert.deepEqual(l1Item.inputMeta.format.options, ['mp3', 'wav']);
    assert.equal(l1Item.inputMeta.apiToken.sensitive, true);
    assert.equal(l1Item.inputMeta.apiToken.persist, undefined);
    assert.equal((await post('', { toolId: 'l1-fixture.video.convert', version: '1.0', inputs: { source: 'clip', format: 'aac' } })).code, 'INVALID_INPUT');
    const bad = (await post('', {toolId: l1Item.toolId,version:l1Item.version,inputs:{source:'bad',apiToken:'private_marker'}})).data;
    await waitUntil(async () => (await get('/' + bad.invocationId)).data.state === 'failed');
    const badReport = (await get('/' + bad.invocationId)).data.report;
    assert.match(badReport.detail,/codec unavailable/);
    assert(!fs.readFileSync(badReport.path,'utf8').includes('private_marker'));
    const l1Call = (await post('', { toolId: 'l1-fixture.video.convert', version: '1.0', inputs: { source: 'clip' } })).data.invocationId;
    await waitUntil(async () => (await get('/' + l1Call)).data.state === 'succeeded');
    assert.deepEqual((await get('/' + l1Call + '/result')).data, { summary: 'clip:wav', loud: true });
    const activeRuntimes = (await httpJson(f.baseUrl + '/runtime/tools/runtimes/active', { headers })).body;
    assert(activeRuntimes.success && activeRuntimes.data.some((r: any) => r.id === id));
    assert((await httpJson(f.baseUrl + '/runtime/tools/' + id + '/runtime/stop', { method: 'POST', headers, body: '{}' })).body.success);
    assert.equal((await httpJson(f.baseUrl + '/runtime/tools/' + id + '/runtime', { headers })).body.data.paused, true);
    assert((await httpJson(f.baseUrl + '/runtime/tools/' + id + '/runtime/start', { method: 'POST', headers, body: '{}' })).body.success);
    assert.equal((await httpJson(f.baseUrl + '/runtime/tools/' + id + '/runtime', { headers })).body.data.paused, false);
  } finally {
    await registry.unregister('l1-fixture');
  }

  const rows = db.prepare('SELECT * FROM tool_invocations').all();
  assert(!JSON.stringify(rows).includes('private_marker'));
  assert(!JSON.stringify(rows).includes('private trace'));
  const slow = registry.get(id)!.descriptor.capabilities.find(c => c.name === 'items.json')!.job!;
  const previous = slow.timeoutMs;
  try {
    slow.timeoutMs = 100;
    const timed = (await post('', request)).data.invocationId;
    await waitUntil(async () => (await get('/' + timed)).data.state === 'failed');
    assert.equal((await get('/' + timed)).data.errorCode, 'TOOL_TIMEOUT');
    assert(runs().at(-1)?.closed);
  } finally {
    slow.timeoutMs = previous;
  }
  db.prepare(`UPDATE tool_invocations SET host_pid=2147483647, host_id='lost-host', finished_at=NULL, state='running'
    WHERE invocation_id=?`).run(first);
  db.prepare(`UPDATE tool_invocations SET host_pid=?, host_start_time='previous-start', host_id='reused-host',
    finished_at=NULL, state='running' WHERE invocation_id=?`).run(process.pid,activeAgent.invocationId);
  const reopened = new ToolInvocationLedger(f.source);
  assert.equal(reopened.get(activeAgent.invocationId).state,'unknown');
  assert.equal(reopened.get(first).state, 'unknown');
  assert.equal(reopened.get(next).state, 'succeeded');
  const restored = reopened.ownerJobReports(nextRow.jobId)[0];
  assert('report' in restored && restored.report && 'output' in restored.report);
  assert.equal(restored.report.path, nextRow.report.path);
  assert.equal((restored.report.output as Record<string, unknown>).count, 2);
  assert.throws(() => reopened.ownerResult(next), /RESULT_UNAVAILABLE/);
  console.log('Owner direct and Agent tool ledger, scoped output, targeted child cancellation: PASS');
}
