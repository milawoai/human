import type { Request } from 'express';
import type { RuntimeService } from './runtime.service';

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function isOwnerHttpRequest(request: Request, runtime?: RuntimeService): boolean {
  if (!runtime || request.headers.origin) return false;
  if (!LOOPBACK_ADDRESSES.has(request.socket?.remoteAddress ?? '')) return false;
  return runtime.authorize(request.headers['x-human-owner-token']);
}
