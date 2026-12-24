import { validateService } from './tool-service';
import { validPolicy } from '../policy/tool-policy';
import { validJobMeta } from '../motor-tool-runner/core/tool-job';
import fs from 'node:fs';
import path from 'node:path';
import {
  defaultPluginResolver,
  assertWithinDir,
  isValidPackageSpecifier,
} from '../motor-tool-runner/core/plugin-resolver';
import { validateDependencies } from './tool-dependencies';
import type { ToolConfig } from './tool-config.types';
export function assertToolId(id: string) {
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) throw Error('INVALID_TOOL_ID');
}
// Only treat recognized binary assets as opaque. Never skip source or manifests by NUL alone.
function binaryAsset(file: string) {
  if (!/\.(wasm|png|jpe?g|gif|webp|wav|mp3|ogg|flac|mp4|woff2?)$/i.test(file)) return false;
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(4096);
    const n = fs.readSync(fd, head, 0, head.length, 0);
    return head.subarray(0, n).includes(0);
  } finally { fs.closeSync(fd); }
}

export function preflight(dir: string, id: string, name?: string, development = false,
  sourceTree = development || fs.lstatSync(dir).isSymbolicLink()) {
  assertToolId(id);
  let remaining = 64 * 1024 * 1024;
  function scan(folder: string) {
    for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, item.name);
      if (item.isSymbolicLink()) throw Error('PATH_ESCAPE');
      if (item.isDirectory()) {
        if (sourceTree && ['.venv', 'node_modules', '__pycache__'].includes(item.name)) continue;
        if (item.name !== '.git') scan(file);
        continue;
      }
      if (!item.isFile()) throw Error('INVALID_FILE');
      if (sourceTree && (remaining -= fs.statSync(file).size) < 0) throw Error('INVALID_PACKAGE');
      if (sourceTree && binaryAsset(file)) continue;
      const content = fs.readFileSync(file, 'utf8');
      if (
        /-----BEGIN .*PRIVATE KEY-----|sk-[\w-]{16,}|(?:api[_-]?key|password|token|secret)["']?\s*[:=]\s*["'](?!\$\{)[^"']+["']/i.test(
          content,
        )
      )
        throw Error('SECRET_LITERAL');
    }
  }
  scan(dir);
  const read = (file: string) =>
    JSON.parse(fs.readFileSync(assertWithinDir(dir, path.join(dir, file)), 'utf8'));
  const pkg = read('package.json');
  if (
    !isValidPackageSpecifier(pkg.name) ||
    (name && pkg.name !== name) ||
    !defaultPluginResolver.entryIn(dir)
  )
    throw Error('INVALID_PACKAGE');
  if (
    Object.keys(pkg.scripts ?? {}).some((k) =>
      /^(preinstall|install|postinstall|prepare|preprepare|postprepare|prepublish|prepublishOnly|publish|postpublish|prepack|postpack)$/.test(
        k,
      ),
    ) ||
    fs.existsSync(path.join(dir, 'binding.gyp'))
  )
    throw Error('LIFECYCLE_SCRIPT');
  const config: ToolConfig = read('config/' + id + '.json');
  if (
    config.development !== undefined || config.origin === 'development' ||
    (development && config.version !== pkg.version) ||
    config.id !== id ||
    config.providerModule !== pkg.name ||
    config.type !== 'builtin' ||
    !config.name ||
    typeof config.name !== 'string' ||
    typeof config.version !== 'string' ||
    !Array.isArray(config.capabilities) ||
    !config.capabilities.length ||
    config.capabilities.some(
      (c) => !c || !validPolicy(c) || typeof c.name !== 'string' || !c.name || (c.job !== undefined && !validJobMeta(c.job)),
    ) ||
    config.lifecycle ||
    config.healthCheck?.type === 'command' ||
    config.healthCheck?.command !== undefined
  )
    throw Error('INVALID_CONFIG');
  validateDependencies(config.dependencies);
  validateService(config);
  return config;
}
