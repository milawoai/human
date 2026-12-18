const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '../..');
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-review-'));
const tools = path.join(base, 'tools');
const empty = path.join(base, 'bin');
fs.mkdirSync(empty);
function run(args, status) {
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    encoding: 'utf8',
    timeout: 15000,
    env: { ...process.env, HOME: base, PATH: empty, PORT: '0' },
  });
  assert.equal(result.status, status, result.stderr);
  return result;
}
const cli = (status, ...args) =>
  run(
    ['scripts/tool-plugin.mjs', ...args, '--tools-dir', tools, '--plugins-dir', path.join(base, 'plugins')],
    status,
  );
try {
  const rejection = JSON.parse(run(['scripts/tool-plugin/assess-a1.mjs'], 1).stdout);
  assert.equal(rejection.hash, 'af817d4c238380332baa31c4b8e04eb5e44860e46dd5b106631e5384a774beae');
  assert.equal(rejection.decision, '拒收');
  assert.equal(rejection.findings.length, 3);
  const bad = path.join(base, 'unsafe-package');
  fs.cpSync(path.join(__dirname, 'template'), bad, { recursive: true });
  const file = path.join(bad, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(file));
  pkg.scripts.postinstall = 'untrusted-script-not-present';
  fs.writeFileSync(file, JSON.stringify(pkg));
  assert.match(cli(1, 'preflight', bad, '--tool', 'example-cli').stderr, /LIFECYCLE_SCRIPT.*生命周期脚本/);
  console.log('A1 PASS', rejection.findings);
  cli(0, 'preflight', 'packages/human-tools/yt-dlp-tool', '--tool', 'yt-dlp');
  const entry = JSON.parse(
    cli(0, 'register', '@human/yt-dlp-tool', '--tool', 'yt-dlp', '--origin', 'bundled').stdout,
  );
  assert.equal(entry.enabled, false);
  const index = path.join(tools, 'index.json');
  const before = fs.readFileSync(index, 'utf8');
  const [check] = JSON.parse(cli(1, 'doctor', 'yt-dlp').stdout);
  assert.equal(check.status, 'missing');
  assert.match(check.message, /未找到程序/);
  if (process.platform === 'darwin') assert.equal(check.hintCommands.install, 'brew install yt-dlp');
  assert.match(cli(1, 'enable', 'yt-dlp').stderr, /DEPENDENCY_MISSING/);
  assert.equal(fs.readFileSync(index, 'utf8'), before);
  console.log('S3 isolated registration PASS', check.message, 'enable rejected; index unchanged');
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}
