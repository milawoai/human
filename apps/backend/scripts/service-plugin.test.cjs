const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const Database = require('better-sqlite3');
const { ToolProcesses } = require('../src/motor/motor-tool-runner/core/tool-processes');
const { validateService, serviceResources } = require('../src/motor/tool-config/tool-service');

const service = {
  onDemand: true,
  keepOpen: true,
  allowPromotion: true,
  dependency: 'python',
  entry: 'main.py',
  cwd: '.',
  args: ['--local'],
  shutdown: 'term',
  forbidForce: true,
};
const config = {
  id: 'demo',
  type: 'builtin',
  dependencies: [{ id: 'python' }],
  service,
  capabilities: [{ name: 'query', service: { onDemand: true, cancellable: true } }],
};

test('static contract rejects unsafe or inconsistent declarations, preserves legacy tools', () => {
  validateService(config);
  validateService({ capabilities: [] });
  for (const patch of [
    { entry: '../main' },
    { cwd: '/tmp' },
    { args: [1] },
    { shell: true },
    { dependency: 'missing' },
    { keepOpen: false },
    { onDemand: false },
    { forbidForce: 'false' },
  ]) {
    assert.throws(
      () => validateService({ ...config, service: { ...service, ...patch } }),
      /INVALID_SERVICE/,
    );
  }
  assert.throws(() => validateService({ ...config, service: undefined }), /INVALID_SERVICE/);
});

test('service instance stays exclusive even alongside explicit resources', () => {
  const gpu = [{ key: 'gpu' }];
  const expected = [...gpu, { key: 'instance:demo' }];
  assert.deepEqual(serviceResources(config, gpu), expected);
  assert.deepEqual(serviceResources(config, expected), expected);
  assert.equal(serviceResources({ id: 'demo' }, gpu), gpu);
});

test('managed process record survives close until group disappearance is verified', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const custody = new ToolProcesses(db, 'scope');
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 5000)'], {
    shell: false,
    detached: true,
    stdio: 'ignore',
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  const closed = once(child, 'close');
  const record = custody.trackManaged('demo', child);
  const count = () => db.prepare('SELECT count(*) FROM tool_runtime_processes').pluck().get();
  assert.equal(count(), 1);
  assert.equal(record.confirmGone(), false);
  assert.equal(record.signal('SIGTERM'), true);
  await closed;
  assert.equal(count(), 1);
  assert.equal(record.confirmGone(), true);
  assert.equal(count(), 0);
  assert.equal(record.signal('SIGTERM'), false);
});

test('a caller-supplied address cannot bypass managed acquisition', async () => {
  require('tsconfig-paths/register');
  const { ToolExecutor } = require('../src/motor/motor-tool-runner/core/tool-executor');
  const tool = { descriptor: config, status: 'ready', execute: assert.fail };
  const executor = new ToolExecutor({ get: () => tool }, {}, undefined, {
    processes: { reconcile() {} },
  });
  const result = await executor.executeCore(
    'demo',
    'query',
    {},
    {
      sessionId: 'test',
      service: { origin: 'http://127.0.0.1:1' },
    },
    {},
  );
  assert.equal(result.error.code, 'TOOL_NOT_READY');
});
