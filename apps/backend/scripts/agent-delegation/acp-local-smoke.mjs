import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { constants as fsConstants } from 'node:fs';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const fixture = fileURLToPath(new URL('./fixtures/mock-acp-agent.mjs', import.meta.url));
const claudeLauncher = fileURLToPath(new URL('./claude-acp-launcher.mjs', import.meta.url));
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
    .replaceAll(os.homedir(), '<home>')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|api[_-]?key)[-_][A-Za-z0-9_-]{6,}/gi, '[redacted]')
    .replace(/\b(?:api[_-]?key|credential|token)\s*[:=]\s*\S+/gi, 'credential=[redacted]')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 400);
}

export function profileFor(profile, root, credentialConfigDir, claudeCodeExecutable, opencodeUserHome) {
  if (profile === 'opencode') {
    if (opencodeUserHome !== undefined && !path.isAbsolute(opencodeUserHome)) {
      throw new Error('HUMAN_ACP_OPENCODE_HOME must be an absolute path');
    }
    const binary = path.join(os.homedir(), '.opencode', 'bin', process.platform === 'win32' ? 'opencode.exe' : 'opencode');
    return {
      executable: binary,
      fallbackExecutable: 'opencode',
      args: ['--print-logs', 'acp'],
      env: {
        OPENCODE_DISABLE_MODELS_FETCH: '1',
        ...(opencodeUserHome ? {
          HOME: opencodeUserHome,
          XDG_CONFIG_HOME: path.join(opencodeUserHome, '.config'),
          XDG_DATA_HOME: path.join(opencodeUserHome, '.local', 'share'),
          XDG_STATE_HOME: path.join(opencodeUserHome, '.local', 'state'),
          XDG_CACHE_HOME: path.join(opencodeUserHome, '.cache'),
        } : {}),
      },
      configuredMode: opencodeUserHome
        ? 'explicit user environment (configured MCP/skills/plugins may load)'
        : 'isolated temporary user environment',
    };
  }
  if (profile === 'codex') {
    if (credentialConfigDir !== undefined && !path.isAbsolute(credentialConfigDir)) {
      throw new Error('HUMAN_ACP_CODEX_HOME must be an absolute path');
    }
    const npxCli = path.resolve(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js');
    return {
      executable: process.execPath,
      args: [npxCli, '--yes', '@agentclientprotocol/codex-acp@2.12.1'],
      env: {
        CODEX_HOME: credentialConfigDir ?? path.join(root, 'codex-home'),
        INITIAL_AGENT_MODE: 'read-only',
        NO_BROWSER: '1',
        NPM_CONFIG_CACHE: process.env.NPM_CONFIG_CACHE ?? path.join(os.homedir(), '.npm'),
        PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`,
      },
      configuredMode: 'read-only initial mode configured',
    };
  }
  if (profile === 'claude') {
    if (credentialConfigDir !== undefined && !path.isAbsolute(credentialConfigDir)) {
      throw new Error('HUMAN_ACP_CLAUDE_CONFIG_DIR must be an absolute path');
    }
    if (claudeCodeExecutable !== undefined && !path.isAbsolute(claudeCodeExecutable)) {
      throw new Error('HUMAN_ACP_CLAUDE_EXECUTABLE must be an absolute path');
    }
    const npxCli = path.resolve(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js');
    return {
      executable: process.execPath,
      args: [
        npxCli,
        '--yes',
        '--package=@agentclientprotocol/claude-agent-acp@0.113.0',
        '--',
        process.execPath,
        claudeLauncher,
      ],
      env: {
        CLAUDE_CONFIG_DIR: credentialConfigDir ?? path.join(root, 'claude-config'),
        ...(credentialConfigDir ? { HOME: process.env.HUMAN_ACP_CLAUDE_HOME ?? os.homedir() } : {}),
        ...(claudeCodeExecutable ? { CLAUDE_CODE_EXECUTABLE: claudeCodeExecutable } : {}),
        NPM_CONFIG_CACHE: process.env.NPM_CONFIG_CACHE ?? path.join(os.homedir(), '.npm'),
        PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`,
      },
      configuredMode: credentialConfigDir ? 'explicit Claude config directory' : 'isolated Claude config directory',
    };
  }
  throw new Error('Unsupported ACP probe profile');
}

export async function resolveExecutableOnPath(name, searchPath = process.env.PATH ?? '') {
  const suffixes = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';')
    : [''];
  for (const directory of searchPath.split(path.delimiter).filter(Boolean)) {
    for (const suffix of suffixes) {
      const candidate = path.resolve(directory, `${name}${suffix}`);
      try {
        await fs.access(candidate, process.platform === 'win32' ? undefined : fsConstants.X_OK);
        return candidate;
      } catch { /* continue searching */ }
    }
  }
  return undefined;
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
  const requestTimeoutMs = profile === 'codex' || profile === 'claude' ? 30_000 : timeoutMs;
  const promptSmoke = process.argv.includes('--prompt-smoke');
  const cancelSmoke = process.argv.includes('--cancel-smoke');
  const capabilityInventory = process.argv.includes('--capability-inventory');
  const capabilitySmoke = process.argv.includes('--capability-smoke');
  const mcpSmoke = process.argv.includes('--mcp-smoke');
  const mcpStatusSmoke = process.argv.includes('--mcp-status-smoke');
  const fixtureMode = process.argv.includes('--fixture') || process.argv.includes('--fixture-exit-early')
    || process.argv.includes('--fixture-delay-initialize') || process.argv.includes('--fixture-fail-session-new')
    || process.argv.includes('--fixture-exit-127');
  const fixtureExitEarly = process.argv.includes('--fixture-exit-early');
  const fixtureExit127 = process.argv.includes('--fixture-exit-127');
  let root;
  let child;
  let lines;
  let closed;
  const pending = new Map();
  const received = [];
  const sessionUpdates = [];
  const firstAssistantChunk = deferred();
  let nextId = 1;
  let protocolError;
  let stderrBytes = 0;
  const stderrPreview = [];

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

  function sendNotification(method, params) {
    if (protocolError) throw protocolError;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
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
      fs.mkdir(path.join(root, 'claude-config')),
    ]);

    const userConfigDir = profile === 'claude'
      ? process.env.HUMAN_ACP_CLAUDE_CONFIG_DIR
      : profile === 'codex'
        ? process.env.HUMAN_ACP_CODEX_HOME
        : process.env.HUMAN_ACP_OPENCODE_HOME;
    const claudeCodeExecutable = profile === 'claude'
      ? process.env.HUMAN_ACP_CLAUDE_EXECUTABLE ?? await resolveExecutableOnPath('claude')
      : undefined;
    const configured = profileFor(profile, root, userConfigDir, claudeCodeExecutable, userConfigDir);
    let executable = configured.executable;
    let args = configured.args;
    if (fixtureMode) {
      executable = process.execPath;
      args = [
        fixture,
        ...(fixtureExitEarly ? ['--exit-early'] : []),
        ...(fixtureExit127 ? ['--exit-127'] : []),
        ...(process.argv.includes('--fixture-delay-initialize') ? ['--delay-initialize'] : []),
        ...(process.argv.includes('--fixture-fail-session-new') ? ['--fail-session-new'] : []),
        ...(cancelSmoke ? ['--cancel-test'] : []),
      ];
    } else if (profile === 'opencode') {
      try { await fs.access(executable); }
      catch { executable = configured.fallbackExecutable; }
      console.log(`OpenCode CLI binary: ${executable}`);
      console.log('OpenCode model catalog fetch: disabled');
      console.log(`OpenCode user environment: ${process.env.HUMAN_ACP_OPENCODE_HOME ? 'explicit local profile; configured MCP/skills/plugins may load' : 'isolated temporary profile'}`);
    } else if (profile === 'codex') {
      console.log(`Codex ACP package: ${configured.args[2]}`);
      console.log(`Codex login directory: ${process.env.HUMAN_ACP_CODEX_HOME ? 'explicit local directory; configured MCP/skills may load' : 'isolated temporary directory'}`);
    } else {
      console.log(`Claude ACP package: ${configured.args[2]}`);
      console.log(`Claude config directory: ${process.env.HUMAN_ACP_CLAUDE_CONFIG_DIR ? 'explicit local directory' : 'isolated temporary directory'}`);
      console.log(`Claude Code executable: ${claudeCodeExecutable ? 'explicit/resolved absolute path' : 'adapter SDK default'}`);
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
    child.stderr.on('data', chunk => {
      stderrBytes += Buffer.byteLength(chunk);
      const retained = stderrPreview.reduce((total, part) => total + part.length, 0);
      if (retained < 1_024) stderrPreview.push(Buffer.from(chunk).subarray(0, 1_024 - retained));
    });
    child.once('error', error => rejectPending(new Error(`ACP process failed to start (${error.code ?? error.name})`)));
    child.once('close', (code, signal) => {
      if (pending.size) {
        const detail = code === 127 && stderrPreview.length
          ? `; stderr detail: ${safeErrorDetail(Buffer.concat(stderrPreview).toString('utf8'), root ?? '')}`
          : '';
        rejectPending(new Error(`ACP agent exited before replying (code=${code}, signal=${signal ?? 'none'})${detail}`));
      }
    });
    console.log(`Started ACP process (pid=${child.pid ?? 'unavailable'}); waiting for initialize`);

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
        } else if (message.method === 'session/update' && message.params?.sessionId) {
          sessionUpdates.push(message.params.update);
          if (message.params.update?.sessionUpdate === 'agent_message_chunk') {
            firstAssistantChunk.resolve(message.params.sessionId);
          }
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

    console.log(`Waiting for ACP initialize response (timeout ${requestTimeoutMs}ms)`);
    const initialized = await sendRequest('initialize', {
      protocolVersion: 1,
      clientInfo: { name: `human-${profile}-acp-probe`, version: '0.1.0' },
      clientCapabilities: {},
    });
    assert.equal(initialized.protocolVersion, 1);
    assert.ok(initialized.agentInfo?.name, 'ACP agent identity must be present');
    if (fixtureMode) assert.equal(initialized.agentCapabilities?.modelCatalogFetchDisabled, true);
    console.log(`PASS: ACP initialize (${initialized.agentInfo.name} ${initialized.agentInfo.version ?? ''})`);

    console.log(promptSmoke
      ? 'Creating ACP session without an initial prompt'
      : 'Creating empty ACP session (no prompt)');
    const session = await sendRequest('session/new', { cwd: workspace, mcpServers: [] });
    assert.equal(typeof session.sessionId, 'string');
    assert.ok(session.sessionId.length > 0);
    console.log('PASS: empty session created with no MCP servers');
    if (profile === 'opencode') console.log('PASS: model catalog fetch disabled');
    if (capabilityInventory) {
      await new Promise(resolve => setTimeout(resolve, 500));
      const commands = [
        ...(Array.isArray(session.availableCommands) ? session.availableCommands : []),
        ...sessionUpdates
          .filter(update => update?.sessionUpdate === 'available_commands_update')
          .flatMap(update => Array.isArray(update.availableCommands) ? update.availableCommands : []),
      ];
      const commandNames = [...new Set(commands.map(command => command.name).filter(Boolean))];
      console.log(`ACP available command/skill names: ${commandNames.join(', ') || '(none reported)'}`);
      console.log(`ACP advertised session capabilities: ${Object.keys(initialized.agentCapabilities ?? {}).join(', ') || '(none)'}`);
      if (profile === 'claude') console.log(`Claude native user MCP config: ${process.env.HUMAN_ACP_CLAUDE_CONFIG_DIR ? 'HOME and CLAUDE_CONFIG_DIR explicitly selected; ~/.claude.json is in scope' : 'isolated profile'}`);
      console.log('PASS: capability inventory only; no prompt sent and no model request was made');
    }
    if (promptSmoke || cancelSmoke || capabilitySmoke || mcpSmoke || mcpStatusSmoke) {
      console.log(mcpStatusSmoke
        ? 'Requesting local /mcp status (no model prompt)'
        : cancelSmoke
        ? 'Sending a long no-tools prompt for cancellation'
        : 'Sending one fixed model prompt');
      const promptResultPromise = sendRequest('session/prompt', {
        sessionId: session.sessionId,
        prompt: [{
          type: 'text',
          text: cancelSmoke
            ? 'Do not use tools or access files. Begin a detailed 2000-word explanation of why clear documentation matters. Continue until cancelled.'
            : mcpStatusSmoke
              ? '/mcp'
              : mcpSmoke
              ? 'Use the configured Context7 MCP server only. Call its resolve-library-id tool for the Node.js documentation, then query-docs for path.join. Do not use local files, shell commands, or any other tools. If the Context7 MCP tools are unavailable, say so plainly.'
              : capabilitySmoke
              ? 'Use the /impeccable clarify Skill to suggest two concise, friendly alternatives to the error text "Something failed". Keep this text-only; do not edit files or run shell commands. Also use the configured Context7 MCP server to look up the official Node.js documentation for path.join and include one short fact from it. Do not use other tools.'
              : 'Reply with exactly ACP_READY. Do not use tools or access files.',
        }],
      });
      if (cancelSmoke) {
        const streamedSessionId = await withTimeout(firstAssistantChunk.promise, 'assistant stream before cancellation', requestTimeoutMs);
        assert.equal(streamedSessionId, session.sessionId);
        sendNotification('session/cancel', { sessionId: session.sessionId });
        console.log('PASS: cancel request sent after assistant streaming began');
        const cancelResult = await withTimeout(promptResultPromise, 'cancelled ACP prompt', 10_000);
        assert.equal(cancelResult.stopReason, 'cancelled');
        console.log('PASS: active ACP prompt settled as cancelled');
        console.log('PASS: explicit cancel smoke mode (one real model request may be billed)');
      } else {
        const promptResult = await promptResultPromise;
        const streamedText = sessionUpdates
          .filter(update => update?.sessionUpdate === 'agent_message_chunk')
          .map(update => update.content?.text ?? '')
          .join('');
        assert.equal(promptResult.stopReason, 'end_turn', 'ACP prompt must finish normally');
        assert.ok(streamedText.trim().length > 0, 'ACP agent must stream assistant text');
        if (mcpStatusSmoke) {
          assert.match(streamedText, /context7/i, 'Claude /mcp status must list the configured Context7 server');
          const context7Line = streamedText.split(/\r?\n/).find(line => /context7/i.test(line)) ?? '';
          const connectionState = /connected/i.test(context7Line) ? 'connected'
            : /needs? auth|authentication required/i.test(context7Line) ? 'needs-auth'
              : /failed|error|disabled/i.test(context7Line) ? 'unavailable'
                : 'listed; state not explicit';
          console.log(`PASS: Claude ACP /mcp lists native Context7 (${connectionState})`);
        }
        if (capabilitySmoke || mcpSmoke) {
          const toolTitles = sessionUpdates
            .filter(update => update?.sessionUpdate === 'tool_call')
            .map(update => update.title)
            .filter(value => typeof value === 'string');
          console.log(`Observed ACP tool calls: ${toolTitles.join(', ') || '(none reported)'}`);
          if (mcpSmoke) {
            assert.ok(toolTitles.some(title => /context7/i.test(title)), 'Claude must report a Context7 MCP tool call');
            console.log('PASS: Context7 MCP was invoked in the real Claude turn');
          }
          if (capabilitySmoke) {
            assert.match(streamedText, /something failed/i);
            console.log('PASS: selected Skill command and Context7 MCP were requested in one real Claude turn');
          }
        }
        console.log('PASS: prompt completed with streamed assistant text');
        if (!mcpStatusSmoke) console.log('PASS: explicit prompt smoke mode (one real model request may be billed)');
        else console.log('PASS: local /mcp command completed; no model request was requested');
      }
    }
    console.log(`PASS: ${configured.configuredMode}`);
    if (profile === 'codex') console.log('PASS: isolated package-manager runtime is available');
    if (!promptSmoke && !cancelSmoke && !capabilityInventory && !capabilitySmoke && !mcpSmoke && !mcpStatusSmoke) console.log('PASS: no model prompt sent; no model API call was requested');
  } catch (error) {
    const message = safeErrorDetail(error instanceof Error ? error.message : 'Unknown ACP probe failure', root ?? '');
    console.error(`FAIL: ${message}`);
    if (child) console.error(`ACP process: pid=${child.pid ?? 'unavailable'}, exitCode=${child.exitCode}, signal=${child.signalCode ?? 'none'}, messages=${JSON.stringify(received)}`);
    if (stderrBytes && child?.exitCode !== 127) {
      const diagnostic = Buffer.concat(stderrPreview).toString('utf8');
      if (/unknown option ['\"]--json['\"]/i.test(diagnostic)) {
        console.error(`Claude CLI compatibility: selected CLI rejects 'claude auth status --json'; the ACP adapter expects this command`);
      } else {
        console.error(`ACP stderr captured and omitted (${stderrBytes} bytes)`);
      }
    }
    process.exitCode = 1;
  } finally {
    lines?.close();
    if (child) {
      try { await stopChild(child, closed); } catch { signalProcessTree(child, 'SIGKILL'); }
    }
    if (root) await fs.rm(root, { recursive: true, force: true });
  }
}
