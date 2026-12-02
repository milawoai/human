import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const packageName = '@agentclientprotocol/claude-agent-acp';
const expectedVersion = '0.113.0';
const npmCache = process.env.NPM_CONFIG_CACHE ?? path.join(os.homedir(), '.npm');
const npxRoot = path.join(npmCache, '_npx');

async function findAdapterEntry() {
  let cacheEntries;
  try { cacheEntries = await fs.readdir(npxRoot, { withFileTypes: true }); }
  catch { return undefined; }

  const matches = [];
  for (const cacheEntry of cacheEntries) {
    if (!cacheEntry.isDirectory()) continue;
    const packageRoot = path.join(npxRoot, cacheEntry.name, 'node_modules', packageName);
    try {
      const metadata = JSON.parse(await fs.readFile(path.join(packageRoot, 'package.json'), 'utf8'));
      if (metadata.name === packageName && metadata.version === expectedVersion) {
        const entry = path.join(packageRoot, 'dist', 'index.js');
        await fs.access(entry);
        const stats = await fs.stat(packageRoot);
        matches.push({ entry, modifiedAt: stats.mtimeMs });
      }
    } catch { /* ignore incomplete or unrelated npx cache entries */ }
  }
  matches.sort((left, right) => right.modifiedAt - left.modifiedAt);
  return matches[0]?.entry;
}

const adapterEntry = await findAdapterEntry();
if (!adapterEntry) {
  console.error(`Claude ACP adapter ${expectedVersion} is missing from the npm npx cache`);
  process.exitCode = 1;
} else {
  const adapter = spawn(process.execPath, [adapterEntry], {
    env: process.env,
    shell: false,
    stdio: 'inherit',
    windowsHide: true,
  });
  adapter.once('error', error => {
    console.error(`Could not start Claude ACP adapter (${error.code ?? error.name})`);
    process.exitCode = 1;
  });
  adapter.once('exit', (code, signal) => {
    process.exitCode = code ?? (signal ? 1 : 0);
  });
}
