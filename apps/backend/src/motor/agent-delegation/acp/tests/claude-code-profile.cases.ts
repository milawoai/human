import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createClaudeCodeProfile } from '../claude-code.profile';
import { AcpAgentRegistry } from '../acp-agent-registry';

const profile = createClaudeCodeProfile({
  homeDir: '/Users/fixture',
  adapter: { entry: '/opt/fixture/claude-agent-acp.js', version: '1.5.0' },
  env: {
    PATH: '/opt/volta/bin:/usr/bin',
    HOME: '/Users/fixture',
    HUMAN_ACP_CLAUDE_CONFIG_DIR: '/Users/fixture/.claude',
    HUMAN_ACP_CLAUDE_ENV_ALLOWLIST: 'MCP_LOOKUP_TOKEN',
    MCP_LOOKUP_TOKEN: 'fixture-token',
    UNRELATED_BACKEND_SECRET: 'must-not-leak',
  },
});
assert.equal(profile.id, 'claude-code');
assert.equal(profile.adapterVersion, '1.5.0');
assert.equal(profile.env.CLAUDE_CONFIG_DIR, '/Users/fixture/.claude');
assert.equal(profile.env.HOME, '/Users/fixture');
assert.equal(profile.env.MCP_LOOKUP_TOKEN, 'fixture-token');
assert.equal(profile.env.UNRELATED_BACKEND_SECRET, undefined);
assert.deepEqual(profile.nativeCapabilities, ['mcp', 'skills']);
assert.deepEqual((profile.sessionMeta as { claudeCode: { options: { disallowedTools: string[] } } }).claudeCode.options.disallowedTools,
  ['Bash', 'Write', 'Edit', 'NotebookEdit', 'Task']);
assert.throws(() => createClaudeCodeProfile({ env: { HUMAN_ACP_CLAUDE_CONFIG_DIR: 'relative/.claude' } }),
  /must be absolute/);

if (process.platform !== 'win32') {
  const cliDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'human-claude-profile-'));
  try {
    const cli = path.join(cliDirectory, 'claude');
    fs.writeFileSync(cli, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const discovered = createClaudeCodeProfile({ homeDir: '/Users/fixture', adapter: { entry: '/opt/fixture/adapter.js', version: '1.5.0' },
      env: { PATH: cliDirectory } });
    assert.equal(discovered.env.CLAUDE_CODE_EXECUTABLE, cli,
      'Claude profile should reuse the selected CLI found on PATH instead of the adapter SDK bundled CLI');
  } finally { fs.rmSync(cliDirectory, { recursive: true, force: true }); }
}

const registry = new AcpAgentRegistry();
registry.register(profile);
assert.equal(registry.require('claude-code').displayName, 'Claude Code');
console.log('PASS: one generic ACP profile registry hosts Claude with native MCP/Skills and a scoped environment');
