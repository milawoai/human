export interface ToolCapabilityJobMeta {
  enabled: boolean;
  version: string;
  timeoutMs?: number;
  cancellableInFlight?: boolean;
  survivesHost?: boolean;
}

export function validJobMeta(job: ToolCapabilityJobMeta): boolean {
  return (
    !!job &&
    typeof job.enabled === 'boolean' &&
    typeof job.version === 'string' &&
    !!job.version.trim() &&
    (job.timeoutMs === undefined ||
      (Number.isSafeInteger(job.timeoutMs) && job.timeoutMs > 0 && job.timeoutMs <= 2147483647)) &&
    (job.cancellableInFlight === undefined || typeof job.cancellableInFlight === 'boolean') &&
    (job.survivesHost === undefined || typeof job.survivesHost === 'boolean')
  );
}
