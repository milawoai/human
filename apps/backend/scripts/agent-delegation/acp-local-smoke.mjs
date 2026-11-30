import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const fixture = fileURLToPath(new URL('./fixtures/mock-acp-agent.mjs', import.meta.url));
const timeoutMs = 5_000;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function withTimeout(promise, label, ms = timeoutMs) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

function safeErrorDetail(message, isolatedRoot) {
  return message
    .replaceAll(isolatedRoot || '\u0000', '<isolated-root>')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|api[_-]?key)[-_][A-Za-z0-9_-]{6,}/gi, '[redacted]')
    .replace(/\b(?:api[_-]?key|credential|token)\s*[:=]\s*\S+/gi, 'credential=[redacted]')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 400);
}

export function profileFor(profile, root, codexHome) {
  if (profile === 'opencode') {
    const binary = path.join(os.homedir(), '.opencode', 'bin', process.platform === 'win32' ? 'opencode.exe' : 'opencode');
    return {
      executable: binary,
      fallbackExecutable: 'opencode',
      args: ['--print-logs', 'acp'],
      env: { OPENCODE_DISABLE_MODELS_FETCH: '1' },
      configuredMode: 'model catalog fetch disabled',
    };
  }
  if (profile === 'codex') {
    if (codexHome !== undefined && !path.isAbsolute(codexHome)) {
      throw new Error('HUMAN_ACP_CODEX_HOME must be an absolute path');
    }
    const npxCli = path.resolve(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js');
    return {
      executable: process.execPath,
      args: [npxCli, '--yes', '@agentclientprotocol/codex-acp@2.12.1'],
      env: {
        CODEX_HOME: codexHome ?? path.join(root, 'codex-home'),
        INITIAL_AGENT_MODE: 'read-only',
        NO_BROWSER: '1',
        NPM_CONFIG_CACHE: process.env.NPM_CONFIG_CACHE ?? path.join(os.homedir(), '.npm'),
        PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`,
      },
      configuredMode: 'read-only initial mode configured',
    };
  }
  throw new Error('Unsupported ACP probe profile');
}

function signalProcessTree(child, signal) {
  if (child.pid && process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (error) {
      if (error?.code === 'ESRCH') return;
    }
  }
  try { child.kill(signal); } catch { /* already exited */ }
}

async function stopChild(child, closed) {
  child.stdin.end();
  try {
    await withTimeout(closed, 'ACP agent shutdown', 1_000);
  } catch {
    signalProcessTree(child, 'SIGTERM');
    try {
      await withTimeout(closed, 'ACP agent SIGTERM', 1_000);
    } catch {
      signalProcessTree(child, 'SIGKILL');
      await withTimeout(closed, 'ACP agent SIGKILL', 1_000);
    }
  }
}

export async function runLocalAcpSmoke(profile) {
  const requestTimeoutMs = profile === 'codex' ? 30_000 : timeoutMs;
  const fixtureMode = process.argv.includes('--fixture') || process.argv.includes('--fixture-exit-early')
    || process.argv.includes('--fixture-delay-initialize') || process.argv.includes('--fixture-fail-session-new');
  const fixtureExitEarly = process.argv.includes('--fixture-exit-early');
  let root;
  let child;
  let lines;
  let closed;
  const pending = new Map();
  const received = [];
  let nextId = 1;
  let protocolError;
  let stderrBytes = 0;

  function rejectPending(error) {
    protocolError = error;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  }

  function sendRequest(method, params) {
    if (protocolError) return Promise.reject(protocolError);
    const id = nextId++;
    const result = deferred();
    pending.set(id, { method, ...result });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return withTimeout(result.promise, `ACP ${method}`, requestTimeoutMs);
  }

  try {
    root = await fs.mkdtemp(path.join(os.tmpdir(), `human-${profile}-acp-`));
    const workspace = path.join(root, 'workspace');
    const home = path.join(root, 'home');
    await Promise.all([
      fs.mkdir(workspace),
      fs.mkdir(home),
      fs.mkdir(path.join(root, 'config')),
      fs.mkdir(path.join(root, 'data')),
      fs.mkdir(path.join(root, 'state')),
      fs.mkdir(path.join(root, 'cache')),
      fs.mkdir(path.join(root, 'codex-home')),
    ]);

    const configured = profileFor(profile, root, process.env.HUMAN_ACP_CODEX_HOME);
    let executable = configured.executable;
    let args = configured.args;
    if (fixtureMode) {
      executable = process.execPath;
      args = [
        fixture,
        ...(fixtureExitEarly ? ['--exit-early'] : []),
        ...(process.argv.includes('--fixture-delay-initialize') ? ['--delay-initialize'] : []),
        ...(process.argv.includes('--fixture-fail-session-new') ? ['--fail-session-new'] : []),
      ];
    } else if (profile === 'opencode') {
      try { await fs.access(executable); }
      catch { executable = configured.fallbackExecutable; }
      console.log(`OpenCode CLI binary: ${executable}`);
    } else {
      console.log(`Codex ACP package: ${configured.args[2]}`);
      console.log(`Codex login directory: ${process.env.HUMAN_ACP_CODEX_HOME ? 'explicit local directory' : 'isolated temporary directory'}`);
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
      ...configured.env,
      ...(fixtureMode ? { OPENCODE_DISABLE_MODELS_FETCH: '1' } : {}),
    };

    child = spawn(executable, args, {
      cwd: workspace,
      env,
      shell: false,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    closed = once(child, 'close');
    child.stderr.on('data', chunk => { stderrBytes += Buffer.byteLength(chunk); });
    child.once('error', error => rejectPending(new Error(`ACP process failed to start (${error.code ?? error.name})`)));
    child.once('close', (code, signal) => {
      if (pending.size) rejectPending(new Error(`ACP agent exited before replying (code=${code}, signal=${signal ?? 'none'})`));
    });

    lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      let message;
      try { message = JSON.parse(line); }
      catch { rejectPending(new Error('ACP agent wrote non-JSON data to stdout')); return; }
      if (message?.jsonrpc !== '2.0') { rejectPending(new Error('ACP agent emitted an invalid JSON-RPC envelope')); return; }
      received.push({ id: message.id, method: message.method, protocolVersion: message.result?.protocolVersion });
      if (message.method) {
        if (message.id !== undefined) {
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Probe does not support server requests' } })}\n`);
        }
        return;
      }
      const request = pending.get(message.id);
      if (!request) { rejectPending(new Error('ACP agent returned an unknown request id')); return; }
      pending.delete(message.id);
      if (message.error) {
        const detail = typeof message.error.message === 'string' ? `: ${message.error.message}` : '';
        request.reject(new Error(`ACP ${request.method} returned JSON-RPC error code ${message.error.code ?? 'unknown'}${detail}`));
      }
      else request.resolve(message.result);
    });

    const initialized = await sendRequest('initialize', {
      protocolVersion: 1,
      clientInfo: { name: `human-${profile}-acp-probe`, version: '0.1.0' },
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
    console.log(`PASS: ${configured.configuredMode}`);
    if (profile === 'codex') console.log('PASS: isolated package-manager runtime is available');
    console.log('PASS: no model prompt sent; no model API call was requested');
  } catch (error) {
    const message = safeErrorDetail(error instanceof Error ? error.message : 'Unknown ACP probe failure', root ?? '');
    console.error(`FAIL: ${message}`);
    if (child) console.error(`ACP process: pid=${child.pid ?? 'unavailable'}, exitCode=${child.exitCode}, signal=${child.signalCode ?? 'none'}, messages=${JSON.stringify(received)}`);
    if (stderrBytes) console.error(`ACP stderr captured and omitted (${stderrBytes} bytes)`);
    process.exitCode = 1;
  } finally {
    lines?.close();
    if (child) {
      try { await stopChild(child, closed); } catch { signalProcessTree(child, 'SIGKILL'); }
    }
    if (root) await fs.rm(root, { recursive: true, force: true });
  }
}
