import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { writeFileSync, rmSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import Sqlite from 'better-sqlite3';
import { DataSource } from 'typeorm';
import { runtimeIdentity } from '../src/runtime/identity';
import { JobsHostService } from '../src/motor/jobs/core/jobs-host.service';
import { JobOwner } from '../src/motor/jobs/core/job-owner';
import type { JobEvents } from '../src/motor/jobs/neural/job-events';
import { jobDatabase } from '../src/motor/jobs/persistence/job-database';
import { JobQueueRepository } from '../src/motor/jobs/persistence/job-queue.repository';
import { JobRepository } from '../src/motor/jobs/persistence/job.repository';
import { planSchema, runtimeSql, initializeJobSchema } from '../src/motor/jobs/persistence/job-schema';
import { LocalPlanRunner } from '../src/motor/jobs/plan/local-plan-runner';
import { PlanStore } from '../src/motor/jobs/plan/plan-store';
import { MotorResourcePool } from '../src/motor/resources/resource-pool.service';

const request = {
  schemaVersion: 1, idempotencyKey: 'pair',
  steps: [
    { id: 'first', toolId: 'text.count', version: '1', inputs: { text: { literal: 'abcd' } } },
    { id: 'second', toolId: 'text.report', version: '1',
      inputs: { text: { template: ['n=', { stepId: 'first', key: 'count' }] } } },
  ],
};
function submit(store: PlanStore, scope: string, key = 'pair') {
  return store.admit(scope, { kind: 'test' }, { ...request, idempotencyKey: key }, parsed => {
    assert('steps' in parsed);
    return parsed.steps.map(step => ({ ...step, recovery: 'none' }));
  }, 10).jobId;
}

function migration(file: string) {
  const db = new Sqlite(file);
  try {
    db.pragma('journal_mode = WAL');
    for (const sql of Object.values(planSchema)) db.exec(sql);
    db.exec(runtimeSql);
    db.exec(`INSERT INTO motor_job_schema VALUES (1,6);
      INSERT INTO motor_jobs(job_id,scope_key,idempotency_key,spec_hash,spec_json,kind,state,seq,owner_instance_id,created_at)
        VALUES('p','s','k','h','{}','execution-plan','running',3,'old',42);
      INSERT INTO motor_job_plans VALUES('p',1,'{}','{}',NULL,100,90);
      INSERT INTO motor_job_plan_steps(job_id,step_id,position,state,result_json) VALUES
        ('p','a',0,'succeeded','{"count":4}'), ('p','b',1,'pending',NULL);
      INSERT INTO motor_job_approvals VALUES ('a','p',1,'read','/a','/','test','approved',1,2,2,NULL);
      INSERT INTO motor_job_results VALUES('r','p','report','[]',2);`);
    const path = file + '.pre-job-schema-7';
    writeFileSync(path, 'bad');
    assert.throws(() => initializeJobSchema(db));
    rmSync(path);
    // Force failure after the tables have been rebuilt, then verify rollback.
    db.exec("CREATE TRIGGER stop_upgrade BEFORE UPDATE ON motor_job_schema BEGIN SELECT RAISE(ABORT,'fixture'); END");
    assert.throws(() => initializeJobSchema(db), /fixture/);
    assert.equal(db.prepare('SELECT version FROM motor_job_schema').pluck().get(), 6);
    assert.equal(db.prepare('SELECT count(*) FROM motor_job_plan_steps').pluck().get(), 2);
    db.exec('DROP TRIGGER stop_upgrade');
    initializeJobSchema(db);
    initializeJobSchema(db);
    const backup = new Sqlite(path, { readonly: true, fileMustExist: true });
    try {
      assert.equal(backup.prepare('SELECT version FROM motor_job_schema').pluck().get(), 6);
      assert.equal(backup.prepare('SELECT count(*) FROM motor_job_plan_steps').pluck().get(), 2);
      for (const name of ['motor_job_plans','motor_job_plan_steps','motor_job_approvals','motor_job_results']) {
        assert.deepEqual(db.prepare('SELECT * FROM ' + name).all(), backup.prepare('SELECT * FROM ' + name).all());
      }
    } finally { backup.close(); }
    assert.equal(db.prepare('SELECT enqueued_at FROM motor_jobs').pluck().get(), 42);
    assert.deepEqual(db.pragma('foreign_key_check'), []);
    assert(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='motor_jobs_active_slot'").get());
  } finally { db.close(); }
}

// Kill a WAL writer after step 1 commits but before any intent for step 2.
async function crashWriter(database: string, scope: string) {
  const source = new DataSource({ type: 'better-sqlite3', database });
  await source.initialize();
  const db = jobDatabase(source);
  db.pragma('journal_mode = WAL');
  initializeJobSchema(db);
  new JobOwner(source, runtimeIdentity).acquire();
  const store = new PlanStore(db, runtimeIdentity.instanceId);
  const id = submit(store, scope);
  const first = store.beginStep(scope, id, 1, 11);
  store.settleStep(scope, id, first.seq, first.executionKey, { state: 'succeeded', outputs: { count: 77 } }, 12);
  setInterval(() => {}, 1000);
  process.send!(id);
}
if (require.main === module && process.send) {
  crashWriter(process.argv[2], process.argv[3]).catch(error => { console.error(error); process.exit(1); });
}

async function crashBetweenSteps(directory: string, scope: string) {
  const database = join(directory, 'crash-between.db');
  const child = fork(__filename, [database, scope], {
    execArgv: ['-r', require.resolve('ts-node/register'), '-r', require.resolve('tsconfig-paths/register')],
  });
  const exit = once(child, 'exit');
  let jobId: string;
  try {
    jobId = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Missing step commit')), 15000);
      child.once('message', id => { clearTimeout(timer); resolve(String(id)); });
      child.once('exit', () => { clearTimeout(timer); reject(new Error('Writer exited early')); });
    });
  } finally {
    child.kill('SIGKILL');
    await exit;
  }
  const source = new DataSource({ type: 'better-sqlite3', database });
  await source.initialize();
  const host = new JobsHostService(source, { changed() {} } as unknown as JobEvents);
  try {
    host.onModuleInit();
    await host.onApplicationBootstrap();
    for (let i = 0; i < 20 && host.planStatus(jobId).state !== 'succeeded'; i++) await setImmediate();
    assert.equal(host.planResult(jobId).steps[1].outputs?.report, 'n=77');
    assert.deepEqual(jobDatabase(source).prepare('SELECT attempt FROM motor_job_plan_steps ORDER BY position').pluck().all(), [1,1]);
    console.log('PASS: SIGKILL after step 1, WAL restart executes only pending step 2');
  } finally {
    await host.beforeApplicationShutdown();
    await source.destroy();
  }
}

