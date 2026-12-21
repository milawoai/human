import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Logger } from '@nestjs/common';
import { tmpdir } from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { setImmediate as turn } from 'node:timers/promises';
import Sqlite from 'better-sqlite3';
import { ToolRuntime } from '../src/motor/motor-tool-runner/core/tool-runtime';
import { ToolProcesses } from '../src/motor/motor-tool-runner/core/tool-processes';
import type { ToolDescriptor, ToolInstance } from '../src/motor/motor-tool-runner/core/tool-descriptor';
import { ToolRegistry } from '../src/motor/motor-tool-runner/core/tool-registry';
import { ToolExecutor } from '../src/motor/motor-tool-runner/core/tool-executor';
import { ToolAdapterService } from '../src/motor/motor-tool-runner/core/tool-adapter.service';
import { ToolHandler } from '../src/motor/motor-tool-runner/neural/tool-handler';
import { MotorToolRunnerService } from '../src/motor/motor-tool-runner/motor-tool-runner.service';
import { MotorResourcePool } from '../src/motor/resources/resource-pool.service';
import { ToolConfigService } from '../src/motor/tool-config/tool-config.service';
import { PluginResolver } from '../src/motor/motor-tool-runner/core/plugin-resolver';
import { registeredPlanToolsSource } from '../src/motor/jobs/plan/plan-tools';

Logger.overrideLogger(false);
const descriptor: ToolDescriptor = {
  id: 'fixture',
  name: 'fixture',
  type: 'builtin',
  version: '1',
  config: {},
  capabilities: [{ name: 'run', resources: [{ key: 'shared' }] }],
};
const instance = (): ToolInstance => ({
  descriptor,
  status: 'idle',
  execute: async () => ({ success: true }),
});
const host = (config?: ToolConfigService) => {
  const registry = new ToolRegistry(),
    pool = new MotorResourcePool();
  const gateway: any = {
    register() {},
    emit: async () => {},
    registerToolCapabilities() {},
    unregisterToolCapabilities() {},
  };
  const executor = new ToolExecutor(registry, gateway, pool);
  const handler = new ToolHandler(executor, registry);
  const runner = new MotorToolRunnerService(
    registry,
    executor,
    gateway,
    handler,
    { registerCommandHandler() {} } as any,
    { providerId: 'pi-coding-tools' } as any,
    { providerId: 'system-session-tools' } as any,
    config,
  );
  const command = (verb: string, payload = {}) =>
    runner.handleCommand({ topic: 'motor.tool.' + verb, payload: { toolId: 'fixture', ...payload } } as any, {
      transport: 'http',
      trustedHost: true,
    });
  return { runner, registry, pool, executor, handler, command };
};

