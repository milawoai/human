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
  pool.clearFence('f');
  pool.clearFence('f');
  for (const lease of take(x, y)) pool.release(lease);
  assert.deepEqual(pool.snapshot(), []);
  console.log('Job resources smoke passed');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