export async function queueCases(directory: string) {
  migration(join(directory, 'v6.db'));
  const prior = process.env.HUMAN_ENABLE_PLAN_JOBS;
  process.env.HUMAN_ENABLE_PLAN_JOBS = '1';
  const scope = createHash('sha256').update(JSON.stringify([
    process.getuid?.() ?? 'local', runtimeIdentity.deploymentId,
  ])).digest('hex');
  try {
    await crashBetweenSteps(directory, scope);
    for (const scenario of ['first', 'inflight', 'unavailable', 'capacity', 'legacy', 'continued', 'external']) {
      const source = new DataSource({ type: 'better-sqlite3', database: join(directory, scenario + '.db') });
      await source.initialize();
      const db = jobDatabase(source);
      const pool = new MotorResourcePool();
      const host = new JobsHostService(source, { changed() {} } as unknown as JobEvents, undefined, pool);
      try {
        const old = new JobRepository(source, 'old', 5000, undefined, 2);
        old.initialize();
        const identity = { ...runtimeIdentity, instanceId: 'old', pid: 2147483647 };
        new JobOwner(source, identity).acquire();
        const store = new PlanStore(db, 'old', 5000, 2);
        const queue = new JobQueueRepository(db);
        if (scenario === 'external') {
          const { job } = old.submit(scope, { kind: 'agent-delegation', idempotencyKey: 'acp', spec: {
            agentId: 'claude-code', mode: 'read-only', workspaceId: 'test', cwd: '.', prompt: 'hello',
          } }, 10);
          old.transition(scope, job.jobId, job.seq, { type: 'dispatch' }, 11);
          old.recordExternalProcess(scope, job.jobId, 43210, true);
          assert.equal(queue.listFencedResources().length, 0);
          host.onModuleInit();
          await host.onApplicationBootstrap();
          assert.equal(host.get(job.jobId).state, 'unknown');
          assert(pool.inspect('agent:claude-code').fenced);
          const identity = queue.listFencedResources()[0].executionIdentity as { processGroupId: number };
          assert.equal(identity.processGroupId, 43210);
          continue;
        }
        if (scenario === 'continued') {
          const { job } = old.submit(scope, { kind: 'pi-workspace-durable', idempotencyKey: 'resume', spec: {
            workspaceId: 'test', cwd: '.', prompt: 'hello',
          } }, 10);
          old.transition(scope, job.jobId, 1, { type: 'dispatch' }, 11);
          old.transition(scope, job.jobId, 2, { type: 'interrupt', reason: 'pause' }, 12);
          old.transition(scope, job.jobId, 3, { type: 'continue' }, 13);
          assert(queue.isDispatchable(job.jobId));
          assert(!queue.canRecoverPending(job.jobId));
          const [recovered] = new JobOwner(source, runtimeIdentity, () => 'dead').acquire();
          assert.equal(recovered.state, 'interrupted');
          assert.deepEqual(queue.listDispatchableCandidates(), []);
          continue;
        }
        if (scenario === 'legacy') {
          const { job } = old.submit(scope, { kind: 'pi-workspace', idempotencyKey: 'old', spec: {
            workspaceId: 'test', cwd: '.', prompt: 'hello',
          } }, 10);
          let calls = 0;
          host.registerExecutor({ async execute() { calls++; return { outcome: 'succeeded', report: 'ok' }; } }, () => 'test');
          host.onModuleInit();
          await host.onApplicationBootstrap();
          for (let n = 0; n < 20 && host.get(job.jobId).state !== 'succeeded'; n++) await setImmediate();
          assert.equal(host.get(job.jobId).state, 'succeeded');
          assert.equal(calls, 1);
          continue;
        }
        const id = submit(store, scope);
        if (scenario === 'capacity') {
          const input = { kind: 'pi-workspace', idempotencyKey: 'legacy', spec: {
            workspaceId: 'test', cwd: '.', prompt: 'hello',
          } };
          const legacy = old.submit('different', input, 9);
          const [entry] = queue.listByScope(scope);
          assert.equal(entry.waiting, undefined);
          assert.equal(entry.capabilities, undefined);
          assert.equal(submit(store, scope), id);
          assert(old.submit('different', input, 11).reused);
          assert.throws(() => submit(store, scope, 'third'), { code: 'JOB_QUEUE_FULL' });
          assert.throws(() => old.submit(scope, input, 12), { code: 'JOB_QUEUE_FULL' });
          assert.deepEqual(queue.listDispatchableCandidates().map(c => c.jobId), [legacy.job.jobId, id]);
          assert.deepEqual(queue.listByScope(scope).map(c => c.jobId), [id]);
          continue;
        }
        if (scenario === 'inflight') {
          store.beginStep(scope, id, 1, 11, { resourceKeys: ['X','Y'] });
          assert.equal(queue.listDispatchableCandidates().length, 0);
          const runner = new LocalPlanRunner(store, () => assert.fail());
          for (const state of ['cancelling', 'awaiting_approval', 'timing_out']) {
            db.prepare('UPDATE motor_jobs SET state=?').run(state);
            assert.throws(() => runner.result(scope, id), { code: 'JOB_RESULT_NOT_READY' });
          }
          db.exec("UPDATE motor_jobs SET state='timing_out'; UPDATE motor_job_plan_steps SET state='timing_out' WHERE position=0");
        }
        if (scenario === 'unavailable') db.exec("UPDATE motor_job_plans SET plan_json=replace(plan_json,'text.count','missing')");
        host.onModuleInit();
        await host.onApplicationBootstrap();
        assert.throws(() => store.beginStep(scope, id, 1, 13), { code: 'JOB_OWNER_MISMATCH' });
        if (scenario === 'inflight') {
          const result = host.planResult(id);
          assert.equal(result.state, 'unknown');
          assert.deepEqual(result.steps.map(s => s.state), ['needs_reconciliation','skipped']);
          assert(pool.inspect('X').fenced && pool.inspect('Y').fenced);
          const [fence] = queue.listFencedResources();
          assert(!queue.clearFence(runtimeIdentity.instanceId, id, 'stale'));
          assert(queue.clearFence(runtimeIdentity.instanceId, id, fence.fenceId));
          assert.equal(queue.listFencedResources().length, 0);
        } else if (scenario === 'unavailable') {
          assert.equal(host.planResult(id).state, 'failed');
        } else {
          for (let i = 0; i < 20 && host.planStatus(id).state !== 'succeeded'; i++) await setImmediate();
          assert.equal(host.planResult(id).steps[1].outputs?.report, 'n=4');
          assert.deepEqual(db.prepare('SELECT attempt FROM motor_job_plan_steps ORDER BY position').pluck().all(), [1,1]);
        }
      } finally {
        await host.beforeApplicationShutdown();
        await source.destroy();
      }
    }
  } finally {
    if (prior === undefined) delete process.env.HUMAN_ENABLE_PLAN_JOBS;
    else process.env.HUMAN_ENABLE_PLAN_JOBS = prior;
  }
  console.log('PASS: v6 backup/rollback, v7 queue capacity, restart at pending step, no replay, fence recovery');
}
