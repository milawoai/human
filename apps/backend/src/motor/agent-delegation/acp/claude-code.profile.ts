import os from 'node:os';
import path from 'node:path';
import { AcpAgentProfile } from './acp-agent-profile';
import { discoverAdapter, resolveExecutableOnPath } from './adapter-discovery';

const baseEnv = ['PATH', 'HOME', 'USER', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_CONFIG_HOME'];

export interface ClaudeProfileOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  adapter?: { entry: string; version: string };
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

  const adapter = options.adapter ?? discoverAdapter('claude-agent-acp', env);
  return {
    id: 'claude-code',
    displayName: 'Claude Code',
    protocolVersion: 1,
    adapterVersion: adapter.version,
    executable: process.execPath,
    args: [adapter.entry],
    env: childEnv,
    sessionMeta: { claudeCode: { options: {
      disallowedTools: ['Bash', 'Write', 'Edit', 'NotebookEdit', 'Task'],
      allowDangerouslySkipPermissions: false,
    } } },
    nativeConfigMode: 'user',
    nativeCapabilities: ['mcp', 'skills'],
  };
}
