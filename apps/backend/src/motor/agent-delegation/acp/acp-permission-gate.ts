import { isAbsolute } from 'node:path';

interface ReadPermissionRequest {
  sessionId: string;
  toolCall: { kind?: string; locations?: Array<{ path?: string }> };
  options: Array<{ optionId?: string; kind?: string }>;
}

/** Only a single, explicit read path can reach Human's workspace approval channel. */
export async function decideAcpReadPermission(method: string, value: unknown, sessionId: string,
  authorizeRead: (path: string) => Promise<boolean>): Promise<{ outcome: { outcome: 'cancelled' } | { outcome: 'selected'; optionId: string } }> {
  const denied = { outcome: { outcome: 'cancelled' as const } };
  if (method !== 'session/request_permission' || !value || typeof value !== 'object' || Array.isArray(value)) return denied;
  const request = value as Partial<ReadPermissionRequest>;
  if (request.sessionId !== sessionId || !request.toolCall || request.toolCall.kind !== 'read'
    || !Array.isArray(request.toolCall.locations) || request.toolCall.locations.length !== 1
    || !Array.isArray(request.options)) return denied;
  const path = request.toolCall.locations[0]?.path;
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) return denied;
  const allowOnce = request.options.find(option => option?.kind === 'allow_once'
    && typeof option.optionId === 'string' && option.optionId.length > 0);
  if (!allowOnce || !await authorizeRead(path)) return denied;
  return { outcome: { outcome: 'selected', optionId: allowOnce.optionId! } };
}
