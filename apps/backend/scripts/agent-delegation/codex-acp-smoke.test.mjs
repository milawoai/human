import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { profileFor } from './acp-local-smoke.mjs';

const script = fileURLToPath(new URL('./codex-acp-smoke.mjs', import.meta.url));

test('Codex probe invokes npm with the active Node binary, not a HOME-dependent Volta shim', () => {
  const profile = profileFor('codex', '/tmp/codex-acp-test');
  assert.equal(profile.executable, process.execPath);
  assert.match(profile.args[0], /npm[/\\]bin[/\\]npx-cli\.js$/);
  assert.equal(profile.args[2], '@agentclientprotocol/codex-acp@2.12.1');
  assert.equal(profile.env.PATH.split(path.delimiter)[0], path.dirname(process.execPath));
  assert.equal(profile.env.NPM_CONFIG_CACHE, path.join(os.homedir(), '.npm'));
});

test('Codex probe reads an existing login directory only when explicitly supplied', () => {
  const isolated = profileFor('codex', '/tmp/codex-acp-test');
  const optedIn = profileFor('codex', '/tmp/codex-acp-test', '/Users/zhou/.codex');

  assert.equal(isolated.env.CODEX_HOME, '/tmp/codex-acp-test/codex-home');
  assert.equal(optedIn.env.CODEX_HOME, '/Users/zhou/.codex');
  assert.throws(() => profileFor('codex', '/tmp/codex-acp-test', 'relative/.codex'), /must be an absolute path/);
});

test('Codex ACP probe completes initialize and session/new without prompting a model', () => {
  const result = spawnSync(process.execPath, [script, '--fixture'], {
    cwd: path.dirname(script),
    encoding: 'utf8',
    timeout: 8_000,
  });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /PASS: ACP initialize/);
  assert.match(result.stdout, /PASS: empty session created/);
  assert.match(result.stdout, /read-only initial mode/);
  assert.match(result.stdout, /PASS: isolated package-manager runtime is available/);
  assert.match(result.stdout, /no model prompt sent/);
});

test('Codex ACP probe reports an early child exit without leaking captured stderr', () => {
  const result = spawnSync(process.execPath, [script, '--fixture-exit-early'], {
    cwd: path.dirname(script),
    encoding: 'utf8',
    timeout: 3_000,
  });

  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.match(result.stderr, /exited before replying/);
  assert.doesNotMatch(result.stderr, /fixture-private-error/);
  assert.match(result.stderr, /stderr captured and omitted/);
});

test('Codex ACP probe allows the slower package and app-server cold start', () => {
  const result = spawnSync(process.execPath, [script, '--fixture-delay-initialize'], {
    cwd: path.dirname(script),
    encoding: 'utf8',
    timeout: 8_000,
  });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /PASS: ACP initialize/);
});

test('Codex ACP probe reports a sanitized session error detail', () => {
  const result = spawnSync(process.execPath, [script, '--fixture-fail-session-new'], {
    cwd: path.dirname(script),
    encoding: 'utf8',
    timeout: 3_000,
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /fixture startup failed at <isolated-root>\/workspace with credential=\[redacted\]/);
  assert.doesNotMatch(result.stderr, /sk-test-secret/);
  assert.doesNotMatch(result.stderr, /human-codex-acp-/);
});

test('real-cancel mode cancels the active ACP prompt after streaming starts', () => {
  const result = spawnSync(process.execPath, [script, '--fixture', '--cancel-smoke'], {
    cwd: path.dirname(script),
    encoding: 'utf8',
    timeout: 8_000,
  });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /PASS: cancel request sent after assistant streaming began/);
  assert.match(result.stdout, /PASS: active ACP prompt settled as cancelled/);
  assert.match(result.stdout, /PASS: explicit cancel smoke mode/);
});
