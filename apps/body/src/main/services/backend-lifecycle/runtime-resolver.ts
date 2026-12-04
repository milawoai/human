import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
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
  const explicitNode = process.env.HUMAN_NODE_EXECUTABLE
  const inheritedPath = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  const home = homedir()
  const toolPaths = [...inheritedPath, join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']
  const suffix = process.platform === 'win32' ? '.exe' : ''
  const mise = !explicitNode && toolPaths.map(dir => join(dir, `mise${suffix}`)).find(existsSync)
  const lookup = mise ? spawnSync(mise, ['which', 'node'], { cwd: root, encoding: 'utf8',
    timeout: 3000, windowsHide: true }) : undefined
  const pinnedNode = lookup?.status === 0 ? lookup.stdout.trim() : ''
  const candidates = explicitNode ? [explicitNode] : [
    ...(isAbsolute(pinnedNode) ? [pinnedNode] : []),
    ...inheritedPath.map(dir => join(dir, `node${suffix}`)),
  ]
  const node = candidates.find(existsSync)
  if (!node) throw Error('Run mise install or set HUMAN_NODE_EXECUTABLE to a Node executable for development')
  const dataDir = process.env.MISE_DATA_DIR || join(process.env.XDG_DATA_HOME || join(home, '.local', 'share'), 'mise')
  const legacyCliDir = join(process.env.VOLTA_HOME || join(home, '.volta'), 'bin')
  const runtimePath = [...new Set([
    dirname(node), ...(mise ? [join(dataDir, 'shims')] : []), ...inheritedPath,
    ...(existsSync(legacyCliDir) ? [legacyCliDir] : []),
  ])].join(delimiter)
  return { executable: node, args: ['-r', join(root, 'node_modules/ts-node/register/transpile-only'),
    '-r', join(root, 'node_modules/tsconfig-paths/register'), join(cwd, 'src/main.ts')], cwd, deploymentId: root,
    env: { PATH: runtimePath } }
}
