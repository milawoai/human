import type { JobDispatcher } from '../core/job-dispatcher';
import type { JobRepository } from '../persistence/job.repository';
import type { JobSpec } from '../jobs.types';
import type { Candidate, RunnableUnit } from './job-scheduler.service';

export class LegacyUnitAdapter {
  constructor(private readonly repository: JobRepository, private readonly dispatcher: JobDispatcher,
    private readonly validate: (item: Candidate, spec: JobSpec) => void) {}

  unit(item: Candidate): RunnableUnit {
    const { scopeKey, jobId, seq } = item;
    const spec = this.repository.executionSpec(scopeKey, jobId);
    this.validate(item, spec);
    // agent-delegation currently enforces mode='read-only'; append 'workspace:' + spec.workspaceId if write mode is ever enabled.
    const key = 'agentId' in spec ? 'agent:' + spec.agentId : 'workspace:' + spec.workspaceId;
    return {
      resources: [{ key }],
      execute: async ctx => {
        const job = this.repository.get(scopeKey, jobId);
        if (job.seq !== seq || job.state !== 'accepted') return;
        await this.dispatcher.dispatch(scopeKey, job, ctx);
      },
    };
  }
}
