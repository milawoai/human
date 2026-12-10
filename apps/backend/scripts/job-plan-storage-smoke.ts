import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Sqlite from 'better-sqlite3';
import { fingerprintPlanRequest, parsePlanRequest, type PlanStep } from '../src/motor/jobs/plan/plan-contract';
import { PlanStore } from '../src/motor/jobs/plan/plan-store';
import { durableSchema, initializeJobSchema } from '../src/motor/jobs/persistence/job-schema';

const step: PlanStep = { id: 'first', toolId: 'compare', version: '1', inputs: { question: { literal: 'a and b' } } };
const next: PlanStep = { id: 'second', toolId: 'speech', version: '1',
  inputs: { text: { template: ['结果：', { stepId: 'first', key: 'conclusion' }] } } };
const hash = (value: unknown) => fingerprintPlanRequest(parsePlanRequest(value)).hash;
const request = { schemaVersion: 1, idempotencyKey: 'one', steps: [step, next] };
assert.throws(() => hash({ ...request, steps: [next, step] }), { code: 'JOB_INVALID_INPUT' });
assert.throws(() => hash({ ...request, steps: [step, step] }), { code: 'JOB_INVALID_INPUT' });
assert.equal(hash(request), hash({ steps: [{ ...step, inputs: { question: { literal: 'a and b' } } }, next],
  idempotencyKey: 'other', schemaVersion: 1 }));
assert.notEqual(hash(request), hash({ ...request, steps: [{ ...step, inputs: { ...step.inputs, optional: { literal: null } } }, next] }));
const template = { schemaVersion: 1, idempotencyKey: 'template', templateRef: { id: 'compare-and-speak', inputs: { a: '甲' } } };
assert.notEqual(hash(template), hash({ ...template, templateRef: { ...template.templateRef, version: '1' } }));

const dir = mkdtempSync(join(tmpdir(), 'human-job-plan-'));
const file = join(dir, 'motor.db');
let db: ReturnType<typeof Sqlite> | undefined;
try {
  db = new Sqlite(file);
  db.pragma('journal_mode = WAL');
  for (const sql of Object.values(durableSchema)) db.exec(sql);
  db.exec(`INSERT INTO motor_job_schema VALUES (1,5);
    CREATE TABLE motor_job_runtime (singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  instance_id TEXT NOT NULL, deployment_id TEXT NOT NULL, pid INTEGER NOT NULL,
  started_at TEXT NOT NULL, active INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    INSERT INTO motor_jobs (job_id,scope_key,idempotency_key,spec_hash,spec_json,kind,state,seq,owner_instance_id,created_at,durable_budget_ms)
    VALUES ('old','fixture','legacy','hash','{}','pi-workspace-durable','interrupted',3,'old-host',1,120000);`);
  initializeJobSchema(db);
  assert.equal(db.prepare('SELECT version FROM motor_job_schema').pluck().get(), 6);
  const backup = new Sqlite(file + '.pre-job-schema-6', { readonly: true });
  try {
    assert.equal(backup.prepare('SELECT version FROM motor_job_schema').pluck().get(), 5);
    assert.equal(backup.prepare('SELECT durable_budget_ms FROM motor_jobs').pluck().get(), 120000);
  } finally { backup.close(); }
  assert.equal(db.prepare("SELECT durable_budget_ms FROM motor_jobs WHERE job_id='old'").pluck().get(), 120000);
  initializeJobSchema(db);
  const store = new PlanStore(db, 'fixture-owner');
  const source = { kind: 'conversation', conversationId: 'conv', triggerId: 'tool-call' } as const;
  const created = store.admit('fixture', source, template, () =>
    [{ ...step, recovery: 'reconcile' }, { ...next, recovery: 'replay' }], 10);
  assert.equal(created.reused, false);
  assert.deepEqual(store.admit('fixture', source, template, () => assert.fail('must reuse before resolving template'), 11),
    { jobId: created.jobId, reused: true });
  assert.throws(() => store.admit('fixture', source, { ...template, templateRef: { ...template.templateRef, inputs: { a: '乙' } } },
    () => assert.fail('must identify conflict before resolving template'), 12), { code: 'JOB_IDEMPOTENCY_CONFLICT' });
  assert.deepEqual(db.prepare('SELECT step_id,position,state FROM motor_job_plan_steps WHERE job_id=? ORDER BY position').all(created.jobId),
    [{ step_id: 'first', position: 0, state: 'pending' }, { step_id: 'second', position: 1, state: 'pending' }]);
  const first = store.beginStep('fixture', created.jobId, 1, 15);
  assert.equal(first.stepId, 'first');
  assert.throws(() => store.beginStep('fixture', created.jobId, first.seq, 15), { code: 'JOB_INVALID_TRANSITION' });
  assert.throws(() => store.settleStep('other', created.jobId, first.seq, first.executionKey,
    { state: 'succeeded', outputs: {} }, 16), { code: 'JOB_NOT_FOUND' });
  const advanced = store.settleStep('fixture', created.jobId, first.seq, first.executionKey,
    { state: 'succeeded', outputs: { conclusion: 'first result' } }, 16);
  const second = store.beginStep('fixture', created.jobId, advanced.seq, 17);
  assert.equal(second.stepId, 'second');
  assert.deepEqual(store.settleStep('fixture', created.jobId, second.seq, second.executionKey,
    { state: 'succeeded', outputs: { output: 'x'.repeat(65 * 1024) } }, 18), { seq: 5, state: 'failed' });
  assert.equal(db.prepare("SELECT result_json FROM motor_job_plan_steps WHERE step_id='first'").pluck().get(),
    '{"conclusion":"first result"}');
  db.prepare("UPDATE motor_jobs SET state='needs_reconciliation',execution_fenced=1 WHERE job_id=?").run(created.jobId);
  assert.throws(() => store.admit('fixture', source, request, () => assert.fail('must enforce shared slot'), 13),
    { code: 'JOB_BUSY' });
  db.prepare('UPDATE motor_jobs SET execution_fenced=0 WHERE job_id=?').run(created.jobId);
  assert.throws(() => store.admit('fixture', source, request, () => { throw Error('preflight failure'); }, 14), /preflight failure/);
  assert.equal(db.prepare('SELECT count(*) FROM motor_job_plans').pluck().get(), 1);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
  console.log('PASS: plan bindings, v1 fingerprint, v5 WAL backup, frozen plan, step commits, partial result, dedupe and execution fence');
} finally {
  db?.close();
  rmSync(dir, { recursive: true, force: true });
}
