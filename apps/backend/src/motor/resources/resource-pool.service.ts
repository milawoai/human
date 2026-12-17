import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  Acquisition,
  LeaseHolder,
  LeaseState,
  PublicResourceStatus,
  ResourceBusyInfo,
  ResourceLease,
  ResourcePoolChangeEvent,
  ResourcePoolChangeReason,
  ResourceRequirement,
} from './resource.types';

type Claim = { key: string; units: number; capacity: number };
type Waiter = {
  claims: Claim[];
  holder: LeaseHolder;
  since: number;
  finish: (leases?: ResourceLease[], error?: unknown) => void;
};

function positive(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError('Invalid resource quantity');
  return value;
}

@Injectable()
export class MotorResourcePool {
  private readonly capacities = new Map<string, number>();
  private readonly held = new Map<string, Map<ResourceLease, { state: LeaseState }>>();
  private readonly queues = new Map<string, Waiter[]>();
  private readonly oldest = new Map<string, number>();
  private readonly fenced = new Set<ResourceLease>();
  private readonly fences = new Map<string, Map<string, ResourceLease>>();
  private readonly listeners = new Set<(key: string) => void>();
  private readonly changeListeners = new Set<(event: ResourcePoolChangeEvent) => void>();
  interactiveStarvationThresholdMs = 15_000;

  configureCapacity(key: string, capacity: number): void {
    if (!key.trim()) throw new Error('Resource key required');
    if ((this.queues.get(key) ?? []).some(w => w.claims.some(c => c.key === key && c.units > capacity))) {
      throw new RangeError('Capacity below queued request');
    }
    this.capacities.set(key, positive(capacity));
    this.notifyChange(key, 'capacity_changed');
    this.wake(key);
  }

  private normalize(reqs: readonly ResourceRequirement[]): Claim[] {
    const claims = new Map<string, Claim>();
    for (const req of reqs) {
      const key = req.key;
      if (!key.trim()) throw new Error('Resource key required');
      const prev = claims.get(key);
      const capacity = this.capacities.get(key) ?? prev?.capacity ?? positive(req.defaultCapacity ?? 1);
      const units = positive((prev?.units ?? 0) + positive(req.units ?? 1));
      if (units > capacity) throw new RangeError('Request exceeds resource capacity');
      claims.set(key, { key, capacity, units });
    }
    // A later caller cannot silently raise the limit established by another provider.
    for (const { key, capacity } of claims.values()) {
      if (!this.capacities.has(key)) this.capacities.set(key, capacity);
    }
    return [...claims.values()];
  }

  inspect(key: string): ResourceBusyInfo {
    const info: ResourceBusyInfo = {
      key, fenced: false, interactiveWaitingCount: this.queues.get(key)?.length ?? 0,
      capacity: this.capacities.get(key) ?? 1, activeCount: 0, drainingCount: 0, holders: [],
    };
    for (const lease of this.held.get(key)?.keys() ?? []) {
      info.fenced ||= this.fenced.has(lease);
      const draining = lease.state === 'draining';
      info[draining ? 'drainingCount' : 'activeCount'] += lease.units;
      info.holders.push({ ...lease.holder, draining });
    }
    return info;
  }

  snapshot(): ResourceBusyInfo[] {
    return [...new Set([...this.held.keys(), ...this.queues.keys()])].map(key => this.inspect(key));
  }

  publicSnapshot(): PublicResourceStatus[] {
    return this.snapshot().map(({ key, capacity, fenced, interactiveWaitingCount, activeCount, drainingCount }) => ({
      key, capacity, fenced, interactiveWaitingCount, activeCount, drainingCount,
    }));
  }

  private fits({ key, units, capacity }: Claim): boolean {
    let free = this.capacities.get(key) ?? capacity;
    for (const lease of this.held.get(key)?.keys() ?? []) {
      if (this.fenced.has(lease)) return false;
      free -= lease.units;
    }
    return free >= units;
  }

  private grant(claim: Claim, holder: LeaseHolder, draining = false): ResourceLease {
    const { key, units } = claim;

    const record: { state: LeaseState } = { state: draining ? 'draining' : 'active' };
    const lease = Object.freeze({
      leaseId: randomUUID(), key, units, holder: Object.freeze({ ...holder }), acquiredAt: Date.now(),
      get state() { return record.state; },
    });
    if (!this.held.has(key)) this.held.set(key, new Map());
    this.held.get(key)!.set(lease, record);
    return lease;
  }

