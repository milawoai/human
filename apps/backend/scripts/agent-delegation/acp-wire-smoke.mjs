import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';

const fixture = fileURLToPath(new URL('./fixtures/mock-acp-agent.mjs', import.meta.url));
const rpcTimeoutMs = 3_000;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function within(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

const child = spawn(process.execPath, [fixture], {
  stdio: ['pipe', 'pipe', 'pipe'],
  shell: false,
  windowsHide: true,
});
const lines = createInterface({ input: child.stdout });
const pending = new Map();
const updates = [];
const firstUpdate = deferred();
const stderr = [];
let nextId = 1;
let protocolFailure;

child.stderr.setEncoding('utf8');
child.stderr.on('data', chunk => {
  if (stderr.join('').length < 2_000) stderr.push(String(chunk).slice(0, 2_000));
});
child.once('error', error => { protocolFailure = error; });
lines.on('line', line => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    protocolFailure = new Error('ACP server wrote non-JSON data to stdout');
    return;
  }
  if (!message || message.jsonrpc !== '2.0') {
    protocolFailure = new Error('ACP server emitted an invalid JSON-RPC envelope');
    return;
  }
  if (message.method === 'session/update') {
    updates.push(message.params);
    firstUpdate.resolve(message.params);
    return;
  }
  if (message.method && message.id !== undefined) {
    protocolFailure = new Error(`Unexpected ACP server request: ${message.method}`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Not supported by probe' } })}\n`);
    return;
  }
  if (message.id === undefined || !pending.has(message.id)) {
    protocolFailure = new Error('ACP server emitted a response with no matching request');
    return;
  }
  const request = pending.get(message.id);
  pending.delete(message.id);
  if (message.error) request.reject(new Error(`ACP ${request.method} failed: ${message.error.message ?? 'unknown error'}`));
  else request.resolve(message.result);
});

function request(method, params) {
  if (protocolFailure) return Promise.reject(protocolFailure);
  const id = nextId++;
  const completion = deferred();
  pending.set(id, { ...completion, method });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  return within(completion.promise, rpcTimeoutMs, `ACP ${method}`);
}

function notify(method, params) {
  if (protocolFailure) throw protocolFailure;
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
}

async function stopChild() {
  lines.close();
  child.stdin.end();
  if (child.exitCode !== null) return;
  try {
    await within(once(child, 'close'), 1_000, 'ACP fixture shutdown');
  } catch {
    child.kill('SIGTERM');
    try {
      await within(once(child, 'close'), 1_000, 'ACP fixture SIGTERM');
    } catch {
      child.kill('SIGKILL');
      await within(once(child, 'close'), 1_000, 'ACP fixture SIGKILL');
    }
  }
}

let workspace;
try {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'human-acp-wire-'));

  const initialized = await request('initialize', {
    protocolVersion: 1,
    clientInfo: { name: 'human-acp-wire-probe', version: '0.1.0' },
    clientCapabilities: {},
  });
  assert.equal(initialized.protocolVersion, 1);
  assert.equal(initialized.agentInfo?.name, 'human-acp-fixture');
  console.log('PASS: ACP v1 initialize and agent identity');

  const session = await request('session/new', { cwd: workspace, mcpServers: [] });
  assert.equal(session.sessionId, 'fixture-session');
  console.log('PASS: session/new uses an empty temporary workspace and no MCP servers');

  const promptResult = request('session/prompt', {
    sessionId: session.sessionId,
    prompt: [{ type: 'text', text: 'Reply with the fixture marker.' }],
  });
  const update = await within(firstUpdate.promise, rpcTimeoutMs, 'ACP session/update');
  assert.equal(update.sessionId, session.sessionId);
  assert.equal(update.update.sessionUpdate, 'agent_message_chunk');
  assert.equal(update.update.content.text, 'ACP probe passed.');
  assert.equal((await promptResult).stopReason, 'end_turn');
  console.log('PASS: session/update streaming and prompt completion');

  const cancelPrompt = request('session/prompt', {
    sessionId: session.sessionId,
    prompt: [{ type: 'text', text: 'cancel-test' }],
  });
  await new Promise(resolve => setTimeout(resolve, 25));
  notify('session/cancel', { sessionId: session.sessionId });
  assert.equal((await cancelPrompt).stopReason, 'cancelled');
  console.log('PASS: session/cancel settles an active prompt');

  assert.equal(protocolFailure, undefined);
  console.log('ACP wire smoke: ALL 4 GATES PASS (fixture only; no external Agent or model called)');
} catch (error) {
  const safeMessage = error instanceof Error ? error.message : 'Unknown ACP wire smoke failure';
  console.error(`FAIL: ${safeMessage}`);
  if (stderr.length) console.error('Fixture stderr was captured for diagnosis and omitted from this summary.');
  process.exitCode = 1;
} finally {
  try { await stopChild(); } catch { child.kill('SIGKILL'); }
  if (workspace) await fs.rm(workspace, { recursive: true, force: true });
}
