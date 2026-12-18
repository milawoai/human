import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

// Accept only a local, explicitly enabled system HTTPS proxy. Never use a URL
// or proxy address supplied by the caller, a redirect or plugin configuration.
export function localProxy(settings: string): string | undefined {
  const value = (key: string) => settings.match(new RegExp('^[ \\t]*' + key + '[ \\t]*:[ \\t]*(\\S+)[ \\t]*$', 'm'))?.[1];
  if (value('HTTPSEnable') !== '1' || value('HTTPSProxy') !== '127.0.0.1') return;
  const port = value('HTTPSPort');
  if (port && /^[1-9]\d{0,4}$/.test(port) && Number(port) <= 65535) return 'http://127.0.0.1:' + port;
}

export async function systemProxy(signal: AbortSignal) {
  if (process.platform !== 'darwin') return;
  try {
    const { stdout } = await promisify(execFile)('/usr/sbin/scutil', ['--proxy'], {
      signal, timeout: 1000, maxBuffer: 32768, shell: false,
    });
    return localProxy(stdout);
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}
