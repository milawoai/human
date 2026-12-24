import { validateService, serviceResources } from './tool-service';
/**
 * ToolConfigService — 工具配置服务
 *
 * 负责从 ~/.ai_secretary/tools/ 目录读取工具配置
 * 配置在每次获取时重新加载（无缓存）
 */
import { Injectable, Logger, Optional } from '@nestjs/common';
import { sourceIdentity } from '../motor-tool-runner/core/development-source';
import { spawn } from 'child_process';
import * as http from 'http';
import * as https from 'https';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  ToolConfig,
  ToolIndex,
  ToolIndexItem,
  ToolCapabilityConfig,
  ToolInterfaceConfig,
  DEFAULT_TOOLS_DIR,
} from './tool-config.types';
import type {
  ToolInstance,
  ToolCapability,
  ToolEvent,
  ToolInterface,
  ToolStatus,
  ToolType,
  HealthCheckConfig,
  ToolLifecycleCommands,
  BuiltinToolProvider,
  ToolDescriptor,
} from '@/motor/motor-tool-runner/core/tool-descriptor';
import type { ToolContext } from '@/motor/motor-tool-runner/core/tool-context';
import { getDefaultRegistry, ContractRegistry } from '@human/contracts';
import {
  defaultPluginResolver,
  PluginResolver,
  assertWithinDir,
} from '@/motor/motor-tool-runner/core/plugin-resolver';
import { randomUUID } from 'node:crypto';
import { assertToolId, preflight } from './tool-package-preflight';
import type { MotorToolRunnerService } from '../motor-tool-runner/motor-tool-runner.service';
import { dependencyFailure, checkToolDependencies, checkToolDependenciesAsync } from './tool-dependencies';

@Injectable()
export class ToolConfigService {
  private readonly logger = new Logger(ToolConfigService.name);

  /** 配置目录路径 */
  private readonly toolsDir: string;
  private readonly resolver: PluginResolver;

  /**
   * 类别契约注册表（进程级单例，与 ToolExecutor 共用同一实例）：
   * 加载时通过的契约 = 执行时强制的基线，Motor 对具体类别零感知。
   */
  private readonly contractRegistry: ContractRegistry = getDefaultRegistry();

  constructor(@Optional() options?: { toolsDir?: string; resolver?: PluginResolver }) {
    this.resolver = options?.resolver ?? defaultPluginResolver;
    this.toolsDir = options?.toolsDir ?? path.join(os.homedir(), DEFAULT_TOOLS_DIR);
  }

  /**
   * 获取配置目录
   */
  getToolsDir(): string {
    return this.toolsDir;
  }

  /**
   * 获取工具目录是否存在
   */
  isToolsDirExists(): boolean {
    return fs.existsSync(this.toolsDir);
  }

  /**
   * 创建工具配置目录和默认文件
   */
  async initialize(): Promise<void> {
    const toolsDir = this.toolsDir;
    const toolsSubDir = path.join(toolsDir, 'tools');

    // 创建目录
    if (!fs.existsSync(toolsDir)) {
      fs.mkdirSync(toolsDir, { recursive: true });
      this.logger.log(`创建工具配置目录: ${toolsDir}`);
    }

    if (!fs.existsSync(toolsSubDir)) {
      fs.mkdirSync(toolsSubDir, { recursive: true });
      this.logger.log(`创建工具子目录: ${toolsSubDir}`);
    }

    // 创建默认 index.json
    const indexPath = path.join(toolsDir, 'index.json');
    if (!fs.existsSync(indexPath)) {
      this.write((index) => {
        if (!fs.existsSync(indexPath)) this.commit(index);
      });
      this.logger.log(`创建默认索引文件: ${indexPath}`);
    }

    // 创建示例工具配置
    await this.createSampleTools();
  }

  /**
   * 重新加载所有工具配置
   * @param builtinProviders 内置工具提供者
   */
  async reload(builtinProviders: BuiltinToolProvider[] = [], only?: string): Promise<ToolInstance[]> {
    const index = only ? this.loadIndexStrict() : this.loadIndex();
    const tools: ToolInstance[] = [];

    // 动态加载的 provider 缓存（providerModule 解析结果），与传入的 builtinProviders 合并使用
    const dynamicProviders: BuiltinToolProvider[] = [];

    for (const item of index.tools) {
      if (only && item.id !== only) continue;
      if (!item.enabled) {
        this.logger.debug(`工具 ${item.id} 已禁用，跳过`);
        continue;
      }

      const config = this.loadToolConfig(item.configFile);
      if (config && config.id === item.id) {
        // 新机制：若配置声明了 providerModule，先 dynamicImport 加载 provider
        if (config.providerModule) {
          const existing = dynamicProviders.find((p) => p.providerId === config.id);
          if (!existing) {
            const provider = await this.loadProviderFromModule(
              config.providerModule,
              config.providerExport,
              config.id,
              config.origin, config.development,
            );
            if (!provider || provider.providerId !== config.id) continue;
            dynamicProviders.push(provider);
          }
        }
        const instance = this.toToolInstance(config, [...builtinProviders, ...dynamicProviders]);

        // 类别契约校验（仅对声明了 category 的工具生效）：
        // 不合契约（缺必选能力/版本未注册）则跳过加载，不阻断其他工具
        const check = this.contractRegistry.validateTool(instance.descriptor);
        if (!check.ok) {
          this.logger.error(
            `工具 ${config.id} 未通过类别契约校验 (${config.category}@${config.contractVersion ?? '未声明版本'}): ` +
              `${check.errors.join('; ')}，已跳过加载`,
          );
          continue;
        }
        if (check.contract) {
          this.logger.log(
            `工具 ${config.id} 通过契约校验: ${check.contract.category}@${check.contract.version}`,
          );
        }

        tools.push(instance);
      }
    }

    return tools;
  }

