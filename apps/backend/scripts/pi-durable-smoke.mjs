import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { AssistantEntry, createRegistry, defineExtension, defineTool, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';

const request = { type: 'input', content: 'Read the fixture and summarize it', requestId: 'fixture' };
const answer = 'fixture summarized';
const script = fileURLToPath(import.meta.url);

async function worker(mode, scenario, directory) {
  const faux = fauxProvider();
  const models = createModels();
  const registry = createRegistry();
  const shouldUseTool = !['model', 'graceful'].includes(scenario);
  models.setProvider(faux.provider);
  faux.setResponses(Array.from({ length: 3 }, () => async (transcript, options) => {
    appendFileSync(join(directory, 'model'), 'request\n');
    const result = transcript.messages.find(message => message.role === 'toolResult');
    if (mode === 'start' && (!shouldUseTool || result)) {
      process.send('checkpoint');
      await delay(60_000, undefined, { signal: options?.signal });
      throw new Error('Checkpoint timed out');
    }
    if (shouldUseTool && !result) return fauxAssistantMessage(fauxToolCall('fixture_read', {}), { stopReason: 'toolUse' });
    if (scenario === 'unsafe') assert.equal(result?.isError, true);
    else if (shouldUseTool) assert.match(JSON.stringify(result), /fixture content/);
    return fauxAssistantMessage(answer);
  }));
  registry.install(defineExtension({
    name: 'fixture',
    tools: [defineTool({
      name: 'fixture_read',
      description: 'Read a local fixture',
      parameters: { type: 'object', properties: {} },
      ...(scenario === 'safe' ? { replay: 'safe' } : {}),
      async execute(_args, api) {
        const key = await api.memo('read-key', crypto.randomUUID(), context);
        appendFileSync(join(directory, 'tool'), key + '\n');
        if (mode === 'start' && ['safe', 'unsafe'].includes(scenario)) {
          process.send('checkpoint');
          return new Promise(() => {});
        }
        return { output: [fauxText(readFileSync(join(directory, 'fixture'), 'utf8'))] };
      },
    })],
  }));
  const harness = await Harness.open(await openNodeSqliteStorage(join(directory, 'run.sqlite')),
    { models, registry, readOnly: mode === 'inspect' }, context);
  try {
    const model = faux.getModel();
    const root = await harness.root(context, mode === 'start'
      ? { agent: { model: { provider: model.provider, modelId: model.id } } }
      : undefined);
    if (mode !== 'start') {
      const id = readFileSync(join(directory, 'submission'), 'utf8');
      const submission = await harness.submission(Number(id), context);
      assert.ok(submission);
      if (mode === 'inspect') {
        const status = await submission.status(context);
        assert.notEqual(status.status, 'done');
        await delay(100);
        return;
      }
      harness.resume();
      const settled = await submission.wait(context);
      assert.equal(settled.status, 'done');
      const entry = await root.commit(tx => tx.entry(AssistantEntry, settled.answer), context);
      assert.match(JSON.stringify(entry), new RegExp(answer));
      return;
    }
    const submission = await root.submit(request, context);
    writeFileSync(join(directory, 'submission'), String(submission.id));
    process.send('submitted');
    if (scenario === 'graceful') {
      const [message] = await once(process, 'message');
      assert.equal(message, 'close');
    } else {
      await submission.wait(context);
      assert.fail('Expected process termination at checkpoint');
    }
  } finally {
    await harness.close(context);
  }
}

async function runWorker(mode, scenario, directory) {
  const child = fork(script, [mode, scenario, directory], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const messages = new Set();
  const completed = once(child, 'exit');
  child.on('message', message => messages.add(message));
  const timeout = setTimeout(() => child.kill('SIGKILL'), 12_000);
  try {
    if (mode === 'start') {
      while ((!messages.has('submitted') || !messages.has('checkpoint')) && child.exitCode === null && !child.signalCode) {
        await delay(10);
      }
      assert.ok(messages.has('submitted') && messages.has('checkpoint'), 'Child reached both checkpoints');
      if (scenario === 'graceful') child.send('close');
      else child.kill('SIGKILL');
    }
    assert.deepEqual(await completed, mode === 'start' && scenario !== 'graceful' ? [null, 'SIGKILL'] : [0, null]);
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    await completed;
  }
}

async function runScenario(scenario) {
  const directory = mkdtempSync(join(tmpdir(), 'human-pi-durable-'));
  const modelLog = join(directory, 'model');
  const toolLog = join(directory, 'tool');
  try {
    writeFileSync(join(directory, 'fixture'), 'fixture content');
    writeFileSync(toolLog, '');
    await runWorker('start', scenario, directory);
    if (scenario !== 'graceful') assert.ok(statSync(join(directory, 'run.sqlite-wal')).size > 0);
    const modelBefore = readFileSync(modelLog, 'utf8');
    const toolBefore = readFileSync(toolLog, 'utf8');
    const usedTool = ['committed', 'unsafe', 'safe'].includes(scenario);
    assert.equal(toolBefore.trim().split('\n').filter(Boolean).length, usedTool ? 1 : 0);
    await runWorker('inspect', scenario, directory);
    assert.equal(readFileSync(modelLog, 'utf8'), modelBefore);
    assert.equal(readFileSync(toolLog, 'utf8'), toolBefore);
    await runWorker('resume', scenario, directory);
    assert.equal(readFileSync(modelLog, 'utf8'), modelBefore + 'request\n');
    assert.equal(readFileSync(toolLog, 'utf8'), scenario === 'safe' ? toolBefore.repeat(2) : toolBefore);
    console.log('PASS:', scenario);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function checkMultipleConnections() {
  const directory = mkdtempSync(join(tmpdir(), 'human-pi-durable-'));
  const path = join(directory, 'run.sqlite');
  const options = { models: createModels(), registry: createRegistry() };
  try {
    const first = await Harness.open(await openNodeSqliteStorage(path), options, context);
    try {
      const second = await Harness.open(await openNodeSqliteStorage(path), options, context);
      try {
        const firstRoot = await first.root(context);
        const secondRoot = await second.root(context);
        assert.equal(firstRoot.id, secondRoot.id);
        console.log('PASS: upstream opens two writable Harness instances on the same file');
      } finally {
        await second.close(context);
      }
    } finally {
      await first.close(context);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const [mode, scenario, directory] = process.argv.slice(2);
if (mode) {
  await worker(mode, scenario, directory);
  process.disconnect();
} else {
  for (const name of ['model', 'committed', 'unsafe', 'safe', 'graceful']) await runScenario(name);
  await checkMultipleConnections();
}
