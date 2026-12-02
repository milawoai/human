export class AcpError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'AcpError';
  }
}

export function safeAcpDiagnostic(value: unknown): string {
  if (typeof value !== 'string' || !value) return '';
  return value.replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|Bearer\s+\S+)/gi, '[REDACTED]')
    .replace(/\b(api[_-]?key|token|secret|password|credential)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]')
    .replace(/\s+/g, ' ').trim().slice(0, 300);
}

export function acpMethodError(method: string, protocolCode: number | undefined, message: unknown): AcpError {
  const suffix = safeAcpDiagnostic(message);
  const operation = method.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  return new AcpError(`ACP_${operation}_FAILED`,
    `ACP ${method} failed (code=${protocolCode ?? 'unknown'}${suffix ? `, message=${suffix}` : ''})`);
}
