const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const dns = require('node:dns/promises');
const { setTimeout: delay } = require('node:timers/promises');
const undici = require('undici');
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'video-mock-'));
const originalPath = process.env.PATH;
const pidFile = path.join(base, 'pid');
const trace = path.join(base, 'args');
const mock = path.join(base, 'yt-dlp');
fs.writeFileSync(
  mock,
  `#!${process.execPath}
const fs=require('node:fs');
const mode=process.env.MOCK_MODE;
if (mode==='proxy' && process.env.https_proxy!=='http://127.0.0.1:12345') process.exit(2);
fs.writeFileSync(${JSON.stringify(trace)} ,JSON.stringify(process.argv.slice(2)));
if(mode==='wait'||mode==='stubborn'){
  process.on('SIGTERM',()=>{fs.writeFileSync(${JSON.stringify(base + '/term')},'term');if(mode==='wait')setTimeout(()=>process.exit(0),120)});
  fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));
  setInterval(()=>{},500);
}else if(mode==='stderr')process.stderr.write('界'.repeat(23000));
else if(mode==='download-error'){
  process.stderr.write('ERROR: [youtube] abc: HTTP Error 403: Forbidden https://example.org/?sig=privateValue\\nCookie: secretValue');
  process.exitCode=1;
}
else if(mode.startsWith('download')){
  const dir=process.argv[process.argv.indexOf('--paths')+1];
  const out=dir+'/video.mp4';
  if(mode==='download-link')fs.symlinkSync(__filename,out);
  else if(mode!=='download-missing')fs.writeFileSync(out,'video');
  console.log(JSON.stringify(mode==='download-escape'?__filename:out));
}
else if(mode==='overflow')process.stdout.write('x'.repeat(2097153));
else if(mode==='bad')process.stdout.write('{');
else if(mode==='fail'){process.stderr.write('private diagnostics');process.exitCode=1;}
else if(mode==='big')console.log(JSON.stringify({title:'title',formats:'a'.repeat(100000)}));
else console.log(process.env.MOCK_JSON);
`,
  { mode: 0o755 },
);
const saved = { lookup: dns.lookup, fetch: undici.fetch };
const pkg = path.resolve(__dirname, '../../packages/human-tools/yt-dlp-tool');
const provider = require(pkg).create();
const tool = provider.createInstance({});
const valid = 'https://public.example/watch?q=one&v=2';
const cap = 'video.info';
const execute = (url = valid, signal) => tool.execute(cap, { url }, { signal });
let calls, answers, headers;
beforeEach(() => {
  process.env.PATH = base;
  process.env.MOCK_MODE = '';
  process.env.MOCK_JSON = JSON.stringify({ title: 'ok' });
  for (const file of [trace, pidFile, base + '/term']) fs.rmSync(file, { force: true });
  calls = [];
  answers = {};
  headers = [];
  dns.lookup = async (host, options) => {
    assert.deepEqual(options, { all: true });
    return (answers[host] ?? ['8.8.8.8']).map((address) => ({
      address,
      family: address.includes(':') ? 6 : 4,
    }));
  };
  undici.fetch = async (url, options) => {
    assert.equal(options.method, 'HEAD');
    assert.equal(options.redirect, 'manual');
    assert(options.signal instanceof AbortSignal);
    assert(options.dispatcher instanceof (process.env.MOCK_MODE === 'proxy' ? undici.ProxyAgent : undici.Agent));
    calls.push(url.href);
    const [status = 200, location] = headers.shift() ?? [];
    return { status, headers: new Headers(location ? { location } : {}) };
  };
});
after(() => {
  process.env.PATH = originalPath;
  dns.lookup = saved.lookup;
  undici.fetch = saved.fetch;
  fs.rmSync(base, { recursive: true, force: true });
});
test('template and packaged subprocess helper stay identical', () => {
  assert.deepEqual(
    fs.readFileSync(path.join(pkg, 'src/cli.ts')),
    fs.readFileSync(path.join(__dirname, 'template/src/cli.ts')),
  );
});
test('literal validation and execution both reject unsafe input without HEAD or spawn', async () => {
  for (const url of [
    '--help',
    'file:///etc/passwd',
    'ftp://public.example',
    'https://',
    'https://user:pwd@public.example',
    'https://@public.example',
    valid + '\n',
    valid + '\0',
    valid + 'x'.repeat(2048),
  ]) {
    assert.equal(tool.validate(cap, { url }), 'INVALID_URL');
    assert.equal((await execute(url)).error.code, 'INVALID_URL');
  }
  for (const host of [
    'localhost',
    'localhost.',
    'sub.localhost',
    'host.local',
    '0.0.0.0',
    '127.1',
    '127.5.4.3',
    '0x7f000001',
    '2130706433',
    '10.2.3.4',
    '172.16.1.1',
    '172.31.255.255',
    '192.168.1.2',
    '169.254.169.254',
    '100.64.0.1',
    '[::]',
    '[::1]',
    '[fc00::1]',
    '[fd12::2]',
    '[fe80::1]',
    '[::ffff:127.0.0.1]',
    '[::ffff:7f00:1]',
  ]) {
    const url = 'http://' + host + '/';
    assert.equal(tool.validate(cap, { url }), 'SSRF_BLOCKED', host);
    assert.equal((await execute(url)).error.code, 'SSRF_BLOCKED', host);
  }
  assert.equal(calls.length, 0);
  assert(!fs.existsSync(trace));
});
test('mixed DNS, private 302 and private second-hop DNS stop before spawn', async () => {
  answers['public.example'] = ['8.8.8.8', '::ffff:10.0.0.1'];
  assert.equal((await execute()).error.code, 'SSRF_BLOCKED');
  assert.equal(calls.length, 0);
  answers = { 'internal.example': ['192.168.0.2'] };
  for (const location of ['http://127.0.0.1/', '//internal.example']) {
    headers = [[302, location]];
    assert.equal((await execute()).error.code, 'SSRF_BLOCKED');
  }
  assert.equal(calls.length, 2);
  assert(!fs.existsSync(trace));
});
test('redirect limit is five, HEAD 405 tolerated, argv fixed and isolated', async () => {
  headers = Array(6).fill([301, '/again']);
  assert.equal((await execute()).error.code, 'SSRF_BLOCKED');
  assert.equal(calls.length, 6);
  assert(!fs.existsSync(trace));
  headers = [...Array(5).fill([302, '/next']), [405]];
  const result = await execute();
  assert.deepEqual(result.data, { title: 'ok', uploader: '未知作者', duration: 0, webpageUrl: valid });
  assert.deepEqual(JSON.parse(fs.readFileSync(trace)), [
    '--ignore-config',
    '--no-playlist',
    '--dump-single-json',
    '--skip-download',
    '--no-warnings',
    '--',
    valid,
  ]);
});
test('metadata fallback, truncation and DNS check on returned URL', async () => {
  answers['private.example'] = ['10.0.0.1'];
  for (const [key, index] of ['uploader', 'channel', 'creator', 'extractor_key'].map((k, i) => [k, i])) {
    process.env.MOCK_JSON = JSON.stringify({
      title: '🙂'.repeat(550),
      [key]: 'a'.repeat(210),
      duration: index ? 12.8 : null,
      webpage_url: 'https://private.example/x',
    });
    const { data } = await execute();
    assert.equal([...data.title].length, 500);
    assert.equal(data.uploader.length, 200);
    assert.equal(data.duration, index ? 13 : 0);
    assert.equal(data.webpageUrl, valid);
    assert(Buffer.byteLength(JSON.stringify(data)) < 65536);
  }
  process.env.MOCK_JSON = JSON.stringify({
    title: ' ok ',
    duration: -1,
    webpage_url: 'https://public.example/other',
  });
  assert.equal((await execute()).data.webpageUrl, 'https://public.example/other');
  for (const title of [undefined, null, '   ', 42]) {
    process.env.MOCK_JSON = JSON.stringify({ title });
    assert.equal((await execute()).error.code, 'UPSTREAM_METADATA_INCOMPLETE');
  }
});
test('independent byte limits, malformed JSON and safe errors', async () => {
  process.env.MOCK_MODE = 'big';
  assert((await execute()).success);
  for (const [mode, expected] of [
    ['overflow', 'OUTPUT_TOO_LARGE'],
    ['stderr', 'OUTPUT_TOO_LARGE'],
    ['bad', 'INVALID_OUTPUT'],
    ['fail', 'EXECUTION_ERROR'],
  ]) {
    process.env.MOCK_MODE = mode;
    const result = await execute();
    assert.equal(result.error.code, expected);
    assert(!JSON.stringify(result).includes('private diagnostics'));
  }
});
test('empty PATH produces actionable missing dependency', async () => {
  process.env.PATH = path.join(base, 'empty');
  const result = await execute();
  assert.equal(result.error.code, 'DEPENDENCY_MISSING');
  assert.match(result.error.message, /安装/);
  if (process.platform === 'darwin') assert.match(result.error.message, /brew install yt-dlp/);
});
for (const mode of ['wait', 'stubborn'])
  test('cancel waits for close: ' + mode, async () => {
    process.env.MOCK_MODE = mode;
    const abort = new AbortController();
    const result = execute(valid, abort.signal);
    for (let i = 0; i < 200 && !fs.existsSync(pidFile); i++) await delay(10);
    const pid = Number(fs.readFileSync(pidFile));
    const start = Date.now();
    abort.abort();
    assert.equal((await result).error.code, 'CANCELLED');
    assert(fs.existsSync(base + '/term'));
    assert(Date.now() - start >= (mode === 'wait' ? 100 : 1950));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  });
