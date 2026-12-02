import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { profileFor, resolveExecutableOnPath } from './acp-local-smoke.mjs';

const script = fileURLToPath(new URL('./claude-acp-smoke.mjs', import.meta.url));
const launcher = fileURLToPath(new URL('./claude-acp-launcher.mjs', import.meta.url));

test('Claude probe invokes the pinned official ACP adapter with the active Node runtime', () => {
  const profile = profileFor('claude', '/tmp/claude-acp-test');

  assert.equal(profile.executable, process.execPath);
  assert.match(profile.args[0], /npm[/\\]bin[/\\]npx-cli\.js$/);
  assert.equal(profile.args[2], '--package=@agentclientprotocol/claude-agent-acp@0.113.0');
  assert.equal(profile.args[4], process.execPath);
  assert.match(profile.args[5], /claude-acp-launcher\.mjs$/);
  assert.equal(profile.env.CLAUDE_CONFIG_DIR, '/tmp/claude-acp-test/claude-config');
  assert.equal(profile.configuredMode, 'isolated Claude config directory');
});

test('Claude probe reads a user config directory only when explicitly supplied', () => {
  const isolated = profileFor('claude', '/tmp/claude-acp-test');
  const optedIn = profileFor('claude', '/tmp/claude-acp-test', '/Users/zhou/.claude');

  assert.equal(isolated.env.CLAUDE_CONFIG_DIR, '/tmp/claude-acp-test/claude-config');
  assert.equal(optedIn.env.CLAUDE_CONFIG_DIR, '/Users/zhou/.claude');
  assert.equal(optedIn.configuredMode, 'explicit Claude config directory');
  assert.throws(() => profileFor('claude', '/tmp/claude-acp-test', 'relative/.claude'), /must be an absolute path/);
});

test('Claude ACP adapter receives the selected Claude Code executable as an absolute path', () => {
  const profile = profileFor('claude', '/tmp/claude-acp-test', undefined, '/Users/zhou/.volta/bin/claude');

  assert.equal(profile.env.CLAUDE_CODE_EXECUTABLE, '/Users/zhou/.volta/bin/claude');
  assert.throws(() => profileFor('claude', '/tmp/claude-acp-test', undefined, 'claude'), /must be an absolute path/);
});

test('Claude probe resolves only executable files from the supplied PATH', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-path-probe-'));
  const bin = path.join(root, 'bin');
  await fs.mkdir(bin);
  const executable = path.join(bin, 'claude');
  await fs.writeFile(executable, '#!/bin/sh\nexit 0\n');
  await fs.chmod(executable, 0o755);

  try {
    assert.equal(await resolveExecutableOnPath('claude', `${path.join(root, 'missing')}${path.delimiter}${bin}`), executable);
    assert.equal(await resolveExecutableOnPath('claude', path.join(root, 'missing')), undefined);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Claude launcher resolves the pinned adapter directly without a node_modules/.bin shim', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-acp-cache-'));
  const packageRoot = path.join(root, '_npx', 'fixture', 'node_modules', '@agentclientprotocol', 'claude-agent-acp');
  const entry = path.join(packageRoot, 'dist', 'index.js');
  await fs.mkdir(path.dirname(entry), { recursive: true });
  await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
    name: '@agentclientprotocol/claude-agent-acp',
    version: '0.113.0',
  }));
  await fs.writeFile(entry, 'process.stdin.pipe(process.stdout);\n');

  try {
    const result = spawnSync(process.execPath, [launcher], {
      env: { ...process.env, NPM_CONFIG_CACHE: root },
      input: 'wire-probe\n',
      encoding: 'utf8',
      timeout: 3_000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(result.stdout, 'wire-probe\n');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Claude ACP probe completes initialize and session/new without prompting a model', () => {
  const result = spawnSync(process.execPath, [script, '--fixture'], {
    cwd: path.dirname(script),
    encoding: 'utf8',
    timeout: 8_000,
  });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /PASS: ACP initialize/);
  assert.match(result.stdout, /PASS: empty session created/);
  assert.match(result.stdout, /Waiting for ACP initialize/);
  assert.match(result.stdout, /Creating empty ACP session/);
  assert.match(result.stdout, /isolated Claude config directory/);
  assert.match(result.stdout, /no model prompt sent/);
});

test('real-prompt mode is explicit and verifies streamed assistant output', () => {
  const result = spawnSync(process.execPath, [script, '--fixture', '--prompt-smoke'], {
    cwd: path.dirname(script),
    encoding: 'utf8',
    timeout: 8_000,
  });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /PASS: prompt completed with streamed assistant text/);
  assert.match(result.stdout, /PASS: explicit prompt smoke mode/);
  assert.match(result.stdout, /Creating ACP session without an initial prompt/);
  assert.match(result.stdout, /Sending one fixed model prompt/);
  assert.doesNotMatch(result.stdout, /Creating empty ACP session \(no prompt\)/);
});

test('Claude probe uses the home directory npm cache without changing the active runtime', () => {
  const profile = profileFor('claude', '/tmp/claude-acp-test');
  assert.equal(profile.env.NPM_CONFIG_CACHE, path.join(os.homedir(), '.npm'));
});

test('Claude probe shows sanitized exit-127 stderr to diagnose command launch failures', () => {
  const result = spawnSync(process.execPath, [script, '--fixture-exit-127'], {
    cwd: path.dirname(script),
    encoding: 'utf8',
    timeout: 3_000,
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /stderr detail: fixture command not found: credential=\[redacted\]/);
  assert.doesNotMatch(result.stderr, /sk-test-secret/);
});
