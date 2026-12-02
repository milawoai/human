import assert from 'node:assert/strict';
import { decideAcpReadPermission } from '../acp-permission-gate';

export async function verifyAcpPermissionGate(): Promise<void> {
  const options = [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'always', kind: 'allow_always' }];
  let authorized: string[] = [];
  const authorize = async (path: string) => { authorized.push(path); return true; };
  const readRequest = { sessionId: 'session-1', toolCall: { kind: 'read', locations: [{ path: '/workspace/README.md' }] }, options };

  const allowed = await decideAcpReadPermission('session/request_permission', readRequest, 'session-1', authorize);
  assert.deepEqual(allowed, { outcome: { outcome: 'selected', optionId: 'once' } });
  assert.deepEqual(authorized, ['/workspace/README.md']);

  authorized = [];
  assert.deepEqual(await decideAcpReadPermission('session/request_permission', {
    ...readRequest, toolCall: { kind: 'execute', locations: [{ path: '/workspace/README.md' }] },
  }, 'session-1', authorize), { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(await decideAcpReadPermission('session/request_permission', {
    ...readRequest, toolCall: { kind: 'read', locations: [{ path: '/workspace/a' }, { path: '/workspace/b' }] },
  }, 'session-1', authorize), { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(await decideAcpReadPermission('session/request_permission', {
    ...readRequest, options: [{ optionId: 'always', kind: 'allow_always' }],
  }, 'session-1', authorize), { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(await decideAcpReadPermission('session/request_permission', readRequest, 'other-session', authorize),
    { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(authorized, [], 'invalid requests must not reach workspace authorization');
  console.log('PASS: ACP permission gate allows only explicitly approved single-path reads');
}