test('pre-abort and DNS cancellation never reach the executable', async () => {
  const abort = new AbortController();
  dns.lookup = async () => new Promise(() => {});
  const running = execute(valid, abort.signal);
  abort.abort();
  assert.equal((await running).error.code, 'CANCELLED');
  assert.equal((await execute(valid, abort.signal)).error.code, 'CANCELLED');
  assert.equal(calls.length, 0);
  assert(!fs.existsSync(trace));
});
test('single hop has a 5s deadline and only a public answer can be pinned', async (t) => {
  const originalTimeout = AbortSignal.timeout;
  const originalAgent = undici.Agent;
  let connect,
    msSeen = [];
  t.after(() => {
    AbortSignal.timeout = originalTimeout;
    undici.Agent = originalAgent;
  });
  undici.Agent = class extends originalAgent {
    constructor(options) {
      super(options);
      connect = options.connect;
    }
  };
  const deadline = new AbortController();
  AbortSignal.timeout = (ms) => {
    msSeen.push(ms);
    return ms === 5000 ? deadline.signal : originalTimeout(ms);
  };
  undici.fetch = async (url, { signal }) => {
    deadline.abort();
    signal.throwIfAborted();
  };
  assert.equal((await execute()).error.code, 'TOOL_TIMEOUT');
  assert.deepEqual(msSeen, [30000, 5000]);
  connect.lookup('public.example', { all: true }, (err, addresses) => {
    assert.equal(err, null);
    assert.deepEqual(addresses, [{ address: '8.8.8.8', family: 4 }]);
  });
  assert(!fs.existsSync(trace));
});

