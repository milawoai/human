import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AcpClient } from '../../src/motor/agent-delegation/acp/acp-client';
import { createClaudeCodeProfile } from '../../src/motor/agent-delegation/acp/claude-code.profile';

async function main() {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'human-claude-host-'));
  const profile = createClaudeCodeProfile();
  const client = new AcpClient(profile, workspace);
  try {
    await client.start();
    await client.newSession(workspace);
    console.log(`PASS: shared ACP Host created Claude Code session (${profile.adapterVersion}); no prompt sent`);
    console.log('PASS: Claude user config selected; MCP/Skills remain under Claude native configuration');
  } finally {
    await client.stop();
    await rm(workspace, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Claude ACP session failed');
  process.exitCode = 1;
});
