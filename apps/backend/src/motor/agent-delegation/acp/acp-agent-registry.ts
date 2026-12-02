import { JobError } from '@/motor/jobs/jobs.errors';
import { validateAcpAgentProfile, type AcpAgentProfile } from './acp-agent-profile';

/** Fixed, host-owned profiles. Job payloads can select IDs but never executables or arguments. */
export class AcpAgentRegistry {
  private readonly profiles = new Map<string, AcpAgentProfile>();

  register(profile: AcpAgentProfile): void {
    const validated = validateAcpAgentProfile(profile);
    if (this.profiles.has(validated.id)) {
      throw new JobError('JOB_EXECUTOR_CONFLICT', `ACP Agent profile already registered: ${validated.id}`);
    }
    this.profiles.set(validated.id, validated);
  }

  require(agentId: string): AcpAgentProfile {
    const profile = this.profiles.get(agentId);
    if (!profile) throw new JobError('JOB_EXECUTOR_UNAVAILABLE', `ACP Agent profile is unavailable: ${agentId}`);
    return profile;
  }

  has(agentId: string): boolean { return this.profiles.has(agentId); }
  list(): AcpAgentProfile[] { return [...this.profiles.values()]; }
}
