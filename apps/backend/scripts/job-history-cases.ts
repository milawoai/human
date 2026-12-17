import { mkdirSync, writeFileSync, existsSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DurableWorkspaceExecutor } from '../src/brain/agent/worker/durable-workspace-executor';
import assert from 'node:assert/strict';
import { jobDatabase } from '../src/motor/jobs/persistence/job-database';
import { JobHistory } from '../src/motor/jobs/persistence/job-history';
import { dispatchFixture, input } from '../src/motor/jobs/tests/job-dispatch.fixture';
import { JobRepository } from '../src/motor/jobs/persistence/job.repository';

export async function historyCases() {
  const f = await dispatchFixture();
  try {
    const db = jobDatabase(f.source);
    const repo = new JobRepository(f.source, 'fixture-owner', 500, undefined, 500);
    repo.initialize();
    const history = new JobHistory(db, 'fixture-owner', 'scope');
    const add = (key: string, scope = 'scope') => repo.submit(scope, input(key), 1).job.jobId;
    const finish = (id: string, state = 'succeeded') =>
      db.prepare('UPDATE motor_jobs SET state=?, finished_at=100,seq=seq+1 WHERE job_id=?').run(state,id);
    const active = add('active');
    const other = add('other','other'); finish(other);
    const protectedId = add('fence'); finish(protectedId);
    db.prepare('UPDATE motor_jobs SET execution_fenced=1 WHERE job_id=?').run(protectedId);
    for (const state of ['interrupted','unknown','running','awaiting_approval','cancelling','timing_out']) finish(add(state), state);
    const first = add('first'); finish(first);
    db.prepare("INSERT INTO motor_job_results VALUES ('ref',?, 'report','[]',1)").run(first);
    assert.throws(() => history.preview({ jobId: other }), { code: 'JOB_NOT_FOUND' });
    assert.throws(() => history.preview({}), { code: 'JOB_INVALID_INPUT' });
    assert.throws(() => history.preview({ state:'all', scope:'other' }), { code: 'JOB_INVALID_INPUT' });
    assert.equal(history.preview({ jobId: active }).count, 0);
    const preview = history.preview({ state:'all' });
    assert.equal(preview.count,1);
    assert.equal(repo.get('scope',first).state,'succeeded');
    finish(first);
    assert.throws(() => history.confirm({token:preview.token}), {code:'JOB_STALE_VERSION'});
    const single = history.preview({jobId:first});
    assert.equal(history.confirm({token:single.token}).deleted,1);
    assert.throws(() => history.confirm({token:single.token}), {code:'JOB_STALE_VERSION'});
    assert.equal(db.prepare('SELECT count(*) FROM motor_job_results').pluck().get(),0);
    assert.throws(() => repo.get('scope',first), {code:'JOB_DELETED'});
    assert.throws(() => repo.submit('scope',input('first'),3), {code:'JOB_DELETED'});
    assert.throws(() => repo.get('other',first), {code:'JOB_NOT_FOUND'});
    for (let i=0;i<53;i++) finish(add('batch'+i),'failed');
    const keep = add('keep'); finish(keep,'cancelled');
    assert.equal(history.preview({state:'failed',from:101}).count,0);
    const batch = history.preview({state:'failed',from:100,before:101});
    assert.equal(batch.count,53);
    assert.equal(history.confirm({token:batch.token}).deleted,53);
    assert.equal(repo.get('scope',keep).state,'cancelled');
    assert.equal(repo.get('other',other).state,'succeeded');
    assert.equal(repo.get('scope',protectedId).state,'succeeded');
    assert.equal(history.preview({state:'all'}).count,1);
    const pages = Array.from({ length: 207 }, (_,i) => add('page'+i));
    pages.forEach(id => finish(id,'failed'));
    const filter = { state: 'failed', query: '工作区', from: 100, before: 101 };
    const page = history.list({filter});
    assert.equal(page.total,207);
    const all = [...page.ids];
    while (all.length < page.total) {
      const next = history.list({filter, version:page.version, offset:all.length});
      assert.ok(next.ids.length);
      all.push(...next.ids);
    }
    assert.deepEqual(all,pages.sort().reverse());
    assert.equal(history.list({filter:{state:'all',query:keep.toUpperCase()}}).total,1);
    const ids = [all[0],all[205]];
    const selected = history.preview({ids});
    assert.equal(history.confirm({token:selected.token}).deleted,2);
    assert.equal(history.list({filter,offset:50,version:page.version}).offset,0);
    assert.equal(history.preview(filter).count,205);
    const expired = history.preview(filter);
    const clock = Date.now;
    try {
      Date.now = () => clock()+121_000;
      assert.throws(() => history.confirm({ token: expired.token }), {code:'JOB_STALE_VERSION'});
    } finally { Date.now = clock; }
    assert.throws(() => history.preview({ids:[all[1],other]}), {code:'JOB_NOT_FOUND'});
    assert.equal(history.preview(filter).count,205);

    const root = join(dirname(db.name),'durable-jobs');
    const durable = new DurableWorkspaceExecutor(null!,null!,null!,root);
    const durableId = add('durable');
    finish(durableId);
    db.prepare("UPDATE motor_jobs SET kind='pi-workspace-durable' WHERE job_id=?").run(durableId);
    const dir = join(root,durableId);
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,'run.sqlite'),'fixture');
    const outside = join(dirname(db.name),'workspace-file');
    writeFileSync(outside,'keep');
    symlinkSync(outside,join(dir,'scope'));
    let activeHarness = true;
    const cleanup = new JobHistory(db,'fixture-owner','scope',{
      isOpen: id => activeHarness || durable.isOpen(id), remove:id => durable.remove(id),
    });
    assert.equal(cleanup.preview({jobId:durableId}).count,0);
    activeHarness = false;
    const attempt = cleanup.preview({jobId:durableId});
    assert.equal(cleanup.confirm({token:attempt.token}).pending,1);
    assert.ok(existsSync(outside) && existsSync(join(dir,'run.sqlite')));
    require('node:fs').unlinkSync(join(dir,'scope'));
    assert.equal(new JobHistory(db,'fixture-owner','scope',durable).retry(),0);
    assert.ok(existsSync(outside) && !existsSync(dir));
    console.log('PASS: history preview, stale confirmation, scoped bulk deletion, protected states and replay');
  } finally { await f.close(); }
}
