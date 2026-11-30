import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import test from 'node:test';

const script = fileURLToPath(new URL('./opencode-acp-smoke.mjs', import.meta.url));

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

test('ACP probe reports a child that exits before initialize instead of timing out', () => {
  const result = spawnSync(process.execPath, [script, '--fixture-exit-early'], {
    cwd: path.dirname(script),
    encoding: 'utf8',
    timeout: 3_000,
  });

  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.match(result.stderr, /exited before replying/);
});
