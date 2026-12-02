import { JobError } from '../jobs.errors';
import type { JobExecutor, SubmitJob } from '../jobs.types';

export class JobExecutorRegistry {
  private readonly executors = new Map<SubmitJob['kind'], JobExecutor>();

  register<K extends SubmitJob['kind']>(kind: K, executor: JobExecutor<K>): void {
    if (this.executors.has(kind)) throw new JobError('JOB_EXECUTOR_CONFLICT', `Executor already registered for ${kind}`);
    // The map is intentionally erased at runtime; the kind key is the dispatch discriminator.
    this.executors.set(kind, executor as unknown as JobExecutor);
  }

  require(kind: SubmitJob['kind']): JobExecutor {
    const executor = this.executors.get(kind);
    if (!executor) throw new JobError('JOB_EXECUTOR_UNAVAILABLE', `No executor registered for ${kind}`);
    return executor;
  }
}
