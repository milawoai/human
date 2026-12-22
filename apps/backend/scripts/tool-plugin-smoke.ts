import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ToolConfigService } from '../src/motor/tool-config/tool-config.service';
import { checkToolDependencies } from '../src/motor/tool-config/tool-dependencies';
import { PluginResolver } from '../src/motor/motor-tool-runner/core/plugin-resolver';
import { ToolRegistry } from '../src/motor/motor-tool-runner/core/tool-registry';
import { ToolExecutor } from '../src/motor/motor-tool-runner/core/tool-executor';
import { MotorGateway } from '../src/motor/motor-tool-runner/neural/motor-gateway';
import { MotorToolRunnerService } from '../src/motor/motor-tool-runner/motor-tool-runner.service';
import { NeuralCoreService } from '../src/neural/neural-core/neural-core.service';
import { MotorResourcePool } from '../src/motor/resources/resource-pool.service';
import { NestFactory } from '@nestjs/core';
import { MotorToolRunnerModule } from '../src/motor/motor-tool-runner/motor-tool-runner.module';

async function verifyStandaloneMotor(home: string) {
  const previous = process.env.HOME;
  process.env.HOME = home;
  try {
    assert.equal(os.homedir(), home);
    const app = await NestFactory.createApplicationContext(MotorToolRunnerModule, {
      logger: false, abortOnError: false,
    });
    try {
      const config = app.get(ToolConfigService);
      const enabled = config.loadIndexStrict().tools.filter(t => t.enabled);
      assert(enabled.some(t => t.id === 'system-session-tools'));
      for (const tool of enabled) assert(app.get(ToolRegistry).has(tool.id), tool.id);
    } finally {
      await app.close();
    }
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  }
}

