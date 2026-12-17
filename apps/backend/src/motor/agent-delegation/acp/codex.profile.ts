import os from 'node:os';
import path from 'node:path';
import type { AcpAgentProfile } from './acp-agent-profile';
import { discoverAdapter, resolveExecutableOnPath } from './adapter-discovery';

export function createCodexProfile({ env = process.env }: { env?: NodeJS.ProcessEnv } = {}): AcpAgentProfile {
  const home = env.HOME ?? os.homedir();
  const codexHome = env.HUMAN_ACP_CODEX_HOME ?? env.CODEX_HOME ?? path.join(home, '.codex');
  if (![home, codexHome].every(path.isAbsolute)) throw new Error('Codex home paths must be absolute');
  const cli = resolveExecutableOnPath('codex', env.PATH ?? '');
  if (!cli) throw new Error('Codex CLI unavailable on PATH');
  const adapter = discoverAdapter('codex-acp', env);
  const childEnv: Record<string, string> = {
    HOME: home, CODEX_HOME: codexHome, CODEX_PATH: cli,
    INITIAL_AGENT_MODE: 'read-only', NO_BROWSER: '1',
  };
  for (const key of ['PATH', 'USER', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'SystemRoot']) {
    const value = env[key];
    if (value) childEnv[key] = value;
  }
  return {
    id: 'codex', displayName: 'Codex', protocolVersion: 1, adapterVersion: adapter.version,
    executable: process.execPath, args: [adapter.entry], env: childEnv,
    nativeConfigMode: 'user', nativeCapabilities: ['mcp', 'skills'],
  };
}
