import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import test from 'node:test';
import { profileFor } from './acp-local-smoke.mjs';

const script = fileURLToPath(new URL('./opencode-acp-smoke.mjs', import.meta.url));

test('OpenCode probe defaults to isolated config and auth directories', () => {
  const profile = profileFor('opencode', '/tmp/opencode-acp-test');
  assert.equal(profile.env.OPENCODE_DISABLE_MODELS_FETCH, '1');
  assert.equal(profile.env.HOME, undefined);
  assert.equal(profile.configuredMode, 'isolated temporary user environment');
});

test('OpenCode probe can explicitly reuse the selected user environment', () => {
  const profile = profileFor('opencode', '/tmp/opencode-acp-test', undefined, undefined, '/Users/zhou');
  assert.equal(profile.env.HOME, '/Users/zhou');
  assert.equal(profile.env.XDG_CONFIG_HOME, '/Users/zhou/.config');
  assert.equal(profile.env.XDG_DATA_HOME, '/Users/zhou/.local/share');
  assert.equal(profile.env.XDG_STATE_HOME, '/Users/zhou/.local/state');
  assert.equal(profile.env.XDG_CACHE_HOME, '/Users/zhou/.cache');
  assert.match(profile.configuredMode, /explicit user environment/);
  assert.throws(() => profileFor('opencode', '/tmp/opencode-acp-test', undefined, undefined, 'relative/path'), /must be an absolute path/);
});

test('OpenCode ACP probe completes initialize and session/new without prompting a model', () => {
  const result = spawnSync(process.execPath, [script, '--fixture'], {
    cwd: path.dirname(script),
    encoding: 'utf8',
    timeout: 8_000,
  });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /PASS: ACP initialize/);
  assert.match(result.stdout, /PASS: empty session created/);
  assert.match(result.stdout, /no model prompt sent/);
  assert.match(result.stdout, /model catalog fetch disabled/);
});

test('OpenCode real-prompt mode is explicit and checks streamed assistant text', () => {
  const result = spawnSync(process.execPath, [script, '--fixture', '--prompt-smoke'], {
    cwd: path.dirname(script),
    encoding: 'utf8',
    timeout: 8_000,
  });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /PASS: prompt completed with streamed assistant text/);
  assert.match(result.stdout, /PASS: explicit prompt smoke mode/);
});

test('ACP probe reports a child that exits before initialize instead of timing out', () => {
  const result = spawnSync(process.execPath, [script, '--fixture-exit-early'], {
    cwd: path.dirname(script),
    encoding: 'utf8',
    timeout: 3_000,
  });

  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.match(result.stderr, /exited before replying/);
});
