import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DataSource } from 'typeorm';
import { JobsHostService } from '../src/motor/jobs/core/jobs-host.service';
import type { JobEvents } from '../src/motor/jobs/neural/job-events';
import { runtimeIdentity } from '../src/runtime/identity';
import { JobOwner } from '../src/motor/jobs/core/job-owner';
import { JobRepository } from '../src/motor/jobs/persistence/job.repository';
import { JobDispatcher } from '../src/motor/jobs/core/job-dispatcher';
import { JobExecutorRegistry } from '../src/motor/jobs/core/executor-registry';
import { JobWorkspaceGrants } from '../src/motor/jobs/core/workspace-grants';
import { DURABLE_JOB_KIND } from '../src/motor/jobs/jobs.types';
import { DurableWorkspaceExecutor } from '../src/brain/agent/worker/durable-workspace-executor';
import type { LlmService } from '../src/brain/language-center/llm.service';
import type { ProviderAuthService } from '../src/brain/language-center/provider-auth.service';

async function main() {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'human-durable-job-')));
  const source = new DataSource({ type: 'better-sqlite3', database: join(directory, 'motor.db') });
  const scope = createHash('sha256').update(JSON.stringify([
    process.getuid?.() ?? 'local', runtimeIdentity.deploymentId,
  ])).digest('hex');
  const oldSwitch = process.env.HUMAN_ENABLE_DURABLE_JOBS;
  let dispatcher: JobDispatcher | undefined;
  let host: JobsHostService | undefined;
  try {
    const [{ createModels }, { fauxProvider, fauxAssistantMessage, fauxToolCall }] = await Promise.all([
      import('@earendil-works/pi-ai/models'), import('@earendil-works/pi-ai/providers/faux'),
    ]);
    const models = createModels();
    const faux = fauxProvider();
    models.setProvider(faux.provider);
    const model = faux.getModel();
    const fixture = join(directory, 'fixture.txt');
    writeFileSync(fixture, 'saved fixture');
    const config = join(directory, 'grants.json');
    writeFileSync(config, JSON.stringify({ version: 1, defaultWorkspaceId: 'test',
      workspaces: [{ id: 'test', path: directory }] }));
    const llm = { resolveModel: async () => ({ model, profileName: 'fixture', profile: {} }),
      getModels: async () => models } as unknown as LlmService;
    const auth = { resolveApiKey: async () => undefined } as unknown as ProviderAuthService;
    const executor = new DurableWorkspaceExecutor(new JobWorkspaceGrants(config), llm, auth, join(directory, 'durable'));
    const registry = new JobExecutorRegistry();
    registry.register(DURABLE_JOB_KIND, executor);
    const identity = { instanceId: 'first', deploymentId: 'test', pid: 2147483647, startedAt: 'test' };
    await source.initialize();
    const repository = new JobRepository(source, identity.instanceId);
    repository.initialize();
    const first = new JobOwner(source, identity, () => 'dead');
    first.acquire();
    dispatcher = new JobDispatcher(repository, registry);
    let reached!: () => void;
    const checkpoint = new Promise<void>(resolve => { reached = resolve; });
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('read', { path: 'fixture.txt' }), { stopReason: 'toolUse' }),
      async (transcript, opts) => {
        assert.match(JSON.stringify(transcript.messages), /saved fixture/);
        reached();
        await delay(30_000, undefined, { signal: opts?.signal });
        throw new Error('fixture should be stopped');
      },
    ]);
    const input = { kind: DURABLE_JOB_KIND, idempotencyKey: 'first',
      spec: { prompt: 'Read fixture.txt', cwd: '.', workspaceId: 'test' } };
    const { job } = repository.submit(scope, input, Date.now());
    dispatcher.schedule(scope, job);
    const deadline = new AbortController();
    try {
      await Promise.race([checkpoint, delay(8000, undefined, { signal: deadline.signal }).then(() => {
        throw new Error(JSON.stringify(repository.get(scope, job.jobId)));
      })]);
    } finally { deadline.abort(); }
    assert.equal(await dispatcher.shutdown(), true);
    assert.equal(repository.get(scope, job.jobId).state, 'interrupted');
    assert.equal(repository.get(scope, job.jobId).cancelRequestedAt, undefined);
    first.release();

    const nextIdentity = { ...identity, instanceId: 'second' };
    const next = new JobOwner(source, nextIdentity, () => 'dead');
    next.acquire();
    const recovered = new JobRepository(source, nextIdentity.instanceId);
    recovered.initialize();
    const pending = recovered.get(scope, job.jobId);
    const prior = faux.state.callCount;
    assert.equal(await executor.reconcile(job.jobId, false), undefined);
    assert.equal(faux.state.callCount, prior);
    const competing = recovered.submit(scope, { ...input, idempotencyKey: 'competing' }, Date.now()).job;
    assert.throws(() => recovered.transition(scope, job.jobId, pending.seq, { type: 'continue' }, Date.now()),
      { code: 'JOB_BUSY' });
    recovered.transition(scope, competing.jobId, competing.seq, { type: 'cancel' }, Date.now());
    await executor.validateResume(input.spec, job.jobId);
    const accepted = recovered.transition(scope, job.jobId, pending.seq, { type: 'continue' }, Date.now());
    assert.throws(() => recovered.transition(scope, job.jobId, pending.seq, { type: 'continue' }, Date.now()),
      { code: 'JOB_STALE_VERSION' });
    faux.setResponses([async transcript => {
      assert.match(JSON.stringify(transcript.messages), /saved fixture/);
      return fauxAssistantMessage('resumed with saved tool result');
    }]);
    dispatcher = new JobDispatcher(recovered, registry);
    dispatcher.schedule(scope, accepted);
    await dispatcher.waitForIdle();
    assert.equal(recovered.get(scope, job.jobId).state, 'succeeded');
    assert.equal(recovered.result(scope, job.jobId).report, 'resumed with saved tool result');
    assert.equal(recovered.result(scope, job.jobId).evidence.length, 1);
    assert.equal(faux.state.callCount, prior + 1);
    assert.equal((await executor.reconcile(job.jobId, false))?.outcome, 'succeeded');
    // Run the executor through the exact window before the dispatcher commits its outcome.
    const window = recovered.submit(scope, { ...input, idempotencyKey: 'completed-before-settle' }, Date.now()).job;
    const windowRunning = recovered.transition(scope, window.jobId, window.seq, { type: 'dispatch' }, Date.now());
    faux.setResponses([fauxAssistantMessage('submitted result awaiting reconciliation')]);
    assert.equal((await executor.execute(input.spec, { jobId: window.jobId, signal: new AbortController().signal,
      progress: async () => {} })).outcome, 'succeeded');
    recovered.transition(scope, window.jobId, windowRunning.seq, { type: 'interrupt', reason: 'fixture' }, Date.now());
    const missing = recovered.submit(scope, { ...input, idempotencyKey: 'missing' }, Date.now()).job;
    recovered.transition(scope, missing.jobId, missing.seq, { type: 'dispatch' }, Date.now());
    const callsBeforeTakeover = faux.state.callCount;
    next.release();

    host = new JobsHostService(source, { changed() {} } as unknown as JobEvents);
    host.registerExecutor({ async execute() { return { outcome: 'failed' }; } }, () => 'test');
    host.registerDurableExecutor(() => executor);
    host.onModuleInit();
    await host.onApplicationBootstrap();
    assert.equal(host.get(window.jobId).state, 'succeeded');
    assert.equal(host.result(window.jobId).report, 'submitted result awaiting reconciliation');
    assert.equal(host.get(missing.jobId).state, 'unknown');
    assert.equal(faux.state.callCount, callsBeforeTakeover);
    delete process.env.HUMAN_ENABLE_DURABLE_JOBS;
    assert.throws(() => host!.submit(input), { code: 'JOB_EXECUTOR_UNAVAILABLE' });
    process.env.HUMAN_ENABLE_DURABLE_JOBS = '1';
    assert.equal(host.submit(input).reused, true);
    console.log('PASS: host startup reconciles a committed result, exposes missing storage and honors the trial switch');
    console.log('PASS: Durable Job shutdown, takeover, slot release, scoped continuation and saved tool result');
  } finally {
    if (oldSwitch === undefined) delete process.env.HUMAN_ENABLE_DURABLE_JOBS;
    else process.env.HUMAN_ENABLE_DURABLE_JOBS = oldSwitch;
    await host?.beforeApplicationShutdown();
    await dispatcher?.shutdown();
    if (source.isInitialized) await source.destroy();
    rmSync(directory, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