  /**
   * 通过 dynamicImport 从外部包加载 BuiltinToolProvider。
   *
   * 支持三种导出形态：
   * - 工厂函数：() => BuiltinToolProvider（含具名 create 导出）
   * - 工厂对象：{ create(): BuiltinToolProvider }（推荐，cmux-tools 用此形态）
   * - 直接 provider 实例：BuiltinToolProvider（兼容）
   *
   * 用 new Function 包裹 import，防止打包器静态分析（沿用 pi-coding-provider 先例）。
   * 加载失败返回 null 并记日志，不阻断其他工具加载。
   */
  private async loadProviderFromModule(
    moduleName: string,
    exportName: string | undefined,
    toolId: string,
    origin?: ToolConfig['origin'], development?: ToolConfig['development'],
    reportLoadFailure = false,
  ): Promise<BuiltinToolProvider | null> {
    try {
      // 经 PluginResolver 解析入口（宿主 node_modules → 插件根目录 ~/.ai_secretary/plugins），
      // 使工程外安装的插件包可被加载
      const mod = await this.resolver.importModule(moduleName, { id: toolId, origin, development });
      // namespace 保留原生形态（见 PluginResolver.importModule 约定）：
      // - 显式指定导出名：优先具名导出，回退 default 上的同名属性
      // - 未指定：优先具名 create 工厂，回退 default（CJS 的 module.exports 即在此）
      //   —— 覆盖「ESM 具名 create 工厂」「CJS/ESM default 工厂」「CJS 直接 provider 实例」三种形态
      const defaultExport = mod.default;
      const target = exportName
        ? (mod[exportName] ?? (defaultExport as Record<string, unknown> | undefined)?.[exportName])
        : (mod.create ?? defaultExport);
      if (!target) {
        this.logger.error(
          `工具 ${toolId} 动态加载 provider 失败: 包 ${moduleName} 无导出 ${exportName || 'default'}`,
        );
        return null;
      }
      // 工厂函数、工厂对象、直接实例统一归一化，再校验 provider 的运行时形状。
      let provider: unknown = target;
      if (typeof target === 'function') {
        provider = target.call(defaultExport ?? mod);
      } else if (typeof (target as { create?: unknown }).create === 'function') {
        provider = (target as { create: () => unknown }).create();
      }
      if (
        provider !== null &&
        typeof provider === 'object' &&
        typeof (provider as BuiltinToolProvider).providerId === 'string' &&
        (provider as BuiltinToolProvider).providerId.length > 0 &&
        typeof (provider as BuiltinToolProvider).createInstance === 'function'
      ) {
        this.logger.log(`工具 ${toolId} 动态加载 provider 成功: ${moduleName}`);
        return provider as BuiltinToolProvider;
      }
      this.logger.error(
        `工具 ${toolId} 动态加载 provider 失败: ${moduleName}.${exportName || 'default'} 未返回有效 provider（须含非空 providerId 与 createInstance）`,
      );
      return null;
    } catch (error) {
      this.logger.error(
        `工具 ${toolId} 动态加载 provider 异常 (${moduleName}): ${error instanceof Error ? error.message : String(error)}`,
      );
      if (reportLoadFailure && error instanceof Error &&
          ['PATH_ESCAPE', 'TOOL_CONFIG_CHANGED', 'DEVELOPMENT_RESTART_REQUIRED'].includes(error.message))
        throw error;
      return null;
    }
  }

  /**
   * 加载工具索引
   */
  loadIndex(): ToolIndex {
    const indexPath = path.join(this.toolsDir, 'index.json');

    if (!fs.existsSync(indexPath)) {
      this.logger.warn(`索引文件不存在: ${indexPath}`);
      return { version: '1.0', lastUpdated: 0, tools: [] };
    }

    try {
      const index = this.loadIndexStrict();
      this.logger.debug(`已加载索引: ${index.tools.length} 个工具`);
      return index;
    } catch (error) {
      this.logger.error(`读取索引文件失败: ${error}`);
      return { version: '1.0', lastUpdated: 0, tools: [] };
    }
  }

  /**
   * 加载单个工具配置
   */
  loadToolConfig(configFile: string): ToolConfig | null {
    const configPath = path.join(this.toolsDir, configFile);

    if (!fs.existsSync(configPath)) {
      this.logger.warn(`工具配置文件不存在: ${configPath}`);
      return null;
    }

    try {
      const content = fs.readFileSync(
        assertWithinDir(path.join(this.toolsDir, 'tools'), configPath),
        'utf-8',
      );
      const config = JSON.parse(content) as ToolConfig;
      this.logger.debug(`已加载工具配置: ${config.id}`);
      return config;
    } catch (error) {
      this.logger.error(`读取工具配置失败 ${configFile}: ${error}`);
      return null;
    }
  }

