import { createInterface } from 'node:readline';
import path from 'node:path';

const input = createInterface({ input: process.stdin });
const pendingPrompts = new Map();
const sessions = new Set();

if (process.argv.includes('--exit-early')) {
  process.stderr.write('fixture-private-error\n');
  process.exit(23);
}

if (process.argv.includes('--exit-127')) {
  process.stderr.write('fixture command not found: credential=sk-test-secret\n');
  process.exit(127);
}

function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
}

function error(id, code, message) {
  send({ id, error: { code, message } });
}

input.on('line', line => {
  let message;
  try { message = JSON.parse(line); }
  catch { process.stderr.write('fixture received malformed JSON-RPC input\n'); return; }

  if (message.method === 'initialize') {
    if (message.params?.protocolVersion !== 1) {
      error(message.id, -32602, 'ACP v1 is required');
      return;
    }
    const response = { id: message.id, result: {
      protocolVersion: 1,
      agentInfo: { name: 'human-acp-fixture', version: '0.1.0' },
      agentCapabilities: {
        loadSession: false,
        modelCatalogFetchDisabled: process.env.OPENCODE_DISABLE_MODELS_FETCH === '1',
      },
      authMethods: process.argv.includes('--auth-test')
        ? [{ id: 'fixture-credentials', name: 'Fixture credentials' }]
        : [],
    } };
    if (process.argv.includes('--delay-initialize')) setTimeout(() => send(response), 5_500);
    else send(response);
    return;
  }

  if (message.method === 'session/new') {
    if (process.argv.includes('--fail-session-new')) {
      error(message.id, -32000, `fixture startup failed at ${message.params?.cwd} with credential=sk-test-secret`);
      return;
    }
    if (!path.isAbsolute(message.params?.cwd) || !Array.isArray(message.params?.mcpServers)
      || message.params.mcpServers.length !== 0) {
      error(message.id, -32602, 'Expected an absolute empty temp workspace and no MCP servers');
      return;
    }
    sessions.add('fixture-session');
    send({ id: message.id, result: { sessionId: 'fixture-session', ...(process.env.MOCK_MODE ? { modes: { currentModeId: process.env.MOCK_MODE } } : {}) } });
    return;
  }

  if (message.method === 'authenticate') {
    if (!process.argv.includes('--auth-test') || message.params?.methodId !== 'fixture-credentials') {
      error(message.id, -32602, 'Unknown fixture authentication method');
      return;
    }
    send({ id: message.id, result: {} });
    return;
  }

  if (message.method === 'session/prompt') {
    if (!sessions.has(message.params?.sessionId)) {
      error(message.id, -32602, 'Unknown fixture session');
      return;
    }
    const text = message.params?.prompt?.[0]?.text;
    if (process.argv.includes('--permission-test')) {
      const requestId = `permission-${message.id}`;
      pendingPrompts.set(message.params.sessionId, message.id);
      send({ id: requestId, method: 'session/request_permission', params: {
        sessionId: message.params.sessionId,
        toolCall: { toolCallId: 'fixture-read', kind: 'read', title: 'Read fixture file',
          locations: [{ path: process.env.FIXTURE_PERMISSION_PATH ?? '/tmp/fixture.txt' }] },
        options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' }],
      } });
      return;
    }
    if (process.argv.includes('--cancel-test')) {
      pendingPrompts.set(message.params.sessionId, message.id);
      send({ method: 'session/update', params: {
        sessionId: message.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Starting fixture response.' } },
      } });
      return;
    }
    if (text === 'cancel-test') {
      pendingPrompts.set(message.params.sessionId, message.id);
      return;
    }
    send({ method: 'session/update', params: {
      sessionId: message.params.sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP probe passed.' } },
    } });
    send({ id: message.id, result: { stopReason: 'end_turn' } });
    return;
  }

  if (message.method === 'session/cancel') {
    const requestId = pendingPrompts.get(message.params?.sessionId);
    if (requestId !== undefined) {
      pendingPrompts.delete(message.params.sessionId);
      send({ id: requestId, result: { stopReason: 'cancelled' } });
    }
    return;
  }

  if (message.id?.toString().startsWith('permission-')) {
    const sessionId = 'fixture-session';
    const promptId = pendingPrompts.get(sessionId);
    pendingPrompts.delete(sessionId);
    if (promptId !== undefined) {
      if (message.result?.outcome?.outcome === 'selected') {
        send({ method: 'session/update', params: { sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP permission passed.' } } } });
        send({ id: promptId, result: { stopReason: 'end_turn' } });
      } else {
        send({ id: promptId, error: { code: -32000, message: 'Permission denied' } });
      }
    }
    return;
  }

  if (message.id !== undefined) error(message.id, -32601, `Unsupported method: ${message.method}`);
});