  private grantAll(claims: readonly Claim[], holder: LeaseHolder): ResourceLease[] {
    // Complete every lease grant before invoking any observer callback to preserve multi-key atomicity.
    const leases = claims.map(c => this.grant(c, holder));
    for (const lease of leases) this.notifyChange(lease.key, 'acquired');
    return leases;
  }

  // Once a background request ages, only interactions already ahead of the cutoff can pass.
  private protectedSince(key: string): number {
    const since = this.oldest.get(key);
    return since === undefined ? Infinity : since + this.interactiveStarvationThresholdMs;
  }

  tryAcquireAll(reqs: readonly ResourceRequirement[], holder: LeaseHolder): Acquisition {
    if (holder.class !== 'background') throw new Error('Expected background holder');
    const claims = this.normalize(reqs);
    for (const claim of claims) {
      const first = this.queues.get(claim.key)?.[0];
      if (!this.fits(claim) || (first && first.since < this.protectedSince(claim.key))) {
        return { ok: false, blockedBy: this.inspect(claim.key) };
      }
    }
    // No await or callbacks between the capacity check and grant.
    return { ok: true, leases: this.grantAll(claims, holder) };
  }

  /** One complete scheduler scan. Only actual blockers count, never all requested keys. */
  replaceBackgroundWaiters(blocked: Iterable<{ blockedBy: ResourceBusyInfo; since: number }>): void {
    const next = new Map<string, number>();
    for (const { blockedBy: { key }, since } of blocked) {
      next.set(key, Math.min(next.get(key) ?? Infinity, since));
    }
    for (const key of this.oldest.keys()) {
      if (!next.has(key)) this.reportBackgroundWaiter(key, undefined);
    }
    for (const [key, since] of next) this.reportBackgroundWaiter(key, since);
  }

  reportBackgroundWaiter(key: string, since: number | undefined): void {
    if (since === undefined) this.oldest.delete(key);
    else this.oldest.set(key, since);
    this.pump(key);
  }

  async acquireInteractive(req: ResourceRequirement, holder: LeaseHolder,
    options: { timeoutMs: number; signal?: AbortSignal }): Promise<ResourceLease> {
    return (await this.acquireInteractiveAll([req], holder, options))[0];
  }

