import { createHash, randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { DURABLE_JOB_KIND } from '../jobs.types';
import { JobError } from '../jobs.errors';
import { assertJobOwner } from './job-owner-row';
import { jobTransaction } from './job-database';

type Filter = { ids?: string[]; query?: string; jobId?: string; state?: string; from?: number; before?: number };
type Candidate = { id: string; key: string; kind: string; seq: number; state: string; finished: number; safe: number; agent: string | null; tools: string | null };
type DurableCleanup = { isOpen(id: string): boolean; remove(id: string): void };
const terminal = ['succeeded', 'failed', 'cancelled'];
const digest = (key: string) => createHash('sha256').update(key).digest('hex');
const invalid = (): never => { throw new JobError('JOB_INVALID_INPUT', '清理范围无效'); };
function parseFilter(input: unknown): Filter {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid();
  const f = input as Filter;
  if ('ids' in f) {
    if (Object.keys(f).length !== 1 || !Array.isArray(f.ids) || !f.ids.length || f.ids.length > 10000
      || f.ids.some(id => typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id))) return invalid();
    return { ids: [...new Set(f.ids)] };
  }
  if ('jobId' in f) {
    if (Object.keys(f).length !== 1 || typeof f.jobId !== 'string' || !/^[\w-]{1,128}$/.test(f.jobId)) return invalid();
    return { jobId: f.jobId };
  }
  if (Object.keys(f).some(k => !['state','from','before','query'].includes(k))
    || !['all', ...terminal].includes(f.state ?? '')) return invalid();
  for (const time of [f.from, f.before]) {
    if (time !== undefined && (!Number.isSafeInteger(time) || time < 0 || time > 8640000000000000)) return invalid();
  }
  if (f.from !== undefined && f.before !== undefined && f.from >= f.before) return invalid();
  if (f.query !== undefined && (typeof f.query !== 'string' || f.query.length > 128 || /[\x00-\x1f]/.test(f.query))) return invalid();
  return { query: f.query?.trim(), state: f.state, from: f.from, before: f.before };
}

export function rejectDeletedKey(db: Database, scope: string, key: string) {
  if (db.prepare('SELECT 1 FROM motor_job_deletions WHERE scope_key=? AND key_hash=?').get(scope, digest(key))) {
    throw new JobError('JOB_DELETED', '任务记录已删除，请使用新的请求编号');
  }
}

/** One host, one scope. Only the most recent preview can authorize a deletion. */
export class JobHistory {
  private previewed?: { token: string; filter: Filter; digest: string; expires: number };
  constructor(private db: Database, private owner: string, private scope: string,
    private durable?: DurableCleanup, private toolNames: () => Map<string,string> = () => new Map()) {}

  list(input: unknown) {
    assertJobOwner(this.db, this.owner);
    if (!input || typeof input !== 'object') return invalid();
    const { filter, offset = 0, version } = input as { filter: unknown; offset?: number; version?: string };
    if (!Number.isSafeInteger(offset) || offset < 0) return invalid();
    const f = parseFilter(filter);
    if (f.jobId || f.ids) return invalid();
    const { rows, candidates } = this.select(f);
    const allowed = new Set(candidates.map(row => row.id));
    const revision = digest(JSON.stringify(rows.map(r => [r.id,r.seq,allowed.has(r.id)])));
    const start = version === revision ? offset : 0;
    const page = rows.slice(start, start + 50);
    return { ids: page.map(r => r.id), deletable: page.filter(r => allowed.has(r.id)).map(r => r.id),
      total: rows.length, version: revision, offset: start };
  }

