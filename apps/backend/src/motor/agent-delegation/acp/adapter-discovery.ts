import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type AdapterName = 'codex-acp' | 'claude-agent-acp';

/** Use local packages only. Never install software during backend startup. */
export function discoverAdapter(name: AdapterName, env: NodeJS.ProcessEnv) {
  const packageName = '@agentclientprotocol/' + name;
  function inspect(dir: string) {
    try {
      const metadata = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      const entry = path.join(dir, 'dist/index.js');
      if (metadata.name !== packageName || typeof metadata.version !== 'string'
        || !/^\d+\.\d+\.\d+$/.test(metadata.version) || !fs.statSync(entry).isFile()) return;
      fs.accessSync(entry, fsConstants.R_OK);
      return { entry, version: metadata.version as string, modified: fs.statSync(dir).mtimeMs };
    } catch { return undefined; }
  }

  try {
    const installed = inspect(path.dirname(require.resolve(packageName + '/package.json')));
    if (installed) return installed;
  } catch { /* optional dependency */ }
  const bin = resolveExecutableOnPath(name, env.PATH ?? '');
  if (bin) {
    const installed = inspect(path.dirname(path.dirname(fs.realpathSync(bin))));
    if (installed) return installed;
  }
  const cache = env.NPM_CONFIG_CACHE ?? path.join(os.homedir(), '.npm');
  if (!path.isAbsolute(cache)) throw new Error('NPM_CONFIG_CACHE must be absolute');
  const root = path.join(cache, '_npx');
  const dirs = fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }) : [];
  const matches = dirs.filter(dir => dir.isDirectory())
    .flatMap(dir => inspect(path.join(root, dir.name, 'node_modules', packageName)) ?? []);
  matches.sort((a, b) => b.modified - a.modified || a.entry.localeCompare(b.entry));
  if (!matches.length) throw new Error(packageName + ' is unavailable; install the adapter first');
  return matches[0];
}

export function resolveExecutableOnPath(name: string, searchPath: string): string | undefined {
  const suffixes = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';')
    : [''];
  for (const directory of searchPath.split(path.delimiter).filter(directory => path.isAbsolute(directory))) {
    for (const suffix of suffixes) {
      const candidate = path.resolve(directory, `${name}${suffix}`);
      try {
        fs.accessSync(candidate, process.platform === 'win32' ? undefined : fsConstants.X_OK);
        return candidate;
      } catch { /* continue through the inherited PATH */ }
    }
  }
  return undefined;
}
