const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { checkToolDependencies, checkToolDependenciesAsync } = require('../src/motor/tool-config/tool-dependencies');

test('runtime probes require the exact reviewed argument and respect excluded paths', async (t) => {
  const dir = fs.mkdtempSync(path.join(__dirname, '.probe-'));
  const original = process.env.PATH;
  t.after(() => {
    process.env.PATH = original;
    for (const file of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, file));
    fs.rmdirSync(dir);
  });
  process.env.PATH = dir;
  for (const command of ['python3', 'node']) {
    fs.symlinkSync(process.execPath, path.join(dir, command));
    const spec = { id: command, kind: 'binary', command, versionArgs: ['--version'] };
    for (const check of [checkToolDependencies, checkToolDependenciesAsync]) {
      const [ok] = await check([spec]);
      assert.equal(ok.status, 'ok');
      assert.equal(ok.detectedVersion, process.versions.node);
      assert.equal((await check([spec], [dir]))[0].status, 'rejected');
      assert.equal((await check([{ ...spec, minVersion: '9999' }]))[0].status, 'outdated');
      for (const versionArgs of [undefined, ['-c'], ['--version', 'extra']]) {
        assert.equal((await check([{ ...spec, versionArgs }]))[0].status, 'unverified_probe');
      }
    }
  }
});
