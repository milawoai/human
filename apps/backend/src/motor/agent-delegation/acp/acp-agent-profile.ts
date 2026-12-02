import { isAbsolute } from 'node:path';
import { JobError } from '@/motor/jobs/jobs.errors';

export interface AcpAgentProfile {
  id: string;
  displayName: string;
  protocolVersion: 1;
  adapterVersion: string;
  executable: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
  sessionMeta?: Readonly<Record<string, unknown>>;
  authenticationMethodId?: string;
  nativeConfigMode: 'user' | 'isolated';
  nativeCapabilities: readonly ('mcp' | 'skills')[];
}

export function validateAcpAgentProfile(profile: AcpAgentProfile): AcpAgentProfile {
  if (!profile || !/^[a-z][a-z0-9-]{0,63}$/.test(profile.id)
    || typeof profile.displayName !== 'string' || !profile.displayName.trim()
    || profile.protocolVersion !== 1 || !/^\d+\.\d+\.\d+$/.test(profile.adapterVersion)
    || !isAbsolute(profile.executable)
    || !Array.isArray(profile.args) || profile.args.some(arg => typeof arg !== 'string' || arg.includes('\0'))
    || !profile.env || Object.values(profile.env).some(value => typeof value !== 'string' || value.includes('\0'))
    || (profile.sessionMeta !== undefined && (!profile.sessionMeta || typeof profile.sessionMeta !== 'object'
      || Array.isArray(profile.sessionMeta)))
    || (profile.authenticationMethodId !== undefined
      && !/^[a-z][a-z0-9-]{0,63}$/.test(profile.authenticationMethodId))
    || !['user', 'isolated'].includes(profile.nativeConfigMode)
    || !Array.isArray(profile.nativeCapabilities)
    || profile.nativeCapabilities.some(capability => !['mcp', 'skills'].includes(capability))) {
    throw new JobError('JOB_INVALID_INPUT', 'Invalid ACP Agent profile');
  }
  return Object.freeze({ ...profile,
    args: Object.freeze([...profile.args]),
    env: Object.freeze({ ...profile.env }),
    ...(profile.sessionMeta ? { sessionMeta: Object.freeze({ ...profile.sessionMeta }) } : {}),
    nativeCapabilities: Object.freeze([...profile.nativeCapabilities]),
  });
}
