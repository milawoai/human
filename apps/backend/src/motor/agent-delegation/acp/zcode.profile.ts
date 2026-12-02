import { constants as fsConstants } from 'node:fs';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AcpAgentProfile } from './acp-agent-profile';
import { safeAcpDiagnostic } from './acp-errors';

const BASE_ENV = ['PATH', 'HOME', 'USER', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR'];
export const PINNED_ZCODE_ACP_SERVER_VERSION = '0.99.0';
const CONTROLLED_ENV = new Set([
  'HOME', 'XDG_CONFIG_HOME', 'ZCODE_BIN', 'ZCODE_NODE', 'ZCODE_HOME',
  'ZCODE_ACP_MODE', 'ZCODE_ACP_REMOTE', 'ZCODE_ACP_SANDBOX', 'ZCODE_DISALLOWED_TOOLS',
]);

export interface ZCodeProfileOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  appBinary?: string;
  bridgeExecutable?: string;
  bridgeVersion?: string;
}

/** Builds the pinned zcode-acp-server profile while retaining the user's ZCode-native account/MCP/Skills. */
export function createZCodeProfile(options: ZCodeProfileOptions = {}): AcpAgentProfile {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const zcodeHome = env.ZCODE_HOME ?? path.join(homeDir, '.zcode');
  if (![homeDir, zcodeHome].every(path.isAbsolute)) throw new Error('ZCode home paths must be absolute');

  const appBinary = options.appBinary ?? resolveZCodeExecutable(homeDir, env);
  if (!appBinary || !path.isAbsolute(appBinary)) throw new Error('ZCode CLI is unavailable; install ZCode or configure its absolute ZCODE_BIN path');
  try { fs.accessSync(appBinary, process.platform === 'win32' ? undefined : fsConstants.X_OK); }
  catch { throw new Error('ZCODE_BIN does not point to an executable ZCode CLI'); }

  const bridge = options.bridgeExecutable && options.bridgeVersion
    ? { executable: options.bridgeExecutable, version: options.bridgeVersion }
    : resolveBridgeExecutable(env);
  if (!path.isAbsolute(bridge.executable) || bridge.version !== PINNED_ZCODE_ACP_SERVER_VERSION) {
    throw new Error(`ZCode ACP bridge must be ${PINNED_ZCODE_ACP_SERVER_VERSION}`);
  }

  const childEnv: Record<string, string> = {
    HOME: homeDir,
    PATH: env.PATH ?? '/usr/bin:/bin',
    ZCODE_BIN: appBinary,
    ZCODE_NODE: process.execPath,
    ZCODE_HOME: zcodeHome,
    ZCODE_ACP_MODE: 'plan',
    ZCODE_ACP_REMOTE: '0',
    ZCODE_DISALLOWED_TOOLS: 'Bash Edit Write Agent',
    // Isolate bridge-only preferences so a user's ~/.config/zcode-acp/config.json
    // cannot override the read-only launch policy. ZCode-native MCP/Skills still
    // come from ZCODE_HOME and the ZCode app configuration.
    XDG_CONFIG_HOME: path.join(homeDir, '.ai_secretary', 'agent-delegation', 'zcode', 'xdg'),
  };
  if (process.platform === 'darwin') childEnv.ZCODE_ACP_SANDBOX = '1';
  for (const name of BASE_ENV) {
    const value = env[name];
    if (name !== 'HOME' && name !== 'PATH' && typeof value === 'string') childEnv[name] = value;
  }

  const requested = (env.HUMAN_ACP_ZCODE_ENV_ALLOWLIST ?? '').split(',').map(name => name.trim()).filter(Boolean);
  for (const name of requested) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(name) || CONTROLLED_ENV.has(name) || name.startsWith('ZCODE_')) {
      throw new Error('ZCode environment allowlist contains a reserved or invalid variable name');
    }
    const value = env[name];
    if (typeof value === 'string') childEnv[name] = value;
  }

  return {
    id: 'zcode',
    displayName: 'ZCode',
    protocolVersion: 1,
    adapterVersion: bridge.version,
    executable: bridge.executable,
    args: ['server'],
    env: childEnv,
    authenticationMethodId: 'zcode-credentials',
    nativeConfigMode: 'user',
    nativeCapabilities: ['mcp', 'skills'],
  };
}

function resolveZCodeExecutable(homeDir: string, env: NodeJS.ProcessEnv): string | undefined {
  if (env.ZCODE_BIN !== undefined) {
    if (!path.isAbsolute(env.ZCODE_BIN)) throw new Error('ZCODE_BIN must be absolute');
    return env.ZCODE_BIN;
  }
  const bundled = process.platform === 'darwin'
    ? ['/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs', path.join(homeDir, 'Applications/ZCode.app/Contents/Resources/glm/zcode.cjs')]
    : process.platform === 'win32'
      ? [path.join(env.LOCALAPPDATA ?? path.join(homeDir, 'AppData', 'Local'), 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs')]
      : ['/opt/ZCode/resources/glm/zcode.cjs', '/usr/lib/zcode/glm/zcode.cjs'];
  for (const candidate of bundled) {
    try { fs.accessSync(candidate, process.platform === 'win32' ? undefined : fsConstants.X_OK); return candidate; }
    catch { /* check the next supported install location */ }
  }
  return findOnPath('zcode', env.PATH ?? '');
}

function findOnPath(name: string, searchPath: string): string | undefined {
  const suffixes = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';')
    : [''];
  for (const directory of searchPath.split(path.delimiter).filter(Boolean)) {
    for (const suffix of suffixes) {
      const candidate = path.resolve(directory, `${name}${suffix}`);
      try { fs.accessSync(candidate, process.platform === 'win32' ? undefined : fsConstants.X_OK); return candidate; }
      catch { /* continue through PATH */ }
    }
  }
  return undefined;
}

function resolveBridgeExecutable(env: NodeJS.ProcessEnv): { executable: string; version: string } {
  const executable = findOnPath('zcode-acp-server', env.PATH ?? '');
  if (!executable) throw new Error(`ZCode ACP bridge is unavailable; install zcode-acp-server@${PINNED_ZCODE_ACP_SERVER_VERSION}`);
  const result = spawnSync(executable, ['--version'], {
    encoding: 'utf8', timeout: 3000, windowsHide: true, env,
  });
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const version = output.match(/\d+\.\d+\.\d+/)?.[0];
  if (result.error || result.status !== 0 || !version) {
    const code = (result.error as NodeJS.ErrnoException | undefined)?.code
      ?? (result.status === null ? 'timeout' : 'invalid-version');
    const detail = safeAcpDiagnostic(output);
    throw new Error(`ZCode ACP bridge version could not be determined (${code}${detail ? `, ${detail}` : ''})`);
  }
  if (version !== PINNED_ZCODE_ACP_SERVER_VERSION) {
    throw new Error(`ZCode ACP bridge ${version} is not the pinned version ${PINNED_ZCODE_ACP_SERVER_VERSION}`);
  }
  return { executable, version };
}
