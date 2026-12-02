import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpClient } from '../../src/motor/agent-delegation/acp/acp-client';
import { createOpenCodeProfile } from '../../src/motor/agent-delegation/acp/opencode-code.profile';
import { safeAcpDiagnostic } from '../../src/motor/agent-delegation/acp/acp-errors';

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'human-opencode-host-'));
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'workspace');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  let client: AcpClient | undefined;
  try {
    const profile = createOpenCodeProfile({ env: {
      ...process.env,
      HUMAN_ACP_OPENCODE_HOME: home,
    } });
    for (const directory of [profile.env.XDG_CONFIG_HOME, profile.env.XDG_DATA_HOME,
      profile.env.XDG_STATE_HOME, profile.env.XDG_CACHE_HOME]) {
      if (directory) fs.mkdirSync(directory, { recursive: true });
    }
    client = new AcpClient(profile, cwd);
    await client.start();
    const sessionId = await client.newSession(cwd);
    assert.ok(sessionId);
    console.log(`PASS: production OpenCode profile initialize/session-new (CLI ${profile.adapterVersion}; isolated home; no prompt)`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`FAIL: ${safeAcpDiagnostic(message) || 'OpenCode ACP session setup failed'}`);
    process.exitCode = 1;
  } finally {
    await client?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

void main();
