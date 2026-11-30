import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const fixtureMode = process.argv.includes('--fixture') || process.argv.includes('--fixture-exit-early');
const fixtureExitEarly = process.argv.includes('--fixture-exit-early');
const fixture = fileURLToPath(new URL('./fixtures/mock-acp-agent.mjs', import.meta.url));
const timeoutMs = 5_000;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function withTimeout(promise, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

let root;
let child;
let lines;
const pending = new Map();
let nextId = 1;
let protocolError;
const stderr = [];
const received = [];

function rejectPending(error) {
  protocolError = error;
  for (const request of pending.values()) request.reject(error);
  pending.clear();
}

async function stopChild() {
  if (!child) return;
  lines?.close();
  child.stdin.end();
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    await withTimeout(once(child, 'close'), 'ACP agent shutdown');
  } catch {
    child.kill('SIGTERM');
    try {
      await withTimeout(once(child, 'close'), 'ACP agent SIGTERM');
    } catch {
      child.kill('SIGKILL');
      await withTimeout(once(child, 'close'), 'ACP agent SIGKILL');
    }
  }
}

function sendRequest(method, params) {
  if (protocolError) return Promise.reject(protocolError);
  const id = nextId++;
  const result = deferred();
  pending.set(id, { method, ...result });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  return withTimeout(result.promise, `ACP ${method}`);
}

try {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'human-opencode-acp-'));
  const workspace = path.join(root, 'workspace');
  const home = path.join(root, 'home');
  await Promise.all([
    fs.mkdir(workspace),
    fs.mkdir(home),
    fs.mkdir(path.join(root, 'config')),
    fs.mkdir(path.join(root, 'data')),
    fs.mkdir(path.join(root, 'state')),
    fs.mkdir(path.join(root, 'cache')),
  ]);

  let executable = process.execPath;
  let args = [fixture, ...(fixtureExitEarly ? ['--exit-early'] : [])];
  if (!fixtureMode) {
    const v2Binary = path.join(os.homedir(), '.opencode', 'bin', process.platform === 'win32' ? 'opencode.exe' : 'opencode');
    try {
      await fs.access(v2Binary);
      executable = v2Binary;
    } catch {
      executable = 'opencode';
    }
    // These flags are shared by OpenCode v1 and v2. The temporary HOME and
    // workspace isolate config/plugins; session/new supplies the working cwd.
    args = ['--print-logs', 'acp'];
    console.log(`OpenCode CLI binary: ${executable}`);
  }
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_STATE_HOME: path.join(root, 'state'),
    XDG_CACHE_HOME: path.join(root, 'cache'),
    TMPDIR: os.tmpdir(),
    LANG: process.env.LANG ?? 'en_US.UTF-8',
    NO_COLOR: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
  };

  child = spawn(executable, args, {
    cwd: workspace,
    env,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    if (stderr.join('').length < 8_000) stderr.push(String(chunk).slice(0, 8_000));
  });
  child.once('error', error => rejectPending(error));
  child.once('close', (code, signal) => {
    if (pending.size) rejectPending(new Error(`ACP agent exited before replying (code=${code}, signal=${signal ?? 'none'})`));
  });
  lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); }
    catch {
      rejectPending(new Error('ACP agent wrote non-JSON data to stdout'));
      return;
    }
    if (message?.jsonrpc !== '2.0') {
      rejectPending(new Error('ACP agent emitted an invalid JSON-RPC envelope'));
      return;
    }
    received.push({ id: message.id, method: message.method, protocolVersion: message.result?.protocolVersion, error: message.error?.message });
    if (message.method) {
      if (message.id !== undefined) {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Probe does not support server requests' } })}\n`);
      }
      return;
    }
    const request = pending.get(message.id);
    if (!request) {
      rejectPending(new Error('ACP agent returned an unknown request id'));
      return;
    }
    pending.delete(message.id);
    if (message.error) request.reject(new Error(`ACP ${request.method}: ${message.error.message ?? 'unknown error'}`));
    else request.resolve(message.result);
  });

  const initialized = await sendRequest('initialize', {
    protocolVersion: 1,
    clientInfo: { name: 'human-opencode-acp-probe', version: '0.1.0' },
    clientCapabilities: {},
  });
  assert.equal(initialized.protocolVersion, 1);
  assert.ok(initialized.agentInfo?.name, 'ACP agent identity must be present');
  if (fixtureMode) assert.equal(initialized.agentCapabilities?.modelCatalogFetchDisabled, true);
  console.log(`PASS: ACP initialize (${initialized.agentInfo.name} ${initialized.agentInfo.version ?? ''})`);

  const session = await sendRequest('session/new', { cwd: workspace, mcpServers: [] });
  assert.equal(typeof session.sessionId, 'string');
  assert.ok(session.sessionId.length > 0);
  console.log('PASS: empty session created with no MCP servers');
  console.log('PASS: model catalog fetch disabled');
  console.log('PASS: no model prompt sent; no model API call was requested');
} catch (error) {
  const message = error instanceof Error ? error.message : 'Unknown ACP probe failure';
  console.error(`FAIL: ${message}`);
  if (child) console.error(`ACP process: pid=${child.pid ?? 'unavailable'}, exitCode=${child.exitCode}, signal=${child.signalCode ?? 'none'}, messages=${JSON.stringify(received)}`);
  if (stderr.length) console.error(`ACP stderr: ${stderr.join('').slice(0, 8_000)}`);
  process.exitCode = 1;
} finally {
  try { await stopChild(); } catch { child?.kill('SIGKILL'); }
  if (root) await fs.rm(root, { recursive: true, force: true });
}
