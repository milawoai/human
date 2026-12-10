import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const localEnvFile = resolve(repoRoot, '.env.local');

// Keep developer-only switches in one ignored file; values exported by the caller win.
if (existsSync(localEnvFile)) process.loadEnvFile(localEnvFile);
process.env.HUMAN_ENABLE_DURABLE_JOBS ??= '1';
process.env.HUMAN_ENABLE_PLAN_JOBS ??= '1';

const yarnCommand = process.platform === 'win32' ? 'yarn.cmd' : 'yarn';
const child = spawn(yarnCommand, ['workspace', 'electron_with_serve', 'dev'], {
  cwd: repoRoot,
  env: process.env,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

child.once('error', (error) => {
  console.error(`[start:electron] Could not start Electron workspace: ${error.message}`);
  process.exitCode = 1;
});
child.once('exit', (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0);
});
