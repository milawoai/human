import { schedulerCases } from './job-scheduler-smoke';
import { toolLeaseCases } from './job-tool-leases-smoke';
import assert from 'node:assert/strict';
import { MotorResourcePool } from '../src/motor/resources/resource-pool.service';
import type { LeaseHolder, ResourceRequirement } from '../src/motor/resources/resource.types';

const bg: LeaseHolder = { class: 'background', ownerId: 'a', label: 'A' };
const fg: LeaseHolder = { class: 'interactive', ownerId: 'b', label: 'B' };
const x = { key: 'X' }, y = { key: 'Y' };
async function main() {
  const pool = new MotorResourcePool();
  function take(...reqs: ResourceRequirement[]) {
    const result = pool.tryAcquireAll(reqs, bg);
    assert(result.ok);
    return result.leases;
  }
  assert.deepEqual(take(), []);
  const [a] = take(x);
  assert(!pool.tryAcquireAll([y, x], bg).ok);
  assert.equal(pool.inspect('Y').activeCount, 0);
  assert(pool.owns(a));
  assert(!pool.owns({ ...a }));
  pool.release({ ...a });
  pool.markDraining(a);
  assert.equal(pool.inspect('X').drainingCount, 1);
  assert(!pool.owns(a));
  assert(!pool.tryAcquireAll([x], bg).ok);
  const [b] = take(y);
  pool.release(b);
  let calls = 0;
  const stop = pool.onReleased(() => { calls++; });
  const first = pool.acquireInteractive(x, fg, { timeoutMs: 1000 });
  const second = pool.acquireInteractive(x, fg, { timeoutMs: 1000 });
  assert.equal(pool.inspect("X").interactiveWaitingCount, 2);
  pool.release(a);
  pool.release(a);
  assert.equal(calls, 1);
  stop();
  const one = await first;
  assert(!pool.tryAcquireAll([x], bg).ok);
  pool.release(one);
  pool.release(await second);
  assert.equal(calls, 1);
  assert.equal(a.state, 'released');

  pool.configureCapacity('X', 2);
  const [pair] = take(x, x);
  assert.equal(pair.units, 2);
  assert.throws(() => take({ ...x, units: 3 }), RangeError);
  assert.throws(() => take({ ...y, units: -1 }), RangeError);
  const controller = new AbortController();
  const waiting = pool.acquireInteractive(x, fg, { timeoutMs: 1000, signal: controller.signal });
  controller.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  await assert.rejects(pool.acquireInteractive(x, fg, { timeoutMs: 5 }), /RESOURCE_WAIT_TIMEOUT/);
  pool.release(pair);
  assert.deepEqual(pool.snapshot(), []);

  pool.reportBackgroundWaiter('Y', Date.now() - 20000);
  const later = pool.acquireInteractive(y, fg, { timeoutMs: 1000 });
  const [oldest] = take(y);
  pool.reportBackgroundWaiter('Y', undefined);
  pool.release(oldest);
  pool.release(await later);
  pool.installFence('f', 'X', 'external');
  pool.installFence('f', 'X', 'external');
  pool.installFence('f', 'Y', 'external');
  pool.configureCapacity('X', 4);
  assert(!pool.tryAcquireAll([x], bg).ok);
  assert(!pool.tryAcquireAll([y], bg).ok);
  assert.equal(pool.inspect('X').holders.length, 1);
  assert(pool.inspect('X').fenced);
  pool.clearFence('f');
  pool.clearFence('f');
  for (const lease of take(x, y)) pool.release(lease);
  assert.deepEqual(pool.snapshot(), []);
  assert(!pool.inspect('X').fenced);
  const [busy] = take(y);
  const blocked = pool.tryAcquireAll([x, y], bg);
  assert(!blocked.ok);
  pool.replaceBackgroundWaiters([{ blockedBy: blocked.blockedBy, since: Date.now() - 30000 }]);
  pool.release(await pool.acquireInteractive(x, fg, { timeoutMs: 0 }));
  pool.release(busy);
  const delayed = pool.acquireInteractive(y, fg, { timeoutMs: 500 });
  assert.equal(pool.inspect('Y').interactiveWaitingCount, 1);
  pool.replaceBackgroundWaiters([]);
  pool.release(await delayed);
  const [locked] = take(y);
  const token = new AbortController();
  let abortAgain!: () => void;
  const listen = token.signal.addEventListener.bind(token.signal);
  token.signal.addEventListener = (type, listener, options) => {
    abortAgain = listener as () => void;
    listen(type, listener, options);
  };
  const aborted = pool.acquireInteractive(y, fg, { timeoutMs: 500, signal: token.signal });
  const last = pool.acquireInteractive(y, fg, { timeoutMs: 500 });
  token.abort();
  abortAgain();
  await assert.rejects(aborted);
  assert.equal(pool.inspect('Y').interactiveWaitingCount, 1);
  pool.release(locked);
  pool.release(await last);
  const [occupied] = take(y);
  const multi = pool.acquireInteractiveAll([x, y], fg, { timeoutMs: 500 });
  assert.equal(pool.inspect('Y').interactiveWaitingCount, 1);
  assert.equal(pool.inspect('X').interactiveWaitingCount, 0);
  const [other] = take({ key: 'X', units: 4 });
  pool.release(occupied);
  assert.equal(pool.inspect('X').interactiveWaitingCount, 1);
  assert.equal(pool.inspect('Y').activeCount, 0);
  pool.release(other);
  for (const lease of await multi) pool.release(lease);
  assert.deepEqual(pool.snapshot(), []);
  assert.deepEqual(pool.publicSnapshot(), []);

  const poolEvents: Array<{ key: string; reason: string; hasHolders: boolean }> = [];
  const stopChanges = pool.onChanged(event => {
    poolEvents.push({ key: event.key, reason: event.reason, hasHolders: 'holders' in event });
  });
  const [tracked] = take({ key: 'Z' });
  const publicSnap = pool.publicSnapshot();
  assert.equal(publicSnap.length, 1);
  assert.equal(publicSnap[0].key, 'Z');
  assert.equal(publicSnap[0].activeCount, 1);
  assert.equal('holders' in publicSnap[0], false);
  const waitZ = pool.acquireInteractive({ key: 'Z' }, fg, { timeoutMs: 500 });
  pool.markDraining(tracked);
  pool.release(tracked);
  const fgLease = await waitZ;
  pool.release(fgLease);
  pool.installFence('fz', 'Z', 'fence-test');
  pool.clearFence('fz');
  stopChanges();
  assert.ok(poolEvents.every(e => !e.hasHolders), 'pool change events must not leak holders');
  assert.deepEqual(
    poolEvents.filter(e => e.key === 'Z').map(e => e.reason),
    ['acquired', 'interactive_waiting', 'draining', 'drained', 'acquired', 'released', 'fenced', 'fence_cleared'],
  );

  // Re-entrant observer during multi-key acquire must never observe partial grants or over-allocate.
  let armed = false;
  let stealAttempts = 0;
  const reentrancyFailures: string[] = [];
  const stopReentrancy = pool.onChanged(event => {
    if (!armed || event.key !== 'A1' || event.reason !== 'acquired') return;
    stealAttempts++;
    const stolen = pool.tryAcquireAll([{ key: 'A2' }], bg);
    if (stolen.ok) {
      reentrancyFailures.push('re-entrant tryAcquireAll stole A2 before A1+A2 grant finished');
      for (const lease of stolen.leases) pool.release(lease);
    }
    if (pool.inspect('A2').activeCount !== 1) {
      reentrancyFailures.push(`expected A2 activeCount=1, got ${pool.inspect('A2').activeCount}`);
    }
  });
  armed = true;
  const bgPair = take({ key: 'A1' }, { key: 'A2' });
  armed = false;
  assert.equal(pool.inspect('A1').activeCount, 1);
  assert.equal(pool.inspect('A2').activeCount, 1);
  for (const lease of bgPair) pool.release(lease);

  armed = true;
  const fgImmediate = await pool.acquireInteractiveAll([{ key: 'A1' }, { key: 'A2' }], fg, { timeoutMs: 0 });
  armed = false;
  assert.equal(pool.inspect('A1').activeCount, 1);
  assert.equal(pool.inspect('A2').activeCount, 1);
  for (const lease of fgImmediate) pool.release(lease);

  const [holdA1] = take({ key: 'A1' });
  const fgQueued = pool.acquireInteractiveAll([{ key: 'A1' }, { key: 'A2' }], fg, { timeoutMs: 500 });
  armed = true;
  pool.release(holdA1);
  const fgGranted = await fgQueued;
  armed = false;
  assert.equal(pool.inspect('A1').activeCount, 1);
  assert.equal(pool.inspect('A2').activeCount, 1);
  for (const lease of fgGranted) pool.release(lease);
  stopReentrancy();
  assert.deepEqual(reentrancyFailures, []);
  assert.equal(stealAttempts, 3);
  assert.deepEqual(pool.snapshot(), []);

  await toolLeaseCases();
  await schedulerCases();
  console.log('Job resources smoke passed');
}
// The production timeout is unref'ed. Keep the test alive until every assertion ran.
const watchdog = setTimeout(() => { throw new Error('Resource smoke stalled'); }, 5000);
main().finally(() => clearTimeout(watchdog)).catch(error => { console.error(error); process.exitCode = 1; });
