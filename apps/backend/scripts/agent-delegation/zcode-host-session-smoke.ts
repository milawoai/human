import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AcpClient } from '../../src/motor/agent-delegation/acp/acp-client';
import { createZCodeProfile } from '../../src/motor/agent-delegation/acp/zcode.profile';
import { safeAcpDiagnostic } from '../../src/motor/agent-delegation/acp/acp-errors';

async function main(): Promise<void> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'human-zcode-acp-'));
  const profile = createZCodeProfile();
  const client = new AcpClient(profile, cwd);
  try {
    await client.start();
    await client.authenticate(profile.authenticationMethodId!);
    console.log(`PASS: ZCode ACP initialize/authenticate (${profile.adapterVersion}; no model prompt)`);
    const sessionId = await client.newSession(cwd);
    assert.ok(sessionId);
    console.log('PASS: ZCode ACP session/new (lazy session; no model prompt)');
    console.log('NOTE: ZCode may record the empty lazy session alias in its native ~/.zcode data directory.');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`FAIL: ${safeAcpDiagnostic(message) || 'ZCode ACP session setup failed'}`);
    process.exitCode = 1;
  } finally {
    await client.stop();
    await rm(cwd, { recursive: true, force: true });
  }
}

void main();