for (const count of [100, 1000])
  test('1. cold catalog ' + count, async (t) => {
    const root = fs.mkdtempSync(path.join(tmpdir(), 'motor-cold-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'tools'));
    const template = require('../test-fixtures/jq-items-tool/config/jq-items.json');
    const tools = Array.from({ length: count }, (_, i) => {
      const id = 'sim-' + i,
        configFile = 'tools/' + id + '.json';
      fs.writeFileSync(path.join(root, configFile), JSON.stringify({ ...template, id, providerModule: id }));
      return { id, name: id, enabled: true, configFile };
    });
    fs.writeFileSync(
      path.join(root, 'index.json'),
      JSON.stringify({ version: '1.0', lastUpdated: 1, tools }),
    );
    const resolver = new PluginResolver([root]);
    const imports = t.mock.method(resolver, 'importModule', async () => {
      throw Error('unexpected import');
    });
    const cp = require('node:child_process');
    const probes = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync'].map((k) =>
      t.mock.method(cp, k, () => {
        throw Error('unexpected process');
      }),
    );
    const { runner, registry, handler, executor } = host(new ToolConfigService({ toolsDir: root, resolver }));
    const start = performance.now();
    await runner.onModuleInit();
    const startupMs = performance.now() - start;
    const rss = process.memoryUsage().rss;
    const sim = (id: string) => id.startsWith('sim-');
    assert.equal(registry.listDescriptors().filter((d) => sim(d.id)).length, count);
    assert.equal(handler.handleList({ detailed: true }).tools.filter((d) => sim(d.id)).length, count);
    assert.equal(executor.grants().filter((x) => sim(x.toolId)).length, count * 2);
    assert.equal(executor.directCatalog().filter((x) => sim(x.toolId)).length, count);
    assert.equal(registeredPlanToolsSource(registry, executor).filter((x) => sim(x.toolId)).length, count);
    const adapter = new ToolAdapterService(executor, registry);
    assert.equal(adapter.getAllTools().filter((x) => sim(x.name)).length, count * 2);
    executor.updateGrant({
      toolId: 'sim-0',
      capability: 'items.json',
      version: template.version,
      principal: 'agent',
      mode: 'deny',
    });
    assert(!adapter.getAllTools().some((x) => x.name === 'sim-0.items.json'));
    assert(!tools.some((x) => registry.loaded(x.id)));
    const processes = probes.reduce((n, p) => n + p.mock.callCount(), 0);
    console.log({ count, startupMs, rss, imports: imports.mock.callCount(), processes });
    assert.equal(imports.mock.callCount(), 0);
    assert.equal(processes, 0);
    await runner.onModuleDestroy();
    await executor.invocations.onModuleDestroy();
  });

test('6. one loader per tool, failure retry and unrelated execution', async () => {
  const { registry, executor, pool } = host();
  let loads = 0,
    open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const runtime = new ToolRuntime(
    descriptor,
    async () => {
      loads++;
      if (loads === 1) throw Error('retry');
      await gate;
      return instance();
    },
    pool,
  );
  await registry.register(runtime);
  await assert.rejects(runtime.use(async () => {}));
  const agent = (id: string) => executor.executeAgent('fixture', 'run', {}, { sessionId: id }, id);
  const calls = [agent('a'), agent('b'), executor.executeOwner('fixture', 'run', {}, { sessionId: 'u' })];
  await turn();
  assert.equal(loads, 2);
  const other = new ToolRuntime(descriptor, async () => instance(), pool);
  await other.use(async () => {});
  open();
  assert((await Promise.all(calls)).every((r) => r.success));
  assert.equal(loads, 2);
  await other.destroy();
  await registry.unregister('fixture');
});

test('7. renew at 299 seconds, extended by shared lease and waiter', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let destroyed = 0,
    created = 0;
  const pool = new MotorResourcePool();
  const tool = new ToolRuntime(
    descriptor,
    async () => {
      created++;
      return {
        ...instance(),
        destroy: async () => {
          destroyed++;
        },
      };
    },
    pool,
  );
  await tool.use(async () => {});
  t.mock.timers.tick(299000);
  await tool.use(async () => {});
  assert.equal(created, 1);
  t.mock.timers.tick(1001);
  assert.equal(destroyed, 0);
  const lease = pool.tryAcquireAll([{ key: 'shared' }], {
    class: 'background',
    ownerId: 'job',
    label: 'fixture',
  });
  assert(lease.ok);
  const waiting = pool.acquireInteractiveAll(
    [{ key: 'shared' }],
    { class: 'interactive', ownerId: 'u', label: 'wait' },
    { timeoutMs: 700000 },
  );
  t.mock.timers.tick(300001);
  assert.equal(destroyed, 0);
  pool.release(lease.leases[0]);
  const granted = await waiting;
  t.mock.timers.tick(300001);
  assert.equal(destroyed, 0);
  pool.release(granted[0]);
  t.mock.timers.tick(299999);
  assert.equal(destroyed, 0);
  t.mock.timers.tick(1);
  await turn();
  assert.equal(destroyed, 1);
  assert.equal(tool.status, 'unloaded');
});

test('8. resident event source pause survives reload', async (t) => {
  const { runner, command, registry, executor } = host();
  let starts = 0,
    stops = 0;
  const config = {
    catalog: () => [
      {
        descriptor: { ...descriptor, keepAlive: true, idleTtlMs: 1 },
        factory: async () => ({
          ...instance(),
          getEventSource: () => ({
            start: async () => {
              starts++;
            },
            stop: async () => {
              stops++;
            },
          }),
        }),
      },
    ],
  };
  Object.assign(runner, { toolConfigService: config });
  assert((await command('reload')).success);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(starts, 1);
  assert(registry.loaded('fixture'));
  assert((await command('stop')).success);
  assert.equal(stops, 1);
  assert(executor.invocations.processes.paused('fixture'));
  assert((await command('reload')).success);
  assert.equal(starts, 1);
  assert((await command('start')).success);
  assert.equal(starts, 2);
  await runner.onModuleDestroy();
});

