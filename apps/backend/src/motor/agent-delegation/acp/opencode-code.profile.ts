import { constants as fsConstants } from 'node:fs';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AcpAgentProfile } from './acp-agent-profile';
import { safeAcpDiagnostic } from './acp-errors';

const allowedEnvironment = [
  'PATH', 'HOME', 'USER', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME',
];

export interface OpenCodeProfileOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

export function createOpenCodeProfile(options: OpenCodeProfileOptions = {}): AcpAgentProfile {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const profileHome = env.HUMAN_ACP_OPENCODE_HOME ?? homeDir;
  if (![homeDir, profileHome].every(path.isAbsolute)) {
    throw new Error('OpenCode home and config paths must be absolute');
  }

  const executable = env.HUMAN_ACP_OPENCODE_EXECUTABLE
    ?? resolveOpenCodeExecutable(homeDir, env.PATH ?? '');
  if (!executable) throw new Error('OpenCode CLI is unavailable; install it or set HUMAN_ACP_OPENCODE_EXECUTABLE');
  if (!path.isAbsolute(executable)) throw new Error('HUMAN_ACP_OPENCODE_EXECUTABLE must be absolute');

  const explicitHome = env.HUMAN_ACP_OPENCODE_HOME !== undefined;
  const childEnv: Record<string, string> = {
    HOME: profileHome,
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    NO_COLOR: '1',
    TMPDIR: env.TMPDIR ?? os.tmpdir(),
    LANG: env.LANG ?? 'en_US.UTF-8',
  };
  for (const name of allowedEnvironment) {
    if (name === 'HOME') continue;
    const value = env[name];
    if (typeof value === 'string') childEnv[name] = value;
  }
  childEnv.XDG_CONFIG_HOME = explicitHome
    ? path.join(profileHome, '.config')
    : env.XDG_CONFIG_HOME ?? path.join(profileHome, '.config');
  childEnv.XDG_DATA_HOME = explicitHome
    ? path.join(profileHome, '.local', 'share')
    : env.XDG_DATA_HOME ?? path.join(profileHome, '.local', 'share');
  childEnv.XDG_STATE_HOME = explicitHome
    ? path.join(profileHome, '.local', 'state')
    : env.XDG_STATE_HOME ?? path.join(profileHome, '.local', 'state');
  childEnv.XDG_CACHE_HOME = explicitHome
    ? path.join(profileHome, '.cache')
    : env.XDG_CACHE_HOME ?? path.join(profileHome, '.cache');
  const version = readOpenCodeVersion(executable, childEnv);

  return {
    id: 'opencode',
    displayName: 'OpenCode',
    protocolVersion: 1,
    adapterVersion: version,
    executable,
    args: ['--print-logs', 'acp'],
    env: childEnv,
    nativeConfigMode: 'user',
    nativeCapabilities: ['mcp', 'skills'],
  };
}

function readOpenCodeVersion(executable: string, env: NodeJS.ProcessEnv): string {
  const result = spawnSync(executable, ['--version'], {
    encoding: 'utf8', timeout: 3000, windowsHide: true, env,
  });
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const version = output.match(/\d+\.\d+\.\d+/)?.[0];
  if (result.error || result.status !== 0 || !version) {
    const code = (result.error as NodeJS.ErrnoException | undefined)?.code
      ?? (result.status === null ? 'timeout' : 'invalid-version');
    const detail = safeAcpDiagnostic(output);
    throw new Error(`OpenCode CLI version could not be determined (${code}${detail ? `, ${detail}` : ''})`);
  }
  return version;
}

function resolveOpenCodeExecutable(homeDir: string, searchPath: string): string | undefined {
  const extension = process.platform === 'win32' ? '.exe' : '';
  const preferred = path.join(homeDir, '.opencode', 'bin', `opencode${extension}`);
  try {
    fs.accessSync(preferred, process.platform === 'win32' ? undefined : fsConstants.X_OK);
    return preferred;
  } catch { /* try PATH below */ }

  const suffixes = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';')
    : [''];
  for (const directory of searchPath.split(path.delimiter).filter(Boolean)) {
    for (const suffix of suffixes) {
      const candidate = path.resolve(directory, `opencode${suffix}`);
      try {
        fs.accessSync(candidate, process.platform === 'win32' ? undefined : fsConstants.X_OK);
        return candidate;
      } catch { /* continue through PATH */ }
    }
  }
  return undefined;
}
