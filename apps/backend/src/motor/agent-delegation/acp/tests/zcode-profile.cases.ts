import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpAgentRegistry } from '../acp-agent-registry';
import { createZCodeProfile } from '../zcode.profile';

export function verifyZCodeProfile(): void {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'human-zcode-profile-'));
  try {
    const appBinary = path.join(home, 'ZCode.app', 'Contents', 'Resources', 'glm', 'zcode.cjs');
    fs.mkdirSync(path.dirname(appBinary), { recursive: true });
    fs.writeFileSync(appBinary, '#!/usr/bin/env node\n', { mode: 0o755 });
    const bridgeExecutable = path.join(home, 'bin', 'zcode-acp-server');
    fs.mkdirSync(path.dirname(bridgeExecutable), { recursive: true });
    fs.writeFileSync(bridgeExecutable, '#!/bin/sh\necho 0.116.5\n', { mode: 0o755 });

    const profile = createZCodeProfile({
      homeDir: home,
      appBinary,
      bridgeExecutable,
      bridgeVersion: '0.99.0',
      env: {
        HOME: home,
        PATH: '/opt/volta/bin:/usr/bin:/bin',
        LANG: 'zh_CN.UTF-8',
        MCP_READ_TOKEN: 'selected-native-mcp-token',
        UNRELATED_BACKEND_SECRET: 'must-not-leak',
        ZCODE_ACP_REMOTE_TOKEN: 'must-not-leak',
        HUMAN_ACP_ZCODE_ENV_ALLOWLIST: 'MCP_READ_TOKEN',
      },
    });

    assert.equal(profile.id, 'zcode');
    assert.equal(profile.displayName, 'ZCode');
    assert.equal(profile.adapterVersion, '0.99.0');
    assert.equal(profile.protocolVersion, 1);
    assert.equal(profile.executable, bridgeExecutable);
    assert.deepEqual(profile.args, ['server']);
    assert.equal(profile.env.HOME, home);
    assert.equal(profile.env.ZCODE_HOME, path.join(home, '.zcode'));
    assert.equal(profile.env.ZCODE_BIN, appBinary);
    assert.equal(profile.env.ZCODE_NODE, process.execPath);
    assert.equal(profile.env.ZCODE_ACP_MODE, 'plan');
    assert.equal(profile.env.ZCODE_ACP_REMOTE, '0');
    assert.equal(profile.env.ZCODE_DISALLOWED_TOOLS, 'Bash Edit Write Agent');
    assert.equal(profile.env.XDG_CONFIG_HOME, path.join(home, '.ai_secretary', 'agent-delegation', 'zcode', 'xdg'));
    assert.equal(profile.env.MCP_READ_TOKEN, 'selected-native-mcp-token');
    assert.equal(profile.env.UNRELATED_BACKEND_SECRET, undefined);
    assert.equal(profile.env.ZCODE_ACP_REMOTE_TOKEN, undefined);
    assert.equal(profile.authenticationMethodId, 'zcode-credentials');
    assert.equal(profile.nativeConfigMode, 'user');
    assert.deepEqual(profile.nativeCapabilities, ['mcp', 'skills']);
    const registry = new AcpAgentRegistry();
    registry.register(profile);
    assert.equal(registry.require('zcode').displayName, 'ZCode');
    const discovered = createZCodeProfile({
      homeDir: home,
      appBinary,
      env: { HOME: home, PATH: path.dirname(bridgeExecutable) },
    });
    assert.equal(discovered.executable, bridgeExecutable);
    assert.equal(discovered.adapterVersion, '0.116.5');
    assert.deepEqual(discovered.args, ['server']);
    assert.throws(() => createZCodeProfile({
      homeDir: home, appBinary, bridgeExecutable, bridgeVersion: 'invalid',
      env: { HOME: home, PATH: '/usr/bin' },
    }), /invalid version/);
    fs.rmSync(home, { recursive: true, force: true });
    assert.throws(() => createZCodeProfile({
      homeDir: home, appBinary, bridgeExecutable, bridgeVersion: '0.99.0',
      env: { ZCODE_HOME: 'relative/.zcode', PATH: '/usr/bin' },
    }), /must be absolute/);
    console.log('PASS: ZCode profile detects the installed ACP bridge, native ZCode home and read-only tool policy');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}
