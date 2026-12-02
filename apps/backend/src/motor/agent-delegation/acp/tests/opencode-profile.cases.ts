import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpAgentRegistry } from '../acp-agent-registry';
import { createOpenCodeProfile } from '../opencode-code.profile';

export function verifyOpenCodeProfile(): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'human-opencode-profile-'));
  try {
    const binary = path.join(root, '.opencode', 'bin', 'opencode');
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(binary, '#!/bin/sh\nprintf "OpenCode 2.4.2\\n"\n', { mode: 0o755 });
    const profile = createOpenCodeProfile({
      homeDir: root,
      env: { HOME: root, PATH: '/usr/bin', OPENCODE_PRIVATE_TOKEN: 'must-not-leak' },
    });

    assert.equal(profile.id, 'opencode');
    assert.equal(profile.executable, binary);
    assert.equal(profile.adapterVersion, '2.4.2');
    assert.deepEqual(profile.args, ['--print-logs', 'acp']);
    assert.equal(profile.env.HOME, root);
    assert.equal(profile.env.XDG_CONFIG_HOME, path.join(root, '.config'));
    assert.equal(profile.env.XDG_DATA_HOME, path.join(root, '.local', 'share'));
    assert.equal(profile.env.OPENCODE_DISABLE_MODELS_FETCH, '1');
    assert.equal(profile.env.OPENCODE_PRIVATE_TOKEN, undefined);
    assert.equal(profile.nativeConfigMode, 'user');
    assert.deepEqual(profile.nativeCapabilities, ['mcp', 'skills']);

    const registry = new AcpAgentRegistry();
    registry.register(profile);
    assert.equal(registry.require('opencode').displayName, 'OpenCode');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