test('synthetic DNS requires a local system proxy and an exact approved HTTPS host on every hop', async (t) => {
  const system = require(path.join(pkg, 'dist/system-proxy'));
  const settings = '  HTTPSEnable : 1\n  HTTPSProxy : 127.0.0.1\n  HTTPSPort : 12345';
  assert.equal(system.localProxy(settings), 'http://127.0.0.1:12345');
  for (const bad of ['127.0.0.1.evil', '10.0.0.1', 'localhost'])
    assert.equal(system.localProxy(settings.replace('127.0.0.1', bad)), undefined);
  assert.equal(system.localProxy(settings.replace('12345', '65536')), undefined);
  assert.equal(system.localProxy(settings.replace('Enable : 1', 'Enable : 0')), undefined);
  const host = 'www.bilibili.com';
  const url = 'https://' + host + '/video/test';
  const fake = ['198.18.2.219', '2001:2::2a8'];
  answers[host] = fake;
  answers['www.bilibili.com.example'] = fake;
  t.mock.method(system, 'systemProxy', async () => undefined);
  assert.equal((await execute(url)).error.code, 'PROXY_REQUIRED');
  system.systemProxy.mock.mockImplementation(async () => system.localProxy(settings));
  for (const unsafe of ['http://' + host, 'https://' + host + ':444', 'https://198.18.2.219',
    'https://[2001:2::2a8]', 'https://www.bilibili.com.example']) {
    assert.equal((await execute(unsafe)).error.code, 'SSRF_BLOCKED');
  }
  answers[host] = [...fake, '10.0.0.1'];
  assert.equal((await execute(url)).error.code, 'SSRF_BLOCKED');
  assert.equal(calls.length, 0);
  answers[host] = fake;
  process.env.MOCK_MODE = 'proxy';
  headers.push([302, 'https://127.0.0.1/']);
  assert.equal((await execute(url)).error.code, 'SSRF_BLOCKED');
  assert(!fs.existsSync(trace));
  assert.equal((await execute(url)).success, true);
});

test('download publishes a single verified file and cleans temporary files', async () => {
  const outputDir = fs.realpathSync(base) + '/视频 folder';
  fs.mkdirSync(outputDir);
  const run = () => tool.execute('video.download', { url: valid, outputDir }, {});
  process.env.MOCK_MODE = 'download-error';
  const failed = await run();
  assert.match(failed.error.message, /退出码 1.*HTTP Error 403/);
  assert.doesNotMatch(failed.error.message, /privateValue|secretValue|example.org/);
  for (const mode of ['download-escape','download-link','download-missing']) {
    process.env.MOCK_MODE = mode;
    assert.equal((await run()).error.code, 'INVALID_OUTPUT');
    assert.deepEqual(fs.readdirSync(outputDir), []);
  }
  process.env.MOCK_MODE = 'download';
  const {data} = await run();
  assert.equal(path.dirname(data.filePath), outputDir);
  assert.equal(data.sizeBytes, 5);
  assert.equal(fs.readFileSync(data.filePath, 'utf8'), 'video');
  const args = JSON.parse(fs.readFileSync(trace, 'utf8'));
  assert(!args.includes('--skip-download'));
  assert(args.includes('after_move:%(filepath)j'));
  assert.deepEqual(args.slice(-2), ['--',valid]);
  assert.notEqual((await run()).data.filePath,data.filePath);
  assert.equal(fs.readdirSync(outputDir).length,2);
  assert.equal(tool.validate('video.download',{url:valid,outputDir:'relative'}),'INVALID_DOWNLOAD_DIR');
  assert.equal(tool.validate('video.download',{url:'http://localhost/',outputDir}),'SSRF_BLOCKED');
});
