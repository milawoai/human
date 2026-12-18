import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { systemProxy } from './system-proxy';
import { Agent, ProxyAgent, fetch } from 'undici';
import { Failure } from './cli';

const synthetic = new BlockList();
synthetic.addSubnet('198.18.0.0', 15);
synthetic.addSubnet('2001:2::', 48, 'ipv6');
const videoHosts = new Set(['www.youtube.com', 'youtube.com', 'youtu.be', 'www.bilibili.com', 'bilibili.com', 'b23.tv']);

const restricted = new BlockList();
for (const cidr of [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/3',
]) {
  const [address, bits] = cidr.split('/');
  restricted.addSubnet(address, Number(bits));
}
// Only global IPv6 unicast. This excludes mapped IPv4, loopback, ULA and link-local.
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
restricted.addSubnet('2001:2::', 48, 'ipv6');
restricted.addSubnet('2001::', 32, 'ipv6');
restricted.addSubnet('2001:db8::', 32, 'ipv6');
restricted.addSubnet('2002::', 16, 'ipv6');

function blocked(): never {
  throw new Failure('SSRF_BLOCKED', '仅支持公开 http/https 链接，禁止访问本机或内网地址');
}
function checkAddress(ip: string) {
  const family = isIP(ip);
  if (
    family === 4
      ? restricted.check(ip)
      : family !== 6 || !globalV6.check(ip, 'ipv6') || restricted.check(ip, 'ipv6')
  )
    blocked();
}
const hostOf = (url: URL) => url.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
const unsafe = /[\p{Cc}\\]/u;
export function validate(value: unknown): URL {
  const invalid = new Failure('INVALID_URL', '请输入不含凭据的公开 http/https 链接');
  if (
    typeof value !== 'string' ||
    value.length > 2048 ||
    value.trim() !== value ||
    unsafe.test(value) ||
    !/^https?:\/\/[^/]/i.test(value)
  )
    throw invalid;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid;
  }
  if (url.href.length > 2048 || url.username || url.password || value.split('/')[2].includes('@'))
    throw invalid;
  const host = hostOf(url);
  if (!host || /(^|\.)(local|localhost)$/.test(host)) blocked();
  if (isIP(host)) checkAddress(host);
  return url;
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}

async function resolvePublic(url: URL, signal: AbortSignal) {
  signal.throwIfAborted();
  const addresses = await abortable(lookup(hostOf(url), { all: true }), signal);
  if (!addresses.length) blocked();
  // Never dial a synthetic address. CONNECT by audited name via a system
  // proxy only when the entire DNS answer is synthetic. Reject mixed answers.
  if (url.protocol === 'https:' && !url.port && videoHosts.has(url.hostname) &&
      addresses.every(({ address, family }) => synthetic.check(address, family === 6 ? 'ipv6' : 'ipv4'))) {
    const proxy = await systemProxy(signal);
    if (!proxy) throw new Failure('PROXY_REQUIRED', '虚拟 DNS 地址需要受信任的本机 HTTPS 代理');
    return { addresses, proxy };
  }
  for (const entry of addresses) checkAddress(entry.address);
  return { addresses, proxy: undefined };
}

export async function inspectRedirects(original: URL, parent: AbortSignal) {
  let current = original;
  let originalProxy: string | undefined;
  for (let hop = 0; hop <= 5; hop++) {
    const signal = AbortSignal.any([parent, AbortSignal.timeout(5000)]);
    try {
      const { addresses, proxy } = await resolvePublic(current, signal);
      if (hop === 0) originalProxy = proxy;
      // The CLI starts at the original URL and follows redirects itself.
      if (proxy !== originalProxy || (proxy && !videoHosts.has(current.hostname))) blocked();
      // Preserve hostname, TLS verification and SNI, without a second DNS query for HEAD.
      const dispatcher = proxy ? new ProxyAgent(proxy) : new Agent({
        connect: {
          lookup(_host, options, callback) {
            if (options.all) callback(null, addresses);
            else callback(null, addresses[0].address, addresses[0].family);
          },
        },
      });
      try {
        const response = await fetch(current, { method: 'HEAD', redirect: 'manual', signal, dispatcher });
        if (
          response.status === 405 ||
          response.status < 300 ||
          response.status >= 400 ||
          response.status === 304
        )
          return originalProxy;
        const location = response.headers.get('location');
        if (!location || hop === 5 || unsafe.test(location)) blocked();
        current = validate(new URL(location, current).href);
      } finally {
        await dispatcher.destroy();
      }
    } catch (error) {
      if (parent.aborted) throw parent.reason;
      if (signal.aborted) throw new Failure('TOOL_TIMEOUT', '链接检查超时');
      if (error instanceof Failure) throw error;
      throw new Failure('URL_CHECK_FAILED', '无法核验链接');
    }
  }
}

export async function publicResultUrl(value: unknown, original: URL, signal: AbortSignal) {
  try {
    const url = validate(value);
    if (url.href !== original.href)
      await resolvePublic(url, AbortSignal.any([signal, AbortSignal.timeout(5000)]));
    return url.href;
  } catch {
    signal.throwIfAborted();
    return original.href;
  }
}