  async acquireInteractiveAll(reqs: readonly ResourceRequirement[], holder: LeaseHolder,
    { timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal }): Promise<ResourceLease[]> {
    if (holder.class !== 'interactive') throw new Error('Expected interactive holder');
    signal?.throwIfAborted();
    const claims = this.normalize(reqs);
    const since = Date.now();
    if (claims.every(c => !this.queues.has(c.key) && since < this.protectedSince(c.key) && this.fits(c))) {
      return this.grantAll(claims, holder);
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) {
      throw new Error('RESOURCE_WAIT_TIMEOUT');
    }
    return new Promise<ResourceLease[]>((resolve, reject) => {
      const abort = () => waiter.finish(undefined, signal?.reason);
      const timer = setTimeout(() => waiter.finish(undefined, new Error('RESOURCE_WAIT_TIMEOUT')), timeoutMs);
      timer.unref();
      let settled = false;
      const waiter: Waiter = {
        claims, holder: { ...holder }, since,
        finish: (leases, error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          const key = this.dequeue(waiter);
          if (leases) resolve(leases);
          else {
            reject(error);
            if (key) this.wake(key);
          }
        },
      };
      this.enqueue(waiter, this.blocker(waiter)!);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  private blocker(waiter: Waiter): string | undefined {
    for (const claim of waiter.claims) {
      const head = this.queues.get(claim.key)?.[0];
      if ((head && head !== waiter) || waiter.since >= this.protectedSince(claim.key) || !this.fits(claim)) {
        return claim.key;
      }
    }
  }

  private enqueue(waiter: Waiter, key: string, notify = true) {
    const queue = this.queues.get(key) ?? [];
    queue.push(waiter);
    this.queues.set(key, queue);
    if (notify) this.notifyChange(key, 'interactive_waiting');
  }

  private dequeue(waiter: Waiter, notify = true): string | undefined {
    for (const { key } of waiter.claims) {
      const queue = this.queues.get(key);
      const index = queue?.indexOf(waiter) ?? -1;
      if (!queue || index < 0) continue;
      queue.splice(index, 1);
      if (!queue.length) this.queues.delete(key);
      if (notify) this.notifyChange(key, 'interactive_waiting');
      return key;
    }
  }

  private pump(key: string): void {
    const queue = this.queues.get(key);
    while (queue?.length) {
      const head = queue[0];
      const blocked = this.blocker(head);
      if (blocked === key) break;
      if (blocked) {
        // Move the waiter, never reserve a partial set while waiting on another key.
        this.dequeue(head, false);
        this.enqueue(head, blocked, false);
        this.notifyChange(key, 'interactive_waiting');
        this.notifyChange(blocked, 'interactive_waiting');
      } else {
        this.dequeue(head, false);
        const leases = head.claims.map(c => this.grant(c, head.holder));
        head.finish(leases);
        for (const lease of leases) this.notifyChange(lease.key, 'acquired');
      }
    }
  }

  covers(leases: readonly ResourceLease[], reqs: readonly ResourceRequirement[], ownerId: string,
    stepId?: string): boolean {
    if (!leases.every(l => this.owns(l) && l.holder.class === 'background' &&
      l.holder.ownerId === ownerId && l.holder.stepId === stepId)) return false;
    return this.normalize(reqs).every(c => leases.some(l => l.key === c.key && l.units >= c.units));
  }

  onReleased(listener: (key: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onChanged(listener: (event: ResourcePoolChangeEvent) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  private notifyChange(key: string, reason: ResourcePoolChangeReason): void {
    if (!this.changeListeners.size) return;
    const info = this.inspect(key);
    const event: ResourcePoolChangeEvent = {
      reason,
      key: info.key,
      capacity: info.capacity,
      fenced: info.fenced,
      interactiveWaitingCount: info.interactiveWaitingCount,
      activeCount: info.activeCount,
      drainingCount: info.drainingCount,
      timestamp: Date.now(),
    };
    for (const listener of this.changeListeners) {
      try { listener(event); } catch { /* Observers must never break resource ownership. */ }
    }
  }

  private wake(key: string): void {
    this.pump(key);
    for (const listener of this.listeners) listener(key);
  }

  owns(lease: ResourceLease): boolean {
    return this.held.get(lease.key)?.get(lease)?.state === 'active';
  }

  markDraining(lease: ResourceLease): void {
    const record = this.held.get(lease.key)?.get(lease);
    if (record && record.state !== 'draining') {
      record.state = 'draining';
      this.notifyChange(lease.key, 'draining');
    }
  }

  private detachLease(lease: ResourceLease): boolean | undefined {
    const leases = this.held.get(lease.key);
    const record = leases?.get(lease);
    if (!leases || !record) return undefined;
    const wasDraining = record.state === 'draining';
    record.state = 'released';
    leases.delete(lease);
    if (!leases.size) this.held.delete(lease.key);
    return wasDraining;
  }

  release(lease: ResourceLease): void {
    const wasDraining = this.detachLease(lease);
    if (wasDraining === undefined) return;
    this.notifyChange(lease.key, wasDraining ? 'drained' : 'released');
    this.wake(lease.key);
  }

  hasFence(fenceId: string): boolean {
    return this.fences.has(fenceId);
  }

  installFence(fenceId: string, key: string, label: string): void {
    const group = this.fences.get(fenceId) ?? new Map<string, ResourceLease>();
    if (group.has(key)) return;
    const capacity = this.capacities.get(key) ?? 1;
    const lease = this.grant({ key, units: capacity, capacity }, { class: 'background', ownerId: fenceId, label }, true);
    group.set(key, lease);
    this.fenced.add(lease);
    this.fences.set(fenceId, group);
    this.notifyChange(key, 'fenced');
  }

  clearFence(fenceId: string): void {
    const group = this.fences.get(fenceId);
    if (!group) return;
    this.fences.delete(fenceId);
    const clearedKeys: string[] = [];
    for (const lease of group.values()) {
      this.fenced.delete(lease);
      if (this.detachLease(lease) !== undefined) clearedKeys.push(lease.key);
    }
    for (const key of clearedKeys) {
      this.notifyChange(key, 'fence_cleared');
      this.wake(key);
    }
  }
}
