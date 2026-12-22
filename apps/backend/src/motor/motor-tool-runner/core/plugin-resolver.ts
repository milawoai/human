/**
 * Motor Tool Runner — 插件解析器
 *
 * 解决「工程外安装的插件包如何被宿主加载」：
 * 裸 import(specifier) 只按宿主自身模块路径解析（backend node_modules），
 * 装在任意外部目录的包找不到。本解析器显式解析出包入口文件的绝对路径，
 * 再以 file:// URL 动态 import，不受调用方模块解析限制。
 *
 * 解析顺序：
 *   ① 宿主 node_modules（require.resolve，兼容 bundled 插件如 @human/cmux-tools）
 *   ② 插件安装根目录（默认 ~/.ai_secretary/plugins/node_modules，installed 插件）
 *      → 读 package.json 的 exports["."] / module / main 确定入口
 *      → 兜底 dist/index.js / index.js
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { pathToFileURL } from 'url';

/** 默认插件安装根目录（installed 插件经 `npm install` 落位于此） */
export function defaultPluginRoots(): string[] {
  return [path.join(os.homedir(), '.ai_secretary', 'plugins', 'node_modules')];
}

import { sourceIdentity, type DevelopmentSource } from './development-source';
import { isDeepStrictEqual } from 'node:util';
type Options = { id?: string; development?: DevelopmentSource; origin?: import('./tool-descriptor').ToolOrigin };
export function isValidPackageSpecifier(name: string) {
  return (
    typeof name === 'string' &&
    !name.includes('..') &&
    /^(?:@[a-z0-9][a-z0-9._-]{0,127}\/)?[a-z0-9][a-z0-9._-]{0,127}$/.test(name)
  );
}
export function assertWithinDir(base: string, target: string) {
  const root = fs.realpathSync(base),
    file = fs.realpathSync(target);
  if (file !== root && !file.startsWith(root + path.sep)) throw Error('PATH_ESCAPE');
  return file;
}
// Node caches both CJS and ESM by path. A changed registration must not reuse old code.
const loadedDevelopment = new Map<string, string>();
export class PluginResolver {
  constructor(readonly roots: string[] = defaultPluginRoots()) {}
  packageDir(name: string, options: Options = {}) {
    if (options.origin === 'development') {
      if (!options.development) throw Error('INVALID_ORIGIN');
      const { registration, ...expected } = options.development;
      if (!registration || name !== expected.name || !isValidPackageSpecifier(name) ||
          !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(expected.id)) throw Error('INVALID_PACKAGE');
      const root = fs.realpathSync(expected.root);
      const entry = this.entryIn(root);
      if (!entry) throw Error('TOOL_CONFIG_CHANGED');
      const { declarationDigest, ...identity } = sourceIdentity(root, expected.id, name, entry);
      const { declarationDigest: saved, ...previous } = expected;
      if ((saved !== undefined && saved !== declarationDigest) || !isDeepStrictEqual(identity, previous))
        throw Error('TOOL_CONFIG_CHANGED');
      if (loadedDevelopment.has(entry) && loadedDevelopment.get(entry) !== registration)
        throw Error('DEVELOPMENT_RESTART_REQUIRED');
      return root;
    }
    if (options.origin !== undefined && !['core', 'bundled', 'installed'].includes(options.origin))
      throw Error('INVALID_ORIGIN');
    if (!isValidPackageSpecifier(name)) throw Error('INVALID_PACKAGE');
    if (options.origin !== 'installed') {
      for (const root of require.resolve.paths(name) ?? []) {
        const dir = path.join(root, name);
        if (fs.existsSync(dir)) return fs.realpathSync(dir);
      }
    }
    for (const root of this.roots) {
      const dir = path.join(root, name);
      if (!fs.existsSync(dir)) continue;
      if (options.origin !== 'installed' || !fs.lstatSync(dir).isSymbolicLink())
        return assertWithinDir(root, dir);

      // npm link: only the named package itself may point outside the installation tree.
      assertWithinDir(root, path.dirname(dir));
      const source = fs.realpathSync(dir);
      const read = (file: string) => {
        const target = path.join(source, file);
        if (!fs.existsSync(target)) throw Error(file === 'package.json' ? 'INVALID_PACKAGE' : 'INVALID_CONFIG');
        return JSON.parse(fs.readFileSync(assertWithinDir(source, target), 'utf8'));
      };
      if (read('package.json').name !== name) throw Error('INVALID_PACKAGE');
      if (options.id !== undefined) {
        if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(options.id)) throw Error('INVALID_TOOL_ID');
        const config = read('config/' + options.id + '.json');
        if (config.id !== options.id || config.providerModule !== name) throw Error('INVALID_CONFIG');
      }
      return source;
    }
    return null;
  }
  isLinkedPackage(name: string, dir: string) {
    return this.roots.some(root => {
      const candidate = path.join(root, name);
      return fs.existsSync(candidate) && fs.lstatSync(candidate).isSymbolicLink() &&
        fs.realpathSync(candidate) === dir;
    });
  }
  resolveEntry(name: string, options: Options = {}) {
    const dir = this.packageDir(name, options);
    if (!dir) return null;
    if (options.origin === 'development') return path.join(dir, options.development!.entry);
    if (options.origin !== 'installed') {
      let host: string | undefined;
      try {
        host = require.resolve(name);
      } catch {}
      if (host && path.isAbsolute(host)) return assertWithinDir(dir, host);
    }
    return this.entryIn(dir);
  }
  entryIn(dir: string) {
    const pkg = JSON.parse(fs.readFileSync(assertWithinDir(dir, path.join(dir, 'package.json')), 'utf8'));
    const entry = this.pickEntry(pkg);
    return entry
      ? this.fileIn(dir, entry)
      : (this.fileIn(dir, 'dist/index.js') ?? this.fileIn(dir, 'index.js'));
  }
  private fileIn(dir: string, file: string) {
    if (path.isAbsolute(file) || file.includes('\\') || file.split('/').includes('..'))
      throw Error('PATH_ESCAPE');
    const target = path.join(dir, file);
    if (!fs.existsSync(target)) return null;
    const real = assertWithinDir(dir, target);
    if (!fs.statSync(real).isFile()) throw Error('INVALID_FILE');
    return real;
  }
  resolvePackageFile(name: string, file: string, options: Options = {}) {
    const dir = this.packageDir(name, options);
    return dir ? this.fileIn(dir, file) : null;
  }
  /**
   * 动态导入插件包，返回其模块命名空间（不做展开）。
   *
   * - 以入口绝对路径的 file:// URL 导入，绕开调用方模块解析限制
   * - new Function 包裹防止打包器静态分析（沿用 pi-coding-provider 先例）
   * - 保留 namespace 原样返回：CJS 包经 import 后 module.exports 挂在
   *   namespace.default（Node 亦会尽可能补出具名导出），ESM 包保持原生形态。
   *   两种形态的语义差异由调用方（loadProviderFromModule）统一消化
   *
   * @returns 模块命名空间对象。约定：
   *   - ESM 包：具名导出 + default 均可直接读取
   *   - CJS 包：module.exports 位于 default（工厂对象、provider 实例均如此）
   */
  async importModule(specifier: string, options: Options = {}): Promise<Record<string, unknown>> {
    const entry = this.resolveEntry(specifier, options);
    if (!entry) {
      throw new Error(`插件包 ${specifier} 未找到（查找范围：宿主 node_modules + ${this.roots.join(', ')}）`);
    }
    if (options.origin === 'development') {
      const registration = options.development!.registration;
      loadedDevelopment.set(entry, registration);
    }
    const dynamicImport = new Function('u', 'return import(u)') as (u: string) => Promise<unknown>;
    return (await dynamicImport(pathToFileURL(entry).href)) as Record<string, unknown>;
  }

  /**
   * package.json → 入口：exports > module > main > dist/index.js。
   *
   * exports 支持两种合法形态（按 Node 解析规则近似）：
   * - 点位条件：{ ".": "./index.js" } / { ".": { "import": "./e.mjs", "require": "./c.js" } }
   * - 顶层条件：{ "import": "./e.mjs", "require": "./c.js" }（无 "." 键时整个 exports 即条件表）
   * 条件取值顺序：import > node > default > require（宿主经动态 import 加载，import 优先）。
   */
  private pickEntry(pkg: Record<string, unknown>): string | null {
    const exp = pkg.exports;
    if (typeof exp === 'string') return exp;
    if (exp && typeof exp === 'object') {
      const exportsObj = exp as Record<string, unknown>;
      const dot = exportsObj['.'];
      if (typeof dot === 'string') return dot;
      // 点位条件 或 顶层条件（无 "." 键）
      const picked = dot !== undefined ? this.pickCondition(dot) : this.pickCondition(exportsObj);
      if (typeof picked === 'string') return picked;
    }
    const module_ = pkg.module;
    if (typeof module_ === 'string') return module_;
    const main = pkg.main;
    if (typeof main === 'string') return main;
    return null;
  }

  /** 条件表 → 入口字符串；支持一层嵌套（如 node 条件内再含 import/default） */
  private pickCondition(cond: unknown): string | null {
    if (typeof cond === 'string') return cond;
    if (!cond || typeof cond !== 'object') return null;
    const obj = cond as Record<string, unknown>;
    for (const key of ['import', 'node', 'default', 'require']) {
      const value = obj[key];
      if (typeof value === 'string') return value;
      if (value && typeof value === 'object') {
        const nested = this.pickCondition(value);
        if (nested) return nested;
      }
    }
    return null;
  }
}

/** 默认解析器单例（根目录 = 默认插件安装根目录） */
export const defaultPluginResolver = new PluginResolver();
