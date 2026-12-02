import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpAgentProfile } from './acp-agent-profile';

const adapterPackage = '@agentclientprotocol/claude-agent-acp';
const adapterVersion = '0.113.0';
const baseEnv = ['PATH', 'HOME', 'USER', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_CONFIG_HOME'];

export interface ClaudeProfileOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  adapterEntry?: string;
}

export function createClaudeCodeProfile(options: ClaudeProfileOptions = {}): AcpAgentProfile {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const configDir = env.HUMAN_ACP_CLAUDE_CONFIG_DIR ?? path.join(homeDir, '.claude');
  const claudeHome = env.HUMAN_ACP_CLAUDE_HOME ?? homeDir;
  const claudeExecutable = env.HUMAN_ACP_CLAUDE_EXECUTABLE ?? resolveExecutableOnPath('claude', env.PATH ?? '');
  if (![configDir, claudeHome, ...(claudeExecutable ? [claudeExecutable] : [])].every(path.isAbsolute)) {
    throw new Error('Claude ACP config, home and executable paths must be absolute');
  }

  const allowlist = new Set([...baseEnv,
    ...(env.HUMAN_ACP_CLAUDE_ENV_ALLOWLIST ?? '').split(',').map(name => name.trim()).filter(Boolean),
  ]);
  for (const name of allowlist) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) throw new Error('Claude ACP environment allowlist contains an invalid variable name');
  }
  const childEnv: Record<string, string> = {
    CLAUDE_CONFIG_DIR: configDir,
    CLAUDE_AGENT_ACP_PROTOCOL: 'v1',
  };
  for (const name of allowlist) {
    const value = env[name];
    if (typeof value === 'string') childEnv[name] = value;
  }
  if (claudeExecutable) childEnv.CLAUDE_CODE_EXECUTABLE = claudeExecutable;

  return {
    id: 'claude-code',
    displayName: 'Claude Code',
    protocolVersion: 1,
    adapterVersion,
    executable: process.execPath,
    args: [options.adapterEntry ?? resolveAdapterEntry(env)],
    env: childEnv,
    sessionMeta: { claudeCode: { options: {
      disallowedTools: ['Bash', 'Write', 'Edit', 'NotebookEdit', 'Task'],
      allowDangerouslySkipPermissions: false,
    } } },
    nativeConfigMode: 'user',
    nativeCapabilities: ['mcp', 'skills'],
  };
}

function resolveAdapterEntry(env: NodeJS.ProcessEnv): string {
  try {
    const packageJson = require.resolve(`${adapterPackage}/package.json`);
    const entry = path.join(path.dirname(packageJson), 'dist', 'index.js');
    if (readVersion(packageJson) === adapterVersion && fs.existsSync(entry)) return entry;
  } catch { /* adapter may be available through npx rather than backend node_modules */ }

  const npmCache = env.NPM_CONFIG_CACHE ?? path.join(os.homedir(), '.npm');
  if (!path.isAbsolute(npmCache)) throw new Error('NPM_CONFIG_CACHE must be absolute');
  const npxRoot = path.join(npmCache, '_npx');
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(npxRoot, { withFileTypes: true }); }
  catch { throw new Error(`Claude ACP adapter ${adapterVersion} is unavailable; install the pinned adapter first`); }
  const matches = entries.flatMap(item => {
    if (!item.isDirectory()) return [];
    const packageJson = path.join(npxRoot, item.name, 'node_modules', adapterPackage, 'package.json');
    const entry = path.join(path.dirname(packageJson), 'dist', 'index.js');
    try {
      if (readVersion(packageJson) === adapterVersion && fs.statSync(entry).isFile()
        && fs.accessSync(entry, fsConstants.R_OK) === undefined) return [entry];
    } catch { /* ignore incomplete or different cached versions */ }
    return [];
  });
  if (!matches.length) throw new Error(`Claude ACP adapter ${adapterVersion} is unavailable; install the pinned adapter first`);
  return matches[0];
}

function readVersion(packageJson: string): string | undefined {
  try { return JSON.parse(fs.readFileSync(packageJson, 'utf8')).version; }
  catch { return undefined; }
}

function resolveExecutableOnPath(name: string, searchPath: string): string | undefined {
  const suffixes = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';')
    : [''];
  for (const directory of searchPath.split(path.delimiter).filter(Boolean)) {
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
