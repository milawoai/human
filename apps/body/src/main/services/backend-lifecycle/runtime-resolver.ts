import { existsSync, realpathSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
export interface RuntimeCommand { executable: string; args: string[]; cwd: string; deploymentId: string; env?: Record<string, string> }
export function attachJobWorkspaceCatalog(name: 'node' | 'python', command: RuntimeCommand, catalogPath: string): RuntimeCommand {
  return name === 'node'
    ? { ...command, env: { ...command.env, HUMAN_JOB_WORKSPACES_FILE: catalogPath } }
    : command
}
export function projectRoot(start: string): string {
  let path = realpathSync(start)
  while (true) {
    const manifest = join(path, 'package.json')
    if (existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).name === 'human-monorepo') return path
    if (dirname(path) === path) throw Error('Cannot locate development project root')
    path = dirname(path)
  }
}
export function resolveRuntime(name: 'node' | 'python', root: string, packaged: boolean): RuntimeCommand {
  if (packaged) throw Error('Packaged backend runtime is not installed; configure connect-only or install a verified runtime bundle')
  if (name === 'python') {
    const cwd = join(root, 'apps/python-service')
    const executable = join(cwd, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
    if (!existsSync(executable)) throw Error('Project Python environment is missing')
    return { executable, args: ['-m', 'runtime.runner'], cwd, deploymentId: root }
  }
  const cwd = join(root, 'apps/backend')
  // Reuse this project's ts-node in development; no yarn/watch/shell launcher.
  // A long-lived Electron process may inherit a PATH that puts a different
  // Node version before Volta's shim, so honor the monorepo's Volta pin first.
  const explicitNode = process.env.HUMAN_NODE_EXECUTABLE
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { volta?: { node?: string } }
  const voltaHome = process.env.VOLTA_HOME || join(homedir(), '.volta')
  const pinnedNode = manifest.volta?.node
    ? join(voltaHome, 'tools', 'image', 'node', manifest.volta.node, 'bin', process.platform === 'win32' ? 'node.exe' : 'node')
    : undefined
  const candidates = explicitNode ? [explicitNode]
    : [...(pinnedNode ? [pinnedNode] : []), ...(process.env.PATH ?? '').split(delimiter).map(dir => join(dir, 'node'))]
  const node = candidates.find(path => existsSync(path))
  if (!node) throw Error('Set HUMAN_NODE_EXECUTABLE to a Node executable for development')
  const voltaBin = join(voltaHome, 'bin')
  const inheritedPath = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  const runtimePath = pinnedNode && existsSync(pinnedNode)
    ? [voltaBin, ...inheritedPath.filter(directory => directory !== voltaBin)].join(delimiter)
    : undefined
  return { executable: node, args: ['-r', join(root, 'node_modules/ts-node/register/transpile-only'),
    '-r', join(root, 'node_modules/tsconfig-paths/register'), join(cwd, 'src/main.ts')], cwd, deploymentId: root,
    ...(runtimePath ? { env: { PATH: runtimePath } } : {}) }
}