  /**
   * 写前严格读取，仅允许索引不存在时初始化
   */
  loadIndexStrict(): ToolIndex {
    const file = path.join(this.toolsDir, 'index.json');
    try {
      fs.lstatSync(file);
    } catch (e) {
      if (e.code === 'ENOENT') return { version: '1.0', lastUpdated: 0, tools: [] };
      throw e;
    }
    try {
      const index: ToolIndex = JSON.parse(fs.readFileSync(assertWithinDir(this.toolsDir, file), 'utf8'));
      if (index.version !== '1.0' || !Number.isFinite(index.lastUpdated) || !Array.isArray(index.tools))
        throw Error();
      const seen = new Set<string>();
      for (const t of index.tools) {
        assertToolId(t.id);
        if (
          seen.has(t.id) ||
          typeof t.enabled !== 'boolean' ||
          typeof t.name !== 'string' ||
          t.configFile !== 'tools/' + t.id + '.json'
        )
          throw Error();
        seen.add(t.id);
      }
      return index;
    } catch {
      throw Error('TOOL_INDEX_CORRUPTED');
    }
  }
  private atomic(file: string, data: unknown, raw = false) {
    const temp = path.join(path.dirname(file), '.' + randomUUID() + '.tmp');
    try {
      fs.writeFileSync(temp, raw ? String(data) : JSON.stringify(data, null, 2), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  private write<T>(action: (index: ToolIndex) => T): T {
    const release = this.acquireLock(40);
    try {
      return action(this.loadIndexStrict());
    } finally {
      release();
    }
  }
  private acquireLock(retries: number) {
    const dir = path.join(this.toolsDir, 'tools');
    fs.mkdirSync(dir, { recursive: true });
    if (fs.lstatSync(dir).isSymbolicLink()) throw Error('PATH_ESCAPE');
    const lock = path.join(this.toolsDir, 'index.json.lock');
    let fd: number;
    for (let i = 0; ; i++) {
      try {
        fd = fs.openSync(lock, 'wx');
        break;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        if (i >= retries) throw Error('TOOL_INDEX_LOCKED: 检查写入进程和陈旧锁 ' + lock);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
    return () => {
      fs.closeSync(fd);
      fs.unlinkSync(lock);
    };
  }
  private commit(index: ToolIndex) {
    index.lastUpdated = Date.now();
    this.atomic(path.join(this.toolsDir, 'index.json'), index);
  }
  private persist(index: ToolIndex, config: ToolConfig, enabled: boolean, create = false) {
    const { id, name, enabled: ignored, ...rest } = config;
    assertToolId(id);
    const configFile = 'tools/' + id + '.json',
      file = path.join(this.toolsDir, configFile);
    const existing = index.tools.find((t) => t.id === id);
    const present = fs.readdirSync(path.dirname(file)).includes(path.basename(file));
    if (create && (existing || present)) throw Error('TOOL_ALREADY_REGISTERED');
    const old = present ? fs.readFileSync(assertWithinDir(this.toolsDir, file), 'utf8') : null;
    if (existing) Object.assign(existing, { name, enabled });
    else index.tools.push({ id, name, enabled, configFile });
    this.atomic(file, { id, name, ...rest });
    try {
      this.commit(index);
    } catch (e) {
      if (old !== null) this.atomic(file, old, true);
      else fs.unlinkSync(file);
      throw e;
    }
    return { id, name, enabled, dependencies: config.dependencies ?? [] };
  }
  registerPackageTool({
    packageName,
    toolId,
    origin = 'installed',
  }: {
    packageName: string;
    toolId: string;
    origin?: 'installed' | 'bundled';
  }) {
    assertToolId(toolId);
    if (['pi-coding-tools', 'system-session-tools', 'example-hello'].includes(toolId))
      throw Error('CORE_TOOL_PROTECTED');
    if (!['installed', 'bundled'].includes(origin)) throw Error('INVALID_ORIGIN');
    return this.write((index) => {
      if (
        index.tools.some((t) => t.id === toolId) ||
        fs.existsSync(path.join(this.toolsDir, 'tools', toolId + '.json'))
      )
        throw Error('TOOL_ALREADY_REGISTERED');
      const dir = this.resolver.packageDir(packageName, { origin });
      if (!dir) throw Error('PACKAGE_NOT_FOUND');
      const config = preflight(dir, toolId, packageName, false,
        origin === 'installed' && this.resolver.isLinkedPackage(packageName, dir));
      return this.persist(index, { ...config, origin }, false, true);
    });
  }
  private detail(index: ToolIndex, id: string) {
    assertToolId(id);
    const item = index.tools.find((t) => t.id === id);
    if (!item) throw Error('TOOL_NOT_FOUND');
    const file = path.join(this.toolsDir, item.configFile);
    assertWithinDir(this.toolsDir, file);
    if (fs.lstatSync(file).isSymbolicLink()) throw Error('PATH_ESCAPE');
    const config = this.loadToolConfig(item.configFile);
    if (!config || config.id !== id) throw Error('INVALID_CONFIG');
    return { item, config, file };
  }
  private readonly previews = new Map<string, { root: string; snapshot: string; until: number }>();

  private inspectDevelopment(root: string) {
    if (typeof root !== 'string' || !path.isAbsolute(root) || fs.realpathSync(root) !== root)
      throw Error('INVALID_PACKAGE');
    const dir = assertWithinDir(root, path.join(root, 'config'));
    const files = fs.readdirSync(dir).filter(file => file.endsWith('.json'));
    if (files.length !== 1) throw Error('INVALID_CONFIG');
    const id = files[0].slice(0, -5);
    const config = preflight(root, id, undefined, true);
    if (!this.contractRegistry.validateTool(this.describe(config)).ok) throw Error('INVALID_CONTRACT');
    const source = sourceIdentity(root, id, config.providerModule!, this.resolver.entryIn(root)!);
    const index = this.loadIndexStrict();
    for (const item of index.tools) {
      if (item.id !== id && this.loadToolConfig(item.configFile)?.providerModule === source.name)
        throw Error('TOOL_ALREADY_REGISTERED');
    }
    const old = index.tools.some(t => t.id === id) ? this.detail(index, id) : undefined;
    this.assertRemovable(id, old?.config);
    return { source, config, old, index, snapshot: JSON.stringify([source, config, old]) };
  }

  previewDevelopment(root: string) {
    const { source, config, old, snapshot } = this.inspectDevelopment(root);
    const token = randomUUID();
    for (const [id, p] of this.previews) if (p.until <= Date.now()) this.previews.delete(id);
    if (this.previews.size >= 32) throw Error('TOOL_BUSY');
    this.previews.set(token, { root, snapshot, until: Date.now() + 120000 });
    return { token, ...source, version: config.version, conflict: !!old, enabled: !!old?.item.enabled };
  }

  async registerDevelopment(token: string, replace: boolean, runner: MotorToolRunnerService) {
    const preview = this.previews.get(token);
    this.previews.delete(token);
    if (!preview || preview.until <= Date.now()) throw Error('TOOL_CONFIG_CHANGED');
    const release = this.acquireLock(0);
    try {
      const current = this.inspectDevelopment(preview.root);
      if (current.snapshot !== preview.snapshot) throw Error('TOOL_CONFIG_CHANGED');
      const { source, config, old, index } = current;
      if (old && !replace) throw Error('TOOL_ALREADY_REGISTERED');
      if (old) {
        if (runner.isToolRegistered(source.id)) await runner.unloadSingleTool(source.id);
        if (this.inspectDevelopment(preview.root).snapshot !== preview.snapshot) throw Error('TOOL_CONFIG_CHANGED');
        if (old.config.origin !== 'development') {
          this.atomic(path.join(this.toolsDir, source.id + '-' + randomUUID() + '.backup.json'),
            { item: old.item, config: old.config });
        }
        old.item.enabled = false;
        this.commit(index);
      }
      const development = { ...source, registration: randomUUID() };
      return this.persist(index, { ...config, origin: 'development', development }, false, !old);
    } finally { release(); }
  }

  private reloadSource(config: ToolConfig) {
    const previous = config.development!;
    const { source } = this.inspectDevelopment(previous.root);
    // Legacy registrations can only acquire a split digest while all original bytes still match.
    if (source.id !== config.id || source.name !== config.providerModule ||
        source.dev !== previous.dev || source.ino !== previous.ino || source.entry !== previous.entry ||
        (previous.declarationDigest === undefined
          ? source.digest !== previous.digest
          : source.declarationDigest !== previous.declarationDigest)) {
      throw Error('TOOL_CONFIG_CHANGED');
    }
    return { ...source, registration: source.digest === previous.digest ? previous.registration : randomUUID() };
  }

  async changeDevelopment(id: string, revoke: boolean, runner: MotorToolRunnerService, timeoutMs = 30000) {
    const before = this.detail(this.loadIndexStrict(), id);
    const { config } = before;
    if (config.origin !== 'development' || !config.development) throw Error('INVALID_ORIGIN');
    this.assertRemovable(id, config);
    const executor = runner.getExecutor();
    if (executor.draining.has(id)) throw Error('TOOL_BUSY');
    const snapshot = JSON.stringify(before);
    const current = (index: ToolIndex) => {
      const detail = this.detail(index, id);
      if (JSON.stringify(detail) !== snapshot) throw Error('TOOL_CONFIG_CHANGED');
      return detail;
    };

    // Only close admission for this tool. Timeout leaves the live instance and disk untouched.
    executor.draining.add(id);
    try {
      const ledger = executor.invocations;
      for (const call of ledger.activeFor(id))
        if (call.state === 'waiting' && call.cancellable) ledger.cancel(call.invocationId);
      const until = Date.now() + timeoutMs;
      while (ledger.activeFor(id).length) {
        if (Date.now() >= until) throw Error('TOOL_BUSY');
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    } finally { executor.draining.delete(id); }

    current(this.loadIndexStrict());
    const development = revoke ? undefined : this.reloadSource(config);
    const registered = runner.isToolRegistered(id);
    // unloadSingleTool synchronously takes over the per-tool gate before its first await.
    if (registered) await runner.unloadSingleTool(id);
    try {
      if (development) {
        const verified = this.reloadSource(config);
        if (verified.digest !== development.digest) throw Error('TOOL_CONFIG_CHANGED');
      }
      this.write(index => {
        const { item, file } = current(index);
        if (revoke) this.removeDetail(index, item, file);
        else this.persist(index, { ...config, development }, false);
      });
    } catch (error) {
      const latest = this.loadIndexStrict();
      if (registered && latest.tools.some(t => t.id === id && t.enabled) &&
          JSON.stringify(this.detail(latest, id)) === snapshot && !runner.isToolRegistered(id))
        await runner.loadSingleTool(id);
      throw error;
    }
    return { id, enabled: false, revoked: revoke, restartRequired: !revoke };
  }

  // Project only management fields; never expose provider configuration or credentials.
  describeRegistration(id: string, runner?: MotorToolRunnerService) {
    const { item, config } = this.detail(this.loadIndexStrict(), id);
    const descriptor = this.describe(config);
    return {
      id, name: item.name, enabled: item.enabled,
      grants: !item.enabled && runner ? descriptor.capabilities.map(cap =>
        runner.getExecutor().invocations.policy.describe(descriptor, cap)) : undefined,
      removable: !this.isCoreProtected(id, config),
      version: config.version, origin: config.origin, category: config.category,
      description: config.description,
      dependencies: config.dependencies?.map(({ id, command, minVersion, required = true }) =>
        ({ id, command, minVersion, required })) ?? [],
      capabilities: config.capabilities.map(({ name, description, job, audience, risk, pathFields }) => ({
        audience, risk, pathFields,
        name, description, version: job?.version, planEnabled: job?.enabled === true,
      })),
    };
  }

  private excludedRoots(config: ToolConfig) {
    const dir = config.providerModule && this.resolver.packageDir(config.providerModule, config);
    if (config.providerModule && !dir) throw Error('PACKAGE_NOT_FOUND');
    return [...this.resolver.roots, ...(dir ? [dir] : [])];
  }
  checkDependencies(id: string) {
    const { config } = this.detail(this.loadIndexStrict(), id);
    return checkToolDependencies(config.dependencies, this.excludedRoots(config));
  }
  checkDependenciesAsync(id: string) {
    const { config } = this.detail(this.loadIndexStrict(), id);
    return checkToolDependenciesAsync(config.dependencies, this.excludedRoots(config));
  }
  setToolEnabled(id: string, enabled: boolean) {
    const before = enabled ? this.detail(this.loadIndexStrict(), id).config : undefined;
    if (before) {
      const checks = checkToolDependencies(before.dependencies, this.excludedRoots(before));
      const failure = dependencyFailure(checks);
      if (failure) throw Error(failure + ' ' + JSON.stringify(checks));
    }
    return this.write((index) => {
      const { item, config } = this.detail(index, id);
      if (before && JSON.stringify(config) !== JSON.stringify(before)) throw Error('TOOL_CONFIG_CHANGED');
      item.enabled = enabled;
      this.commit(index);
      return item;
    });
  }

  isCoreProtected(id: string, config?: ToolConfig) {
    return (
      ['pi-coding-tools', 'system-session-tools', 'example-hello'].includes(id) ||
      config?.origin === 'core'
    );
  }

  private assertRemovable(id: string, config?: ToolConfig) {
    if (this.isCoreProtected(id, config))
      throw Error('CORE_TOOL_PROTECTED');
  }

  private removeDetail(index: ToolIndex, item: ToolIndexItem, file: string) {
    assertWithinDir(path.join(this.toolsDir, 'tools'), file);
    const pos = index.tools.indexOf(item);
    index.tools.splice(pos, 1);
    this.commit(index);
    try {
      fs.unlinkSync(file);
    } catch (error) {
      index.tools.splice(pos, 0, item);
      this.commit(index);
      throw error;
    }
  }

  unregisterTool(id: string) {
    this.assertRemovable(id);
    return this.write((index) => {
      const { config, item, file } = this.detail(index, id);
      this.assertRemovable(id, config);
      this.removeDetail(index, item, file);
      return true;
    });
  }

  async manageTool(id: string, action: 'enable' | 'disable' | 'remove', runner: MotorToolRunnerService, authorization?: {version?: unknown; grants?: unknown}) {
    // Never hold the cross-process lock while waiting on a dependency process.
    if (runner.getExecutor().draining.has(id)) throw Error('TOOL_BUSY');
    const before = this.detail(this.loadIndexStrict(), id);
    const snapshot = JSON.stringify(before);
    if (action === 'enable') {
      const checks = await checkToolDependenciesAsync(
        before.config.dependencies,
        this.excludedRoots(before.config),
      );
      const failure = dependencyFailure(checks);
      if (failure) throw Error(failure);
      if (!before.item.enabled && runner.isToolRegistered(id)) {
        if (JSON.stringify(this.detail(this.loadIndexStrict(), id)) !== snapshot) throw Error('TOOL_CONFIG_CHANGED');
        await runner.unloadSingleTool(id);
      }
    }
    // Fail fast on contention: another HTTP request may need this event loop to release the lock.
    const release = this.acquireLock(0);
    try {
      const index = this.loadIndexStrict();
      const current = this.detail(index, id);
      if (JSON.stringify(current) !== snapshot) throw Error('TOOL_CONFIG_CHANGED');
      const { item, config, file } = current;
      const registered = runner.isToolRegistered(id);
      if (action === 'enable') {
        if (authorization) {
          if (item.enabled || registered || authorization.version !== config.version)
            throw Error('TOOL_CONFIG_CHANGED');
          runner.getExecutor().invocations.policy.applyEnableGrants(this.describe(config), authorization.grants);
        }
        if (!item.enabled) {
          item.enabled = true;
          this.commit(index);
        }
        if (!registered) {
          try {
            await runner.loadSingleTool(id);
          } catch (error) {
            item.enabled = false;
            this.commit(index);
            throw error;
          }
        }
      } else {
        if (action === 'remove') this.assertRemovable(id, config);
        await runner.unloadSingleTool(id);
        try {
          if (action === 'remove') this.removeDetail(index, item, file);
          else {
            item.enabled = false;
            this.commit(index);
          }
        } catch (error) {
          if (registered) {
            try {
              await runner.loadSingleTool(id);
            } catch {
              // If the provider itself can no longer start, converge on disabled when storage recovers.
              const persisted = this.loadIndexStrict();
              const entry = persisted.tools.find(tool => tool.id === id);
              if (entry?.enabled) {
                entry.enabled = false;
                this.commit(persisted);
              }
              throw Error('TOOL_RESTORE_FAILED');
            }
          }
          throw error;
        }
      }
      return { id, enabled: action === 'enable', removed: action === 'remove' };
    } finally {
      release();
    }
  }
  removeTool(id: string) {
    return this.unregisterTool(id);
  }
  saveToolConfig(config: ToolConfig) {
    if (config.development || config.origin === 'development') throw Error('INVALID_ORIGIN');
    return this.write((index) => {
      if (index.tools.some(t => t.id === config.id) && this.detail(index, config.id).config.development)
        throw Error('INVALID_ORIGIN');
      this.persist(index, config, index.tools.find((t) => t.id === config.id)?.enabled ?? false);
      return true;
    });
  }
  updateIndex(id: string, name: string, enabled: boolean, configFile: string) {
    this.write((index) => {
      assertToolId(id);
      if (configFile !== 'tools/' + id + '.json') throw Error('INVALID_CONFIG');
      const { item } = this.detail(index, id);
      if (enabled && !item.enabled) throw Error('USE_SET_TOOL_ENABLED');
      Object.assign(item, { name, enabled });
      this.commit(index);
    });
  }

  /**
   * 将 ToolConfig 转换为 ToolInstance
   */
  /** Capture the same immutable registration for discovery and execution. */
  catalog(providers: BuiltinToolProvider[], only?: string) {
    const index = only ? this.loadIndexStrict() : this.loadIndex();
    return index.tools.flatMap(item => {
      if (!item.enabled || (only && item.id !== only)) return [];
      try {
        const config = this.loadToolConfig(item.configFile);
        if (!config || config.id !== item.id) return [];
        const descriptor = this.describe(config);
        if (!this.contractRegistry.validateTool(descriptor).ok) throw Error('INVALID_CONTRACT');
        const factory = async () => {
          const provider = config.providerModule ? await this.loadProviderFromModule(
            config.providerModule, config.providerExport, item.id, config.origin, config.development, true) : undefined;
          if (config.providerModule && provider?.providerId !== item.id) throw Error('TOOL_UNAVAILABLE');
          return this.toToolInstance(structuredClone(config), provider ? [provider] : providers);
        };
        return [{ descriptor, factory }];
      } catch {
        this.logger.warn('跳过无效工具声明 ' + item.id);
        return [];
      }
    });
  }

  private describe(config: ToolConfig): ToolDescriptor {
    validateService(config);
    const capabilities: ToolCapability[] = config.capabilities.map((cap) => ({
      name: cap.name,
      description: cap.description,
      service: cap.service,
      resources: serviceResources(config, cap.resources),
      audience: cap.audience, risk: cap.risk, pathFields: cap.pathFields,
      job: cap.job,
      parametersSchema: cap.parameters as Record<string, unknown>,
      returnsSchema: cap.returns as Record<string, unknown>,
    }));

    const events: ToolEvent[] = (config.events || []).map((ev) => ({
      name: ev.name,
      description: ev.description,
      payloadSchema: ev.payloadSchema,
    }));

    const interfaces: ToolInterface[] = (config.interfaces || []).map((iface) => ({
      name: iface.name,
      type: iface.type,
      endpoint: iface.endpoint,
      port: iface.port,
      path: iface.path,
      auth: iface.auth,
      description: iface.description,
    }));

    const lifecycle: ToolLifecycleCommands | undefined = config.lifecycle
      ? {
          start: config.lifecycle.start,
          startCwd: config.lifecycle.startCwd,
          stop: config.lifecycle.stop,
          restart: config.lifecycle.restart,
          env: config.lifecycle.env,
        }
      : undefined;

    const healthCheck: HealthCheckConfig | undefined = config.healthCheck
      ? {
          type: config.healthCheck.type,
          endpoint: config.healthCheck.endpoint,
          command: config.healthCheck.command,
          intervalMs: config.healthCheck.intervalMs,
          timeoutMs: config.healthCheck.timeoutMs,
          maxRetries: config.healthCheck.maxRetries,
        }
      : undefined;

    // 基础描述符
    if (config.idleTtlMs !== undefined && (!Number.isSafeInteger(config.idleTtlMs) ||
        config.idleTtlMs < 0 || config.idleTtlMs > 2147483647)) throw Error('INVALID_CONFIG');
    return {
      service: config.service,
      idleTtlMs: config.idleTtlMs, keepAlive: config.keepAlive === true,
      id: config.id,
      name: config.name,
      version: config.version,
      description: config.description,
      type: config.type as ToolType,
      filePath: config.path,
      lifecycle,
      capabilities,
      interfaces,
      config: config.config || {},
      healthCheck,
      events,
      providerModule: config.providerModule,
      providerExport: config.providerExport,
      category: config.category,
      contractVersion: config.contractVersion,
      origin: config.origin,
      developmentRegistration: config.development?.registration,
      dependencies: config.dependencies,
    };

  }

  private toToolInstance(config: ToolConfig, builtinProviders: BuiltinToolProvider[] = []): ToolInstance {
    const descriptor = this.describe(config);
    // 如果是 builtin 类型，尝试使用 provider
    if (descriptor.type === 'builtin') {
      const provider = builtinProviders.find((p) => p.providerId === descriptor.id);
      if (provider) {
        this.logger.debug(`为工具 ${descriptor.id} 匹配到内置 Provider`);
        return provider.createInstance(descriptor);
      }
    }

    // 根据工具类型实现默认 execute (shell/process/builtin-fallback)
    const toolType = descriptor.type;
    let executeImpl: ToolInstance['execute'];

    switch (toolType) {
      case 'shell':
        // Shell 类型：执行配置中的 command 模板
        executeImpl = async (capability, params) => {
          const commandTemplate = (config as any).command;
          if (!commandTemplate) {
            return {
              success: false,
              error: {
                code: 'NO_SHELL_COMMAND',
                message: `工具 ${config.id} 未配置 shell command`,
              },
            };
          }
          // 替换模板变量 {{paramName}} 为实际参数
          let command = commandTemplate;
          for (const [key, value] of Object.entries(params)) {
            command = command.replace(new RegExp(`\\{\\{${key}\\}\\}`, 'g'), String(value));
          }
          return new Promise((resolve) => {
            const child = spawn(command, { shell: true });
            let stdout = '';
            let stderr = '';
            child.stdout.on('data', (data) => {
              stdout += data.toString();
            });
            child.stderr.on('data', (data) => {
              stderr += data.toString();
            });
            child.on('close', (code) => {
              resolve({
                success: code === 0,
                data: stdout.trim() || undefined,
                error:
                  code !== 0
                    ? {
                        code: 'SHELL_ERROR',
                        message: stderr.trim() || `命令退出码: ${code}`,
                      }
                    : undefined,
              });
            });
            child.on('error', (err) => {
              resolve({
                success: false,
                error: { code: 'SHELL_ERROR', message: err.message },
              });
            });
          });
        };
        break;

      case 'process':
        // Process 类型：通过接口调用
        executeImpl = async (capability, params) => {
          // 找到 capability 对应的接口
          const capabilityConfig = config.capabilities.find((c) => c.name === capability);
          const interfaceName = capabilityConfig?.interface;
          const iface = config.interfaces?.find((i) => i.name === interfaceName);

          if (!iface) {
            return {
              success: false,
              error: {
                code: 'INTERFACE_NOT_FOUND',
                message: `能力 ${capability} 未找到对应的接口配置`,
              },
            };
          }

          // 根据接口类型调用
          switch (iface.type) {
            case 'http':
              return this.callHttpInterface(iface, params, capability);
            case 'stdin':
              return this.callStdinInterface(iface, params, capability);
            default:
              return {
                success: false,
                error: {
                  code: 'UNSUPPORTED_INTERFACE',
                  message: `接口类型 ${iface.type} 暂不支持`,
                },
              };
          }
        };
        break;

      case 'builtin':
      default:
        executeImpl = async () => ({
          success: false,
          error: {
            code: 'NOT_IMPLEMENTED',
            message: `工具 ${config.id} 未实现 execute 方法 (Builtin Provider 未匹配)`,
          },
        });
        break;
    }

    return {
      descriptor,
      status: 'idle' as ToolStatus,
      initialize: undefined,
      execute: executeImpl,
      destroy: undefined,
    };
  }

  /**
   * 创建示例工具配置
   */
  private async createSampleTools(): Promise<void> {
    const sampleTools: ToolConfig[] = [
      {
        id: 'example-hello',
        name: 'Hello World 示例',
        version: '1.0.0',
        description: '一个简单的示例工具，展示工具配置格式',
        type: 'builtin',
        enabled: false, // 默认禁用
        capabilities: [
          {
            name: 'hello.greet',
            description: '打招呼',
            parameters: {
              name: { type: 'string', required: false, default: 'World', description: '被问候的名字' },
            },
          },
        ],
      },
      {
        id: 'pi-coding-tools',
        name: 'System Coding Tools',
        version: '1.0.0',
        description: 'pi-coding-agent 提供的代码能力 (read/bash/edit/ls 等)',
        type: 'builtin',
        enabled: true,
        capabilities: [
          { name: 'read', description: 'Read file content' },
          { name: 'bash', description: 'Execute shell commands' },
          { name: 'edit', description: 'Edit file content with search/replace' },
          { name: 'write', description: 'Write or overwrite file content' },
          { name: 'ls', description: 'List files and directories' },
          { name: 'grep', description: 'Search for text patterns in files' },
          { name: 'find', description: 'Find files by name' },
        ],
        config: {
          cwd: process.cwd(),
        },
      },
      {
        id: 'system-session-tools',
        name: 'System Session Tools',
        version: '1.0.0',
        description: '系统会话管理工具',
        type: 'builtin',
        enabled: true,
        capabilities: [
          {
            name: 'get_session_meta',
            description: 'Read agent session metadata by sessionId.',
            parameters: {
              sessionId: { type: 'string', required: false, description: '会话 ID' },
            },
          },
        ],
      },
    ];

    for (const config of sampleTools) {
      const configFile = `tools/${config.id}.json`;
      const configPath = path.join(this.toolsDir, configFile);

      if (!fs.existsSync(configPath)) {
        // 详情文件不含 enabled（单一真相源在 index.json）
        this.write((index) => {
          if (!fs.existsSync(configPath)) this.persist(index, config, config.enabled ?? false, true);
        });
        this.logger.log(`创建示例工具配置: ${config.id}`);
      }
    }

    // 注意：独立包工具（如 cmux）的配置同步不在启动时自动做，
    // 由 motor.tool.install 命令在「安装/升级工具包」时显式触发。
    // 这样用户磁盘的 enabled 等运行时状态不会被无故重置。
  }

  /**
   * 安装/同步工具包配置 —— 由 motor.tool.install 命令调用。
   *
   * 按 toolId 从已注册的工具配置里查 providerModule，再从包内 config/<id>.json
   * 同步到用户磁盘。覆盖配置结构（capabilities/config 等），**保留磁盘已有 enabled**
   * （首次安装用包默认值）。
   *
   * 不在 backend 启动时自动调用 —— 安装是用户显式动作，避免运行时状态被重置。
   *
   * @returns { success, data?: {firstInstall, enabled, capabilities}, error? }
   */
  async installToolConfig(toolId: string): Promise<{
    success: boolean;
    data?: { firstInstall: boolean; enabled: boolean; capabilities: number; moduleName: string };
    error?: { code: string; message: string };
  }> {
    // 1. 从磁盘已有的工具配置读 providerModule（确定包名）
    const index = this.loadIndexStrict();
    const indexItem = index.tools.find((t) => t.id === toolId);
    let moduleName: string | undefined;
    if (indexItem) {
      const cfg = this.loadToolConfig(indexItem.configFile);
      moduleName = cfg?.providerModule;
    }
    if (!moduleName) {
      // 磁盘无配置或无 providerModule → 工具不是独立包工具
      return {
        success: false,
        error: {
          code: 'NOT_PACKAGE_TOOL',
          message: `工具 ${toolId} 未在磁盘登记 providerModule，无法同步（仅支持独立包工具）`,
        },
      };
    }

    return this.syncPackageToolConfig(moduleName, toolId);
  }

  /**
   * 从独立工具包内的 config/<id>.json 同步到用户磁盘。
   *
   * 覆盖策略：配置结构（capabilities / config / description 等）覆盖为包的最新版，
   * 但 **enabled 字段保留用户磁盘已有值**（启用状态是用户的运行时开关，
   * 不应被包的出厂默认值重置；首次生成时禁用）。
   *
   * @param moduleName 包名（在 backend dependencies 或插件根目录中可被解析）
   * @param toolId 工具 id（同时是 config 文件名 <id>.json）
   */
  async syncPackageToolConfig(
    moduleName: string,
    toolId: string,
  ): Promise<{
    success: boolean;
    data?: { firstInstall: boolean; enabled: boolean; capabilities: number; moduleName: string };
    error?: { code: string; message: string };
  }> {
    return this.write((index) => {
      const existing = index.tools.find((t) => t.id === toolId);
      const current = existing ? this.detail(index, toolId).config : undefined;
      if (current && current.providerModule !== moduleName) throw Error('INVALID_PACKAGE');
      const origin = current?.origin ?? 'bundled';
      const dir = this.resolver.packageDir(moduleName, { origin });
      if (!dir) return { success: false, error: { code: 'PACKAGE_NOT_FOUND', message: moduleName } };
      const config = preflight(dir, toolId, moduleName, false,
        origin === 'installed' && this.resolver.isLinkedPackage(moduleName, dir));
      const enabled = existing?.enabled ?? false;
      this.persist(index, { ...config, origin }, enabled, !existing);
      return {
        success: true,
        data: { firstInstall: !existing, enabled, capabilities: config.capabilities.length, moduleName },
      };
    });
  }

  /**
   * 调用 HTTP 接口
   */
  private async callHttpInterface(
    iface: ToolInterfaceConfig,
    params: Record<string, unknown>,
    capability: string,
  ): Promise<{ success: boolean; data?: unknown; error?: { code: string; message: string } }> {
    return new Promise((resolve) => {
      const endpoint = iface.endpoint;
      if (!endpoint) {
        resolve({
          success: false,
          error: { code: 'NO_ENDPOINT', message: 'HTTP 接口未配置 endpoint' },
        });
        return;
      }

      const url = new URL(endpoint);
      const client = url.protocol === 'https:' ? require('https') : require('http');

      const postData = JSON.stringify(params);
      const options: http.RequestOptions = {
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(postData),
        },
      };

      // 添加认证头
      if (iface.auth === 'bearer' && (iface as any).token) {
        options.headers!['Authorization'] = `Bearer ${(iface as any).token}`;
      } else if (iface.auth === 'basic' && (iface as any).username) {
        const credentials = Buffer.from(
          `${(iface as any).username}:${(iface as any).password || ''}`,
        ).toString('base64');
        options.headers!['Authorization'] = `Basic ${credentials}`;
      }

      const req = client.request(options, (res) => {
        let data = '';
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            resolve({
              success: res.statusCode !== undefined && res.statusCode < 400,
              data: parsed,
              error:
                res.statusCode !== undefined && res.statusCode >= 400
                  ? { code: 'HTTP_ERROR', message: `HTTP ${res.statusCode}: ${data}` }
                  : undefined,
            });
          } catch {
            resolve({
              success: res.statusCode !== undefined && res.statusCode < 400,
              data: data,
              error:
                res.statusCode !== undefined && res.statusCode >= 400
                  ? { code: 'HTTP_ERROR', message: `HTTP ${res.statusCode}: ${data}` }
                  : undefined,
            });
          }
        });
      });

      req.on('error', (err) => {
        resolve({
          success: false,
          error: { code: 'HTTP_ERROR', message: err.message },
        });
      });

      req.setTimeout(30000, () => {
        req.destroy();
        resolve({
          success: false,
          error: { code: 'TIMEOUT', message: 'HTTP 请求超时' },
        });
      });

      req.write(postData);
      req.end();
    });
  }

  /**
   * 调用 stdin 接口（用于 Motor 启动的本地进程）
   */
  private async callStdinInterface(
    iface: ToolInterfaceConfig,
    params: Record<string, unknown>,
    capability: string,
  ): Promise<{ success: boolean; data?: unknown; error?: { code: string; message: string } }> {
    return new Promise((resolve) => {
      // stdin 接口需要进程已通过 lifecycle 启动
      // 目前通过 tool-registry 获取运行中的进程
      // 简化实现：直接返回错误，提示需要通过 process 类型工具的 lifecycle 管理进程
      resolve({
        success: false,
        error: {
          code: 'STDIN_NOT_IMPLEMENTED',
          message: 'stdin 接口调用需要在 tool-registry 中实现进程管理，当前请使用 HTTP 接口',
        },
      });
    });
  }
}
