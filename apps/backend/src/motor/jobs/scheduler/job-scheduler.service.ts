import type { MotorResourcePool } from '../../resources/resource-pool.service';
import type { ResourceBusyInfo, ResourceLease, ResourceRequirement } from '../../resources/resource.types';
import type { JobQueueRepository } from '../persistence/job-queue.repository';

export type Candidate = ReturnType<JobQueueRepository['listDispatchableCandidates']>[number];
export interface UnitExecutionContext {
  leases: ResourceLease[];
  shutdown: AbortSignal;
  yieldSlot(): void;
  reclaimGlobalSlot(signal: AbortSignal): Promise<void>;
  markDraining(): void;
  releaseLeases(): void;
}
export interface RunnableUnit {
  resources: readonly ResourceRequirement[];
  // Claim synchronously before the first await. Completion tracks the physical call.
  execute(ctx: UnitExecutionContext): Promise<void>;
}

export class JobSchedulerService {
  private scheduled = false;
  private running = 0;
  private readonly stop = new AbortController();
  private readonly tasks = new Set<Promise<void>>();
  private readonly resumes = new Set<() => void>();
  private unsubscribe?: () => void;

  constructor(private readonly queue: JobQueueRepository, private readonly owner: string,
    private readonly pool: MotorResourcePool, private readonly limit: number,
    private readonly prepare: (item: Candidate) => RunnableUnit,
    private readonly diagnostic: () => void, private readonly changed: (item: Candidate) => void) {}

  get activeRunningUnits(): number {
    return this.running;
  }

  start() {
    if (this.unsubscribe) return;
    this.unsubscribe = this.pool.onChanged(event => {
      if (event.reason !== 'acquired') this.schedule();
    });
    this.scan();
  }

  schedule() {
    if (!this.unsubscribe || this.scheduled || this.stop.signal.aborted) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      if (this.stop.signal.aborted) return;
      try { this.scan(); } catch { this.diagnostic(); }
    });
  }

  private scan() {
    for (const resume of this.resumes) {
      if (this.running >= this.limit) break;
      resume();
    }
    const blocked: Array<{ blockedBy: ResourceBusyInfo; since: number }> = [];
    const counts = new Map<string, number>();
    for (const item of this.queue.listDispatchableCandidates()) {
      if (this.stop.signal.aborted) break;
      try {
        if (this.running >= this.limit) {
          const waited = this.queue.wait(this.owner, item, 'global_capacity');
          if (waited?.changed) this.changed({ ...item, seq: waited.seq });
          continue;
        }
        let unit: RunnableUnit;
        let grant;
        try {
          unit = this.prepare(item);
          grant = this.pool.tryAcquireAll(unit.resources, {
            class: 'background', ownerId: item.jobId, stepId: item.stepId ?? undefined, label: 'Job ' + item.jobId,
          });
        } catch {
          this.queue.rejectPending(this.owner, item.jobId, item.seq, 'Dispatch preflight failed');
          this.changed(item);
          continue;
        }
        if (!grant.ok) {
          const busy = grant.blockedBy;
          const ahead = counts.get(busy.key) ?? 0;
          const waited = this.queue.wait(this.owner, item, 'resource_busy', busy, ahead);
          if (waited) {
            counts.set(busy.key, ahead + 1);
            blocked.push({ blockedBy: busy, since: waited.since });
            if (waited.changed) this.changed({ ...item, seq: waited.seq });
          }
          continue;
        }
        this.launch(unit, grant.leases);
      } catch { this.diagnostic(); }
    }
    this.pool.replaceBackgroundWaiters(blocked);
  }

  private launch(unit: RunnableUnit, leases: ResourceLease[]) {
    const shutdown = this.stop.signal;
    let held = true;
    let released = false;
    this.running++;
    const yieldSlot = () => {
      if (!held) return;
      held = false;
      this.running--;
      this.schedule();
    };
    const reclaimGlobalSlot = async (signal: AbortSignal) => {
      if (held) return;
      const aborted = AbortSignal.any([signal, shutdown]);
      aborted.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const abort = () => { this.resumes.delete(resume); reject(aborted.reason); };
        const resume = () => {
          this.resumes.delete(resume);
          aborted.removeEventListener('abort', abort);
          this.running++;
          held = true;
          resolve();
        };
        aborted.addEventListener('abort', abort, { once: true });
        this.resumes.add(resume);
        this.schedule();
      });
      aborted.throwIfAborted();
    };
    const markDraining = () => leases.forEach(lease => this.pool.markDraining(lease));
    const releaseLeases = () => {
      if (released) return;
      released = true;
      shutdown.removeEventListener('abort', markDraining);
      leases.forEach(lease => this.pool.release(lease));
    };
    shutdown.addEventListener('abort', markDraining, { once: true });
    const execute = async () => unit.execute({ leases, shutdown, yieldSlot, reclaimGlobalSlot, markDraining, releaseLeases });
    const task = execute().catch(this.diagnostic).finally(() => {
      releaseLeases();
      yieldSlot();
      this.tasks.delete(task);
    });
    this.tasks.add(task);
  }

  async shutdown(graceMs = 3000) {
    this.unsubscribe?.();
    this.stop.abort();
    this.pool.replaceBackgroundWaiters([]);
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([Promise.all(this.tasks), new Promise<void>(resolve => { timer = setTimeout(resolve, graceMs); })]);
    } finally { clearTimeout(timer); }
  }
}
