import Sqlite from 'better-sqlite3';
import { chmodSync, existsSync, linkSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { JobError } from '../jobs.errors';
import { jobTransaction } from './job-database';

// Deliberately unmanaged by TypeORM synchronize. Versioned, additive DDL on the shared DataSource.
export const legacyJobSchema = {
  motor_job_schema: `CREATE TABLE motor_job_schema (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), version INTEGER NOT NULL)`,
  motor_jobs: `CREATE TABLE motor_jobs (
    job_id TEXT PRIMARY KEY NOT NULL, scope_key TEXT NOT NULL, idempotency_key TEXT NOT NULL,
    spec_hash TEXT NOT NULL, spec_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('accepted','running','cancelling','succeeded','failed','cancelled','unknown')),
    seq INTEGER NOT NULL CHECK(seq >= 1), owner_instance_id TEXT NOT NULL,
    created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER, cancel_requested_at INTEGER,
    progress_json TEXT, result_ref TEXT, error_json TEXT, reason TEXT,
    UNIQUE(scope_key, idempotency_key))`,
  motor_job_results: `CREATE TABLE motor_job_results (
    result_ref TEXT PRIMARY KEY NOT NULL, job_id TEXT NOT NULL UNIQUE REFERENCES motor_jobs(job_id),
    report TEXT NOT NULL, evidence_json TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  motor_jobs_dispatch: 'CREATE INDEX motor_jobs_dispatch ON motor_jobs(state, created_at)',
  motor_jobs_active_slot: `CREATE UNIQUE INDEX motor_jobs_active_slot ON motor_jobs((1))
    WHERE state IN ('accepted','running','cancelling')`,
};
const approvalSchema = {
  ...legacyJobSchema,
  motor_jobs: legacyJobSchema.motor_jobs.replace("'running','cancelling'", "'running','awaiting_approval','cancelling'"),
  motor_jobs_active_slot: legacyJobSchema.motor_jobs_active_slot.replace("'running','cancelling'", "'running','awaiting_approval','cancelling'"),
  motor_job_approvals: `CREATE TABLE motor_job_approvals (
    approval_id TEXT PRIMARY KEY NOT NULL, job_id TEXT NOT NULL REFERENCES motor_jobs(job_id),
    job_seq INTEGER NOT NULL, operation TEXT NOT NULL CHECK(operation IN ('read','write','ls')),
    canonical_path TEXT NOT NULL, workspace_root TEXT NOT NULL, reason TEXT,
    status TEXT NOT NULL CHECK(status IN ('pending','approved','denied','expired','invalidated')),
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, decided_at INTEGER, decision_source TEXT,
    UNIQUE(job_id, job_seq))`,
};
const definitions = {
  ...approvalSchema,
  motor_jobs: approvalSchema.motor_jobs.replace('spec_json TEXT NOT NULL,',
    "spec_json TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('pi-workspace','agent-delegation')),"),
};
export const durableSchema = {
  ...definitions,
  motor_jobs: definitions.motor_jobs
    .replace("'pi-workspace','agent-delegation'", "'pi-workspace','agent-delegation','pi-workspace-durable'")
    .replace("'cancelled','unknown'", "'cancelled','unknown','interrupted'")
    .replace('reason TEXT,', 'reason TEXT, durable_budget_ms INTEGER,'),
};
export const planSchema = {
  ...durableSchema,
  motor_jobs: durableSchema.motor_jobs
    .replace("'pi-workspace-durable'", "'pi-workspace-durable','execution-plan'")
    .replace("'unknown','interrupted'", "'unknown','interrupted','needs_reconciliation'")
    .replace('durable_budget_ms INTEGER,', 'durable_budget_ms INTEGER, execution_fenced INTEGER NOT NULL DEFAULT 0 CHECK(execution_fenced IN (0,1)),'),
  motor_jobs_active_slot: durableSchema.motor_jobs_active_slot + ' OR execution_fenced = 1',
  motor_job_plans: `CREATE TABLE motor_job_plans (
    job_id TEXT PRIMARY KEY NOT NULL REFERENCES motor_jobs(job_id) ON DELETE CASCADE,
    hash_version INTEGER NOT NULL CHECK(hash_version >= 1), plan_json TEXT NOT NULL,
    source_json TEXT NOT NULL, conversation_id TEXT,
    budget_initial_ms INTEGER NOT NULL CHECK(budget_initial_ms > 0),
    budget_remaining_ms INTEGER NOT NULL CHECK(budget_remaining_ms BETWEEN 0 AND budget_initial_ms))`,
  motor_job_plan_steps: `CREATE TABLE motor_job_plan_steps (
    job_id TEXT NOT NULL REFERENCES motor_job_plans(job_id) ON DELETE CASCADE,
    step_id TEXT NOT NULL, position INTEGER NOT NULL CHECK(position >= 0),
    state TEXT NOT NULL CHECK(state IN ('pending','running','succeeded','failed','cancelled','interrupted','needs_reconciliation','skipped')),
    attempt INTEGER NOT NULL DEFAULT 0 CHECK(attempt >= 0), execution_key TEXT,
    result_json TEXT, error_json TEXT, execution_identity_json TEXT,
    PRIMARY KEY(job_id, step_id), UNIQUE(job_id, position), UNIQUE(execution_key))`,
  motor_job_plans_conversation: 'CREATE INDEX motor_job_plans_conversation ON motor_job_plans(conversation_id, job_id)',
};

const { motor_jobs_active_slot: _oldSlot, ...withoutSlot } = planSchema;
const queueSchema = {
  ...withoutSlot,
  motor_jobs: planSchema.motor_jobs
    .replace("'cancelling'", "'cancelling','timing_out'")
    .replace('UNIQUE(scope_key', `enqueued_at INTEGER, timeout_requested_at INTEGER, waiting_json TEXT,
    capabilities_json TEXT, fence_json TEXT, UNIQUE(scope_key`),
  motor_job_plan_steps: planSchema.motor_job_plan_steps.replace("'running'", "'running','timing_out'"),
  motor_jobs_queue: 'CREATE INDEX motor_jobs_queue ON motor_jobs(state, enqueued_at, created_at)',
};

const normalized = (sql: string) => sql.replace(/\s+/g, ' ').trim().toLowerCase();
export const runtimeSql = `CREATE TABLE motor_job_runtime (singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  instance_id TEXT NOT NULL, deployment_id TEXT NOT NULL, pid INTEGER NOT NULL,
  started_at TEXT NOT NULL, active INTEGER NOT NULL, updated_at INTEGER NOT NULL)`;
const incompatible = (): never => { throw new JobError('JOB_SCHEMA_INCOMPATIBLE', 'Unsupported Job schema; migration is required'); };

export function initializeJobSchema(db: Database): void {
  backupBeforeJobMigration(db);
  jobTransaction(db, () => {
    const names = [...Object.keys(queueSchema), 'motor_jobs_active_slot'];
    const present = db.prepare(`SELECT name, sql FROM sqlite_master WHERE name IN (${names.map(() => '?').join(',')})`)
      .all(...names) as Array<{ name: string; sql: string }>;
    if (present.length === 0) {
      for (const sql of Object.values(queueSchema)) db.exec(sql);
      db.exec(runtimeSql);
      db.prepare('INSERT INTO motor_job_schema (singleton, version) VALUES (1, 7)').run();
    } else {
      if (!present.some(row => row.name === 'motor_job_schema'
        && normalized(row.sql) === normalized(definitions.motor_job_schema))) incompatible();
      const versions = db.prepare('SELECT version FROM motor_job_schema').all() as Array<{ version: number }>;
      if (versions.length !== 1 || ![1, 2, 3, 4, 5, 6, 7].includes(versions[0].version)) incompatible();
      const expected: Record<string, string> = versions[0].version === 7 ? queueSchema : versions[0].version === 6 ? planSchema
        : versions[0].version === 5 ? durableSchema : versions[0].version === 4 ? definitions
        : versions[0].version === 3 ? approvalSchema : legacyJobSchema;
      if (present.length !== Object.keys(expected).length) incompatible();
      for (const row of present) {
        if (!expected[row.name] || normalized(row.sql) !== normalized(expected[row.name])) incompatible();
      }
      const runtime = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'motor_job_runtime'").get() as { sql: string } | undefined;
      if (versions[0].version === 1) {
        if (runtime) incompatible();
        db.exec(runtimeSql); // validated, additive v1 -> v2 migration; no Job rows rewritten
      } else if (!runtime || normalized(runtime.sql) !== normalized(runtimeSql)) incompatible();
      if (versions[0].version < 3) migrateApprovalSchema(db);
      if (versions[0].version < 4) migrateJobKindSchema(db, 4);
      if (versions[0].version < 5) migrateJobKindSchema(db, 5);
      if (versions[0].version < 6) migrateJobKindSchema(db, 6);
      if (versions[0].version < 7) migrateQueueSchema(db);
    }
    // Independent retention ledger. Never store prompt, report or plaintext request key.
    db.exec(`CREATE TABLE IF NOT EXISTS motor_job_deletions (
      job_id TEXT PRIMARY KEY NOT NULL, scope_key TEXT NOT NULL, key_hash TEXT NOT NULL,
      deleted_at INTEGER NOT NULL, pending INTEGER NOT NULL CHECK(pending IN (0,1)),
      UNIQUE(scope_key, key_hash))`);
    db.exec(`CREATE TABLE IF NOT EXISTS motor_job_retention (
      scope_key TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL, enabled INTEGER NOT NULL,
      days INTEGER NOT NULL, max_count INTEGER NOT NULL, keep_failures INTEGER NOT NULL,
      last_run INTEGER, last_deleted INTEGER NOT NULL DEFAULT 0)`);
    db.exec('CREATE INDEX IF NOT EXISTS motor_job_approval_history ON motor_job_approvals(job_id,status)');
  });
}

function migrateQueueSchema(db: Database): void {
  // Rebuild the full FK tree inside the same IMMEDIATE transaction, children dropped first.
  const tables = ['motor_jobs', 'motor_job_results', 'motor_job_approvals',
    'motor_job_plans', 'motor_job_plan_steps'] as const;
  db.exec('DROP INDEX motor_jobs_active_slot; DROP INDEX motor_jobs_dispatch; DROP INDEX motor_job_plans_conversation');
  for (const name of tables) db.exec(`ALTER TABLE ${name} RENAME TO ${name}_v6`);
  for (const name of tables) {
    db.exec(queueSchema[name]);
    const extra = name === 'motor_jobs' ? ',created_at,NULL,NULL,NULL,NULL' : '';
    db.exec(`INSERT INTO ${name} SELECT *${extra} FROM ${name}_v6`);
    if (db.prepare(`SELECT (SELECT COUNT(*) FROM ${name}) <> (SELECT COUNT(*) FROM ${name}_v6)`).pluck().get()) incompatible();
  }
  for (const name of [...tables].reverse()) db.exec(`DROP TABLE ${name}_v6`);
  db.exec(queueSchema.motor_jobs_dispatch);
  db.exec(queueSchema.motor_jobs_queue);
  db.exec(queueSchema.motor_job_plans_conversation);
  if (db.prepare('PRAGMA foreign_key_check').all().length) incompatible();
  db.prepare('UPDATE motor_job_schema SET version = 7 WHERE singleton = 1').run();
}

function migrateApprovalSchema(db: Database): void {
  // Rebuild both tables because SQLite cannot alter the state CHECK in place.
  db.exec(`ALTER TABLE motor_job_results RENAME TO motor_job_results_legacy;
    ALTER TABLE motor_jobs RENAME TO motor_jobs_legacy;`);
  db.exec(approvalSchema.motor_jobs);
  db.exec(approvalSchema.motor_job_results);
  db.exec(`INSERT INTO motor_jobs SELECT * FROM motor_jobs_legacy;
    INSERT INTO motor_job_results SELECT * FROM motor_job_results_legacy;
    DROP TABLE motor_job_results_legacy;
    DROP TABLE motor_jobs_legacy;`);
  db.exec(approvalSchema.motor_jobs_dispatch);
  db.exec(approvalSchema.motor_jobs_active_slot);
  db.exec(approvalSchema.motor_job_approvals);
  if (db.prepare('PRAGMA foreign_key_check(motor_job_results)').all().length > 0) incompatible();
  db.prepare('UPDATE motor_job_schema SET version = 3 WHERE singleton = 1').run();
}

function migrateJobKindSchema(db: Database, version: 4 | 5 | 6): void {
  const schema = version === 6 ? planSchema : version === 5 ? durableSchema : definitions;
  const budgetColumn = version === 6 ? ",durable_budget_ms" : "";
  // Rebuild parent and children so strict DDL and FK targets match v4 exactly.
  db.exec(`DROP INDEX motor_jobs_dispatch;
    DROP INDEX motor_jobs_active_slot;
    ALTER TABLE motor_job_approvals RENAME TO motor_job_approvals_legacy;
    ALTER TABLE motor_job_results RENAME TO motor_job_results_legacy;
    ALTER TABLE motor_jobs RENAME TO motor_jobs_legacy;`);
  db.exec(schema.motor_jobs);
  db.exec(schema.motor_job_results);
  db.exec(schema.motor_job_approvals);
  db.exec(`INSERT INTO motor_jobs (job_id,scope_key,idempotency_key,spec_hash,spec_json,kind,state,seq,owner_instance_id,
      created_at,started_at,finished_at,cancel_requested_at,progress_json,result_ref,error_json,reason${budgetColumn})
    SELECT job_id,scope_key,idempotency_key,spec_hash,spec_json,${version > 4 ? 'kind' : "'pi-workspace'"},state,seq,owner_instance_id,
      created_at,started_at,finished_at,cancel_requested_at,progress_json,result_ref,error_json,reason${budgetColumn} FROM motor_jobs_legacy;
    INSERT INTO motor_job_results SELECT * FROM motor_job_results_legacy;
    INSERT INTO motor_job_approvals SELECT * FROM motor_job_approvals_legacy;
    DROP TABLE motor_job_approvals_legacy;
    DROP TABLE motor_job_results_legacy;
    DROP TABLE motor_jobs_legacy;`);
  db.exec(schema.motor_jobs_dispatch);
  db.exec(schema.motor_jobs_active_slot);
  if (db.prepare('PRAGMA foreign_key_check').all().length > 0) incompatible();
  if (version === 6) {
    db.exec(planSchema.motor_job_plans);
    db.exec(planSchema.motor_job_plan_steps);
    db.exec(planSchema.motor_job_plans_conversation);
  }
  db.prepare('UPDATE motor_job_schema SET version = ? WHERE singleton = 1').run(version);
}

function backupBeforeJobMigration(db: Database): void {
  if (db.memory || !db.prepare("SELECT 1 FROM sqlite_master WHERE name='motor_job_schema'").get()) return;
  const row = db.prepare('SELECT version FROM motor_job_schema WHERE singleton=1').get() as { version: number } | undefined;
  if (!row || ![1, 2, 3, 4, 5, 6].includes(row.version)) return;
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='motor_job_runtime'").get()) {
    const pid = db.prepare('SELECT pid FROM motor_job_runtime WHERE active=1').pluck().get() as number | undefined;
    if (pid !== undefined) {
      try {
        process.kill(pid, 0);
        throw new JobError('JOB_HOST_BUSY', 'Stop the existing Job host before schema migration');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
  }
  let backup = `${db.name}.pre-job-schema-${row.version === 6 ? 7 : row.version === 5 ? 6 : 5}`;
  const temporary = `${backup}.${randomUUID()}.tmp`;
  const verify = (file: string) => {
    const source = new Sqlite(file, { readonly: true, fileMustExist: true });
    try {
      const version = source.prepare('SELECT version FROM motor_job_schema WHERE singleton=1').pluck().get();
      if (version !== row.version || source.pragma('quick_check', { simple: true }) !== 'ok') incompatible();
    } finally { source.close(); }
  };
  if (existsSync(backup)) {
    verify(backup);
    // A failed or rolled-back migration may have left an older snapshot.
    backup += '.' + randomUUID();
  }
  try {
    db.prepare('VACUUM INTO ?').run(temporary);
    chmodSync(temporary, 0o600);
    verify(temporary);
    linkSync(temporary, backup);
  } finally { rmSync(temporary, { force: true }); }
}