  private select(f: Filter) {
    let rows = this.db.prepare(`SELECT j.job_id id,j.idempotency_key key,j.kind,j.state,j.seq,j.finished_at finished,
      CASE WHEN @search AND j.kind='agent-delegation' THEN json_extract(j.spec_json,'$.agentId') END agent,
      CASE WHEN @search AND j.kind='execution-plan' THEN (
        SELECT json_group_array(json_array(json_extract(s.value,'$.toolId'), json_extract(s.value,'$.version')))
        FROM motor_job_plans p, json_each(p.plan_json,'$.steps') s WHERE p.job_id=j.job_id) END tools,
      (j.execution_fenced=0 AND j.fence_json IS NULL
       AND NOT EXISTS (SELECT 1 FROM motor_job_plan_steps s WHERE s.job_id=j.job_id
         AND s.state IN ('running','timing_out','needs_reconciliation','interrupted'))
       AND NOT EXISTS (SELECT 1 FROM motor_job_approvals a WHERE a.job_id=j.job_id AND a.status='pending')) safe
      FROM motor_jobs j WHERE j.scope_key=@scope AND (@id IS NULL OR j.job_id=@id)
        AND (@ids IS NULL OR j.job_id IN (SELECT value FROM json_each(@ids)))
        AND (@id IS NOT NULL OR @ids IS NOT NULL OR j.state IN ('succeeded','failed','cancelled'))
        AND (@state IS NULL OR j.state=@state)
        AND (@from IS NULL OR j.finished_at>=@from) AND (@before IS NULL OR j.finished_at<@before)
      ORDER BY j.finished_at DESC, j.job_id DESC`).all({scope:this.scope, search:Number(!!f.query),
        ids:f.ids ? JSON.stringify(f.ids) : null, id:f.jobId ?? null, state:f.state === 'all' ? null : f.state ?? null,
        from:f.from ?? null, before:f.before ?? null}) as Candidate[];
    if (f.query) {
      const names = this.toolNames();
      const query = f.query.toLowerCase();
      rows = rows.filter(row => {
        const name = row.agent ? row.agent + ' · 工程分析' : row.kind === DURABLE_JOB_KIND ? '可恢复的工作区任务'
          : row.kind === 'pi-workspace' ? '工作区任务' : row.tools
            ? (JSON.parse(row.tools) as string[][]).map(([id,v]) => names.get(id + '\0' + v) ?? id).join(' → ') : row.kind;
        return row.id.toLowerCase().includes(query) || name.toLowerCase().includes(query);
      });
    }
    if ((f.jobId && !rows.length) || (f.ids && f.ids.length !== rows.length)) throw new JobError('JOB_NOT_FOUND', '任务不存在或已删除');
    const candidates = rows.filter(r => terminal.includes(r.state) && r.finished != null && r.safe
      && (r.kind !== DURABLE_JOB_KIND || (this.durable && !this.durable.isOpen(r.id))));
    return { rows, candidates, protectedCount: rows.length - candidates.length, digest: digest(JSON.stringify(candidates)) };
  }

  preview(input: unknown) {
    assertJobOwner(this.db, this.owner);
    const filter = parseFilter(input);
    const { candidates, protectedCount, digest } = this.select(filter);
    const token = randomUUID();
    this.previewed = { token, filter, digest, expires: Date.now() + 120_000 };
    return { token, filter, count: candidates.length, protectedCount,
      durableCount: candidates.filter(r => r.kind === DURABLE_JOB_KIND).length };
  }

  confirm(input: unknown) {
    const p = this.previewed;
    if (!p || !input || typeof input !== 'object' || Object.keys(input).length !== 1
      || (input as {token?:string}).token !== p.token || p.expires <= Date.now()) {
      throw new JobError('JOB_STALE_VERSION', '清理预览已失效，请重新预览');
    }
    this.previewed = undefined;
    const ids = jobTransaction(this.db, () => {
      assertJobOwner(this.db, this.owner);
      const current = this.select(p.filter);
      if (current.digest !== p.digest) throw new JobError('JOB_STALE_VERSION', '任务已变化，请重新预览');
      const remember = this.db.prepare(`INSERT INTO motor_job_deletions
        (job_id,scope_key,key_hash,deleted_at,pending) VALUES (?,?,?,?,?)`);
      const children = ['motor_job_results','motor_job_approvals','motor_job_plan_steps','motor_job_plans']
        .map(table => this.db.prepare(`DELETE FROM ${table} WHERE job_id=?`));
      const remove = this.db.prepare('DELETE FROM motor_jobs WHERE job_id=? AND scope_key=? AND seq=?');
      for (const row of current.candidates) {
        remember.run(row.id, this.scope, digest(row.key), Date.now(), Number(row.kind === DURABLE_JOB_KIND));
        for (const statement of children) statement.run(row.id);
        if (remove.run(row.id, this.scope, row.seq).changes !== 1) throw new JobError('JOB_STALE_VERSION','任务已变化');
      }
      return current.candidates.map(r => r.id);
    });
    return { deleted: ids.length, ids, pending: this.retry() };
  }

  retry() {
    assertJobOwner(this.db, this.owner);
    const pending = this.db.prepare('SELECT job_id FROM motor_job_deletions WHERE scope_key=? AND pending=1')
      .pluck().all(this.scope) as string[];
    let count = pending.length;
    for (const id of pending) {
      try {
        if (!this.durable || this.durable.isOpen(id)) continue;
        this.durable.remove(id);
        this.db.prepare('UPDATE motor_job_deletions SET pending=0 WHERE job_id=? AND scope_key=?').run(id, this.scope);
        count--;
      } catch { /* Keep durable retry intent across process restarts. */ }
    }
    return count;
  }
}
