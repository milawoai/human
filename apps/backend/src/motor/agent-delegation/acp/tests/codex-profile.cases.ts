import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCodexProfile } from '../codex.profile';
import { createClaudeCodeProfile } from '../claude-code.profile';
import { AcpAgentRegistry } from '../acp-agent-registry';
import { AcpClient } from '../acp-client';

export async function verifyCodexProfile() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'human-codex-'));
  try {
    const env = { HOME: root, PATH: root, NPM_CONFIG_CACHE: root, SECRET: 'omit' };
    fs.writeFileSync(path.join(root, 'codex'), '', { mode: 0o755 });
    for (const name of ['codex-acp', 'claude-agent-acp']) {
      const dir = path.join(root, '_npx', 'test', 'node_modules', '@agentclientprotocol', name);
      fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
        name: '@agentclientprotocol/' + name, version: '9.8.7', type: 'module',
      }));
      fs.copyFileSync(path.resolve(__dirname, '../../../../../scripts/agent-delegation/fixtures/mock-acp-agent.mjs'),
        path.join(dir, 'dist/index.js'));
    }
    assert.equal(createClaudeCodeProfile({ env }).adapterVersion, '9.8.7');
    const registry = new AcpAgentRegistry();
    registry.register(createCodexProfile({ env }));
    const profile = registry.require('codex');
    assert.equal(profile.adapterVersion, '9.8.7');
    assert.equal(profile.env.INITIAL_AGENT_MODE, 'read-only');
    assert.equal(profile.env.SECRET, undefined);
    assert.throws(() => createCodexProfile({ env: { ...env, CODEX_HOME: 'relative' } }), /absolute/);
    for (const mode of ['read-only', 'workspace-write', '']) {
      const client = new AcpClient({ ...profile, env: { ...profile.env, MOCK_MODE: mode } }, root);
      try {
        await client.start();
        if (mode !== 'read-only') await assert.rejects(client.newSession(root), /read-only/);
        else assert.equal(await client.newSession(root), 'fixture-session');
      } finally { await client.stop(); }
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