test('9. shared stop requires confirmation; attached only disconnects', async () => {
  const { runner, command, executor, pool } = host();
  let detached = 0,
    signals = 0;
  const runtime = new ToolRuntime(
    {
      ...descriptor,
      capabilities: [{ name: 'run', job: { enabled: true, version: '1', cancellableInFlight: true } }],
    },
    async () => ({
      ...instance(),
      ownership: 'attached',
      disconnect: async () => {
        detached++;
      },
      destroy: async () => {
        signals++;
      },
      stop: async () => {
        signals++;
        return { success: true };
      },
      execute: async (_c, _p, { signal }) =>
        new Promise((resolve) =>
          signal!.addEventListener('abort', () => resolve({ success: false }), { once: true }),
        ),
    }),
    pool,
  );
  await runner.registerTool(runtime);
  const a = executor.executeOwner('fixture', 'run', {}, { sessionId: 'a' });
  const b = executor.executeOwner('fixture', 'run', {}, { sessionId: 'b' });
  await turn();
  const preview = await command('stop');
  assert(!preview.success);
  assert.equal((preview.data as any).data.calls.length, 2);
  assert((await command('stop', { mode: 'cancel', confirm: true })).success);
  assert((await Promise.all([a, b])).every((r) => !r.success));
  assert.equal(detached, 1);
  assert.equal(signals, 0);
  await runner.onModuleDestroy();
});

test('9. drain preserves current work and refuses new work', async () => {
  const { runner, command, executor, pool } = host();
  let complete!: () => void;
  const gate = new Promise<void>((resolve) => (complete = resolve));
  const runtime = new ToolRuntime(
    descriptor,
    async () => ({
      ...instance(),
      execute: async () => {
        await gate;
        return { success: true };
      },
    }),
    pool,
  );
  await runner.registerTool(runtime);
  const active = executor.executeOwner('fixture', 'run', {}, { sessionId: 'one' });
  await turn();
  const draining = command('stop', { mode: 'drain' });
  assert(!(await executor.executeOwner('fixture', 'run', {}, { sessionId: 'two' })).success);
  complete();
  assert((await active).success);
  assert((await draining).success);
  assert.equal(runtime.status, 'stopped');
  await runner.onModuleDestroy();
});

test('10. verified owned child, stale PID, missing identity and restart fencing', async () => {
  const db = new Sqlite(':memory:');
  const owned = new ToolProcesses(db, 'test');
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},5000)'], {
    detached: true,
    stdio: 'ignore',
  });
  assert(owned.track('real', child));
  assert(await owned.stop('real', child));
  const fake = Object.assign(new EventEmitter(), {
    pid: 22222,
    exitCode: null,
    signalCode: null,
    kill: () => assert.fail('unexpected signal'),
  });
  let probe: { pid: number; pgid: number; startTime: string } | undefined = {
    pid: fake.pid,
    pgid: 22222,
    startTime: 'old',
  };
  const custody = new ToolProcesses(db, 'test', () => probe);
  assert(custody.track('old', fake as any));
  probe = { ...probe, startTime: 'reused' };
  assert(!(await custody.stop('old', fake as any)));
  probe = { ...probe, startTime: 'old', pgid: 42 };
  assert(!(await custody.stop('old', fake as any)));
  probe = undefined;
  assert(!(await custody.stop('old', fake as any)));
  db.exec(
    "UPDATE tool_runtime_processes SET host='previous'; CREATE TABLE tool_invocations(invocation_id,tool_id, scope_key, state,error_code)",
  );
  const pool = new MotorResourcePool();
  custody.reconcile(pool);
  assert(pool.inspect('instance:old').fenced);
  assert.throws(() => custody.acknowledge('old', false));
  probe = { pid: fake.pid, pgid: 22222, startTime: 'old' };
  assert.throws(() => custody.acknowledge('old', true), /TOOL_BUSY/);
  probe = { ...probe, startTime: 'reused' };
  assert(!custody.acknowledge('old', true).fenced);
  db.close();
});