async function smoke(linked: boolean) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-'));
  const root = path.join(base, 'plugins/node_modules'),
    toolsDir = path.join(base, 'tools');
  const packageName = 'human-fixture-jq-items',
    toolId = 'jq-items';
  const pkg = path.join(root, packageName),
    index = path.join(toolsDir, 'index.json');
  const resolver = new PluginResolver([root]),
    svc = new ToolConfigService({ toolsDir, resolver });
  const register = () => svc.registerPackageTool({ packageName, toolId });
  try {
    fs.cpSync(path.resolve(__dirname, '../test-fixtures/jq-items-tool'), pkg, { recursive: true });
    assert.equal(resolver.resolveEntry('typescript', { origin: 'installed' }), null);
    assert.throws(() => resolver.resolveEntry('../foo'));
    assert.throws(() => resolver.resolvePackageFile(packageName, '../foo'));
    if (linked) {
      // Exercise registration, doctor, execution and CLI below through an npm-link style package.
      const source = path.join(base, 'workspace');
      fs.renameSync(pkg, source);
      fs.symlinkSync(source, pkg, 'dir');
      const installed = { origin: 'installed' as const, id: toolId };
      assert.equal(resolver.resolveEntry(packageName, installed), fs.realpathSync(path.join(source, 'index.cjs')));
      const next = path.join(base, 'rebuilt');
      fs.cpSync(source, next, { recursive: true });
      fs.unlinkSync(pkg);
      fs.symlinkSync(next, pkg, 'dir');
      assert.equal(resolver.packageDir(packageName, installed), fs.realpathSync(next));
      fs.symlinkSync(next, path.join(root, 'wrong-name'), 'dir');
      assert.throws(() => resolver.resolveEntry('wrong-name', installed), /INVALID_PACKAGE/);
      assert.throws(() => resolver.resolveEntry(packageName, {...installed, id:'wrong-id'}), /INVALID_CONFIG/);
      fs.mkdirSync(path.join(next, '.venv'));
      fs.symlinkSync(process.execPath, path.join(next, '.venv/python'));
      const entry = path.join(next, 'index.cjs');
      fs.renameSync(entry, entry + '.saved');
      fs.symlinkSync(__filename, entry);
      assert.throws(() => resolver.resolveEntry(packageName, installed), /PATH_ESCAPE/);
      fs.unlinkSync(entry);
      fs.renameSync(entry + '.saved', entry);
    }
    fs.symlinkSync(__filename, path.join(pkg, 'outside'));
    assert.throws(() => resolver.resolvePackageFile(packageName, 'outside'), /PATH_ESCAPE/);
    fs.unlinkSync(path.join(pkg, 'outside'));
    const manifest = path.join(pkg, 'package.json');
    const originalManifest = fs.readFileSync(manifest, 'utf8');
    fs.writeFileSync(
      manifest,
      JSON.stringify({ ...JSON.parse(originalManifest), scripts: { postinstall: 'echo unsafe' } }),
    );
    assert.throws(register, /LIFECYCLE_SCRIPT/);
    fs.writeFileSync(manifest, originalManifest);
    const detail = path.join(pkg, 'config/jq-items.json');
    const originalDetail = fs.readFileSync(detail, 'utf8');
    for (const healthCheck of [
      { type: 'command' },
      { type: 'http', command: 'mock' },
      { type: 'command', command: 'mock' },
    ]) {
      fs.writeFileSync(detail, JSON.stringify({ ...JSON.parse(originalDetail), healthCheck }));
      assert.throws(register, /INVALID_CONFIG/);
    }
    for (const invalid of [
      { enabled: 'true' },
      { version: 2 },
      { timeoutMs: -1 },
      { cancellableInFlight: 1 },
      { survivesHost: 'yes' },
    ]) {
      const config = JSON.parse(originalDetail);
      Object.assign(config.capabilities[1].job, invalid);
      fs.writeFileSync(detail, JSON.stringify(config));
      assert.throws(register, /INVALID_CONFIG/);
    }
    fs.writeFileSync(detail, originalDetail);
    const secret = path.join(pkg, 'unsafe.js');
    fs.writeFileSync(secret, 'const apiKey = "dummy"');
    assert.throws(register, /SECRET_LITERAL/);
    fs.unlinkSync(secret);
    const rename = fs.renameSync;
    try {
      fs.renameSync = (from, to) => {
        if (to === index) throw Error('MOCK_IO');
        rename(from, to);
      };
      assert.throws(register, /MOCK_IO/);
      assert(!fs.existsSync(path.join(toolsDir, 'tools/jq-items.json')));
    } finally {
      fs.renameSync = rename;
    }
    const cp = require('node:child_process'),
      original = cp.spawnSync;
    let calls = 0;
    cp.spawnSync = () => {
      calls++;
      throw Error('unexpected probe');
    };
    try {
      assert.equal(register().enabled, false);
      assert.equal(
        checkToolDependencies([{ kind: 'binary', id: 'unknown', command: 'jq', versionArgs: ['-v'] }])[0]
          .status,
        'unverified_probe',
      );
      assert.equal(calls, 0);
      for (const [probe, message] of [
        [{ error: { code: 'ETIMEDOUT' } }, /5 秒/],
        [{ status: 2 }, /退出码：2/],
        [{ status: 0, stdout: 'unknown' }, /识别版本号/],
      ] as const) {
        cp.spawnSync = () => probe;
        assert.match(svc.checkDependencies(toolId)[0].message, message);
        assert.throws(() => svc.setToolEnabled(toolId, true), /DEPENDENCY_CHECK_FAILED/);
      }
    } finally {
      cp.spawnSync = original;
    }
    assert.throws(register, /TOOL_ALREADY_REGISTERED/);
    assert.equal(svc.loadToolConfig('tools/jq-items.json')?.enabled, undefined);
    assert.throws(() => svc.unregisterTool('example-hello'), /CORE_TOOL_PROTECTED/);
    const saved = fs.readFileSync(index);
    for (const bad of ['{', '{"tools":[{}]}']) {
      fs.writeFileSync(index, bad);
      assert.throws(() => svc.setToolEnabled(toolId, true), /TOOL_INDEX_CORRUPTED/);
      assert.equal(fs.readFileSync(index, 'utf8'), bad);
    }
    fs.writeFileSync(index, saved);
    fs.writeFileSync(index + '.lock', 'held');
    assert.throws(() => svc.unregisterTool(toolId), /LOCKED/);
    fs.unlinkSync(index + '.lock');
    const env = process.env.PATH;
    try {
      process.env.PATH = root;
      const fake = path.join(root, 'jq');
      fs.mkdirSync(fake);
      assert.equal(svc.checkDependencies(toolId)[0].status, 'missing');
      process.env.PATH = [root, env].join(path.delimiter);
      assert.equal(svc.checkDependencies(toolId)[0].status, 'ok');
      process.env.PATH = root;
      fs.rmdirSync(fake);
      fs.writeFileSync(fake, 'not a binary', { mode: 0o755 });
      assert.equal(svc.checkDependencies(toolId)[0].status, 'rejected');
      fs.unlinkSync(fake);
      assert.throws(() => svc.setToolEnabled(toolId, true), /DEPENDENCY_MISSING/);
    } finally {
      process.env.PATH = env;
    }
    assert.equal(svc.loadIndexStrict().tools[0].enabled, false);
    const [check] = svc.checkDependencies(toolId);
    assert.ok(check.ok, JSON.stringify(check));
    const realpath = fs.realpathSync;
    let denied = false;
    try {
      fs.realpathSync = Object.assign(
        (file: fs.PathLike) => {
          if (file === '/var/tmp') {
            denied = true;
            throw Object.assign(Error('Mock permission denial'), { code: 'EPERM' });
          }
          return realpath(file);
        },
        { native: realpath.native },
      ) as typeof realpath;
      assert.equal(svc.checkDependencies(toolId)[0].status, 'ok');
      assert(denied);
    } finally {
      fs.realpathSync = realpath;
    }
    svc.setToolEnabled(toolId, true);
    const core = Object.assign(Object.create(NeuralCoreService.prototype), {
      capabilities: new Map(),
      actors: new Map(),
      logger: { log() {}, debug() {} },
    });
    const gateway = new MotorGateway(core, null!),
      registry = new ToolRegistry(),
      pool = new MotorResourcePool();
    const runner = new MotorToolRunnerService(
      registry,
      new ToolExecutor(registry, gateway, pool),
      gateway,
      null!,
      null!,
      null!,
      null!,
      svc,
    );
    const tool = await runner.loadSingleTool(toolId);
    await runner.registerTool({ status: 'idle', execute: tool.execute.bind(tool), descriptor: { ...tool.descriptor, id: 'other' } });
    assert.equal((await tool.execute('items.count', { items: [1, 2] }, {} as any)).data, 2);
    const inspect = pool.inspect.bind(pool);
    for (const flag of ['activeCount', 'drainingCount', 'fenced']) {
      pool.inspect = (key) => ({ ...inspect(key), [flag]: 1 });
      await assert.rejects(runner.unloadSingleTool(toolId), /TOOL_BUSY/);
      assert(core.capabilities.has('jq-items.items.count'));
    }
    pool.inspect = inspect;
    await runner.unloadSingleTool(toolId);
    assert(!Array.from(core.capabilities.keys()).some((k) => String(k).startsWith('jq-items.')));
    assert(core.capabilities.has('other.items.count'));
    await runner.unloadSingleTool('other');
    svc.setToolEnabled(toolId, false);
    svc.unregisterTool(toolId);
    assert.deepEqual(svc.loadIndexStrict().tools, []);
    assert(fs.existsSync(pkg));
    const cli = path.resolve(__dirname, '../../../scripts/tool-plugin.mjs');
    const run = (...args: string[]) =>
      new Promise<number | null>((resolve, reject) => {
        const child = cp.spawn(
          process.execPath,
          [cli, ...args, '--tools-dir', toolsDir, '--plugins-dir', root],
          { stdio: 'ignore', env: { ...process.env, HOME: base, PORT: '0' } },
        );
        child.once('error', reject);
        child.once('exit', resolve);
      });
    const attempt = () => run('register', packageName, '--tool', toolId);
    assert.deepEqual((await Promise.all([attempt(), attempt()])).sort(), [0, 1]);
    assert.equal(svc.loadIndexStrict().tools.length, 1);
    for (const action of ['doctor', 'enable', 'disable', 'remove'])
      assert.equal(await run(action, toolId), 0, action);
    assert.deepEqual(svc.loadIndexStrict().tools, []);
    await verifyStandaloneMotor(path.join(base, 'motor-home'));
    console.log('tool-plugin-smoke PASS', linked ? 'linked' : 'installed', check.detectedVersion);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}
smoke(false).then(() => smoke(true)).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
