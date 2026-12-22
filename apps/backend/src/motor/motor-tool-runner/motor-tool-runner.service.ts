/**
 * Motor Tool Runner — 主服务
 *
 * 负责模块初始化、工具注册、消息处理
 */
import { Injectable, Logger, OnModuleInit, OnModuleDestroy, Optional } from '@nestjs/common';
import { ToolRuntime } from './core/tool-runtime';
import { ToolRegistry } from './core/tool-registry';
import { ToolExecutor } from './core/tool-executor';
import { MotorGateway } from './neural/motor-gateway';
import { ToolHandler } from './neural/tool-handler';
import {
  MOTOR_TOOL_RUNNER_ACTOR,
  MOTOR_TOPICS,
  ToolInstance,
  ToolResult,
  BuiltinToolProvider,
  AsyncEventSource,
} from './core/tool-descriptor';
import type { BusMessage } from '@/neural/interfaces';
import type {
  InternalCommandHandler,
  InternalCommandContext,
} from '@/neural/neural-http/neural-http.service';
import { NeuralHttpService } from '@/neural/neural-http/neural-http.service';
import { ToolConfigService } from '@/motor/tool-config/tool-config.service';
import { PiCodingProvider } from './providers/pi-coding-provider';
import { SystemSessionProvider } from './providers/system-session-provider';

@Injectable()
export class MotorToolRunnerService implements OnModuleInit, OnModuleDestroy, InternalCommandHandler {
  private readonly logger = new Logger(MotorToolRunnerService.name);

  /** 已注册的内置工具提供者 */
  private readonly builtinProviders: BuiltinToolProvider[] = [];

  /** toolId → 异步事件源（工具注册时启动，注销时停止） */
  private readonly eventSources = new Map<string, AsyncEventSource>();

  constructor(
    private readonly registry: ToolRegistry,
    private readonly executor: ToolExecutor,
    private readonly gateway: MotorGateway,
    private readonly handler: ToolHandler,
    private readonly httpService: NeuralHttpService,
    private readonly piCodingProvider: PiCodingProvider,
    private readonly systemSessionProvider: SystemSessionProvider,
    @Optional() private readonly toolConfigService?: ToolConfigService,
  ) {}

  async onModuleInit(): Promise<void> {
    this.logger.log('Motor Tool Runner 初始化...');

    // 注册内置工具提供者
    this.registerBuiltinProvider(this.piCodingProvider);
    this.registerBuiltinProvider(this.systemSessionProvider);

    await this.toolConfigService?.initialize();

    // 注册 Motor Actor
    this.gateway.register();

    // 注册自身为内部命令处理器
    this.httpService.registerCommandHandler(this);

    // 从配置文件加载工具
    await this.loadToolsFromConfig();

    this.logger.log('Motor Tool Runner 初始化完成');
  }

  /**
   * 注册内置工具提供者
   */
  registerBuiltinProvider(provider: BuiltinToolProvider): void {
    this.builtinProviders.push(provider);
    this.logger.log(`内置工具提供者已注册: ${provider.providerId}`);
  }

  /**
   * 从配置文件加载工具
   */
  private async loadToolsFromConfig(): Promise<void> {
    if (!this.toolConfigService) {
      this.logger.debug('ToolConfigService 不可用，跳过配置加载');
      return;
    }

    try {
      const tools = this.toolConfigService.catalog(this.builtinProviders);
      for (const { descriptor, factory } of tools) {
        const tool = new ToolRuntime(
          descriptor,
          factory,
          this.executor.pool,
          !!descriptor.events?.length || !!descriptor.keepAlive,
        );
        await this.registerTool(tool);
        if (this.executor.invocations.processes.paused(descriptor.id)) {
          await tool.pause();
        } else if (tool.resident && !this.executor.inspectInstance(descriptor.id).fenced) {
          try {
            await tool.use((instance) => this.startEventSource(instance));
          } catch {
            tool.status = 'error';
            this.logger.warn('常驻工具加载失败 ' + descriptor.id);
          }
        }
        this.logger.log(`从配置加载工具: ${tool.descriptor.id} (${tool.descriptor.type})`);
      }
      this.logger.log(`配置加载完成，共 ${tools.length} 个工具`);
    } catch (error) {
      this.logger.error(`加载工具配置失败: ${error}`);
    }
  }

  private async reloadIdleCatalog() {
    const tools = this.registry.getAllInstances();
    for (const tool of tools) {
      const id = tool.descriptor.id;
      const state = this.executor.inspectInstance(id);
      if (
        this.executor.draining.has(id) ||
        this.executor.hasInFlight(id) ||
        state.activeCount ||
        state.interactiveWaitingCount ||
        state.drainingCount ||
        state.fenced ||
        (tool instanceof ToolRuntime && tool.busy())
      )
        throw Error('TOOL_BUSY');
    }
    for (const tool of tools) this.executor.draining.add(tool.descriptor.id);
    try {
      for (const tool of tools) await this.unregisterTool(tool.descriptor.id);
    } finally {
      for (const tool of tools) this.executor.draining.delete(tool.descriptor.id);
    }
    await this.loadToolsFromConfig();
  }

  async onModuleDestroy(): Promise<void> {
    this.logger.log('Motor Tool Runner 关闭...');

    // 清理所有已注册的工具
    const tools = this.registry.listDescriptors();
    for (const tool of tools) {
      try {
        await this.unregisterTool(tool.id);
      } catch {
        this.logger.warn('工具未确认退出，交由下次对账 ' + tool.id);
      }
    }

    // 兜底：停止所有事件源（unregisterTool 应已停，这里防漏）
    for (const toolId of Array.from(this.eventSources.keys())) {
      await this.stopEventSource(toolId);
    }

    this.logger.log('Motor Tool Runner 已关闭');
  }

  /**
   * 注册工具
   */
  async registerTool(tool: ToolInstance): Promise<void> {
    await this.registry.register(tool);
    this.gateway.registerToolCapabilities(tool);
    // 若工具提供异步事件源，启动它并转发到总线
    await this.startEventSource(tool);
    this.logger.log(`工具已注册: ${tool.descriptor.id}`);
  }

  isToolRegistered(toolId: string) {
    return this.registry.has(toolId);
  }
  isToolLoaded(toolId: string) {
    return this.registry.loaded(toolId);
  }

  runtimeStatus(id: string) {
    const tool = this.registry.get(id);
    const ledger = this.executor.invocations;
    const instance = tool instanceof ToolRuntime ? tool.current : tool;
    return {
      ...ledger.processes.review(id),
      paused: ledger.processes.paused(id),
      loaded: this.isToolLoaded(id),
      status: tool?.status ?? 'unloaded',
      resident: tool instanceof ToolRuntime ? tool.resident : false,
      idleTtlMs: tool?.descriptor.idleTtlMs ?? 300000,
      eventSourceActive: this.eventSources.has(id),
      ownership: instance?.ownership,
      calls: ledger.activeFor(id),
    };
  }

  activeRuntimes() {
    return this.registry
      .listDescriptors()
      .map((d) => ({ id: d.id, name: d.name, category: d.category, ...this.runtimeStatus(d.id) }))
      .filter(
        (r) =>
          r.loaded ||
          r.paused ||
          r.fenced ||
          r.calls.length > 0 ||
          r.pending.length > 0 ||
          r.owned !== null ||
          ['loading', 'releasing', 'running', 'error'].includes(r.status),
      );
  }

  async loadSingleTool(toolId: string) {
    if (!this.toolConfigService) throw Error('TOOL_CONFIG_UNAVAILABLE');
    if (!toolId) throw Error('INVALID_TOOL_ID');
    if (this.registry.get(toolId)) throw Error('TOOL_ALREADY_LOADED');
    if (this.executor.inspectInstance(toolId).fenced) throw Error('TOOL_BUSY');
    const entry = this.toolConfigService.catalog(this.builtinProviders, toolId)[0];
    if (!entry || entry.descriptor.id !== toolId) throw Error('TOOL_UNAVAILABLE');
    const tool = new ToolRuntime(
      entry.descriptor,
      entry.factory,
      this.executor.pool,
      !!entry.descriptor.events?.length || !!entry.descriptor.keepAlive,
    );
    try {
      await this.registerTool(tool);
      if (tool.resident) await tool.use((instance) => this.startEventSource(instance));
      this.executor.invocations.processes.pause(toolId, false);
      return tool;
    } catch (error) {
      if (this.registry.get(toolId) === tool) await this.unregisterTool(toolId);
      throw error;
    }
  }

  async unloadSingleTool(toolId: string) {
    const runtime = this.registry.get(toolId);
    if (this.executor.draining.has(toolId) || (runtime instanceof ToolRuntime && runtime.busy()))
      throw Error('TOOL_BUSY');
    const state = this.executor.inspectInstance(toolId);
    if (state.activeCount || state.drainingCount || state.fenced || this.executor.hasInFlight(toolId)) {
      throw Error('TOOL_BUSY');
    }
    if (runtime && !(runtime instanceof ToolRuntime)) runtime.status = 'stopped';
    this.executor.draining.add(toolId);
    try {
      await this.unregisterTool(toolId);
    } finally {
      this.executor.draining.delete(toolId);
    }
  }

  async unregisterTool(toolId: string): Promise<void> {
    await this.stopEventSource(toolId);
    await this.registry.unregister(toolId);
    this.gateway.unregisterToolCapabilities(toolId);
    this.logger.log(`工具已注销: ${toolId}`);
  }

  /**
   * 启动工具的异步事件源（若有）。
   *
   * 工具产生的每个事件转发到 Neural Core 总线：
   * topic = motor.tool.<toolId>.event.<eventName>
   * 订阅方（brain/展示方）订阅该 topic 即可收到。
   */
  private async startEventSource(tool: ToolInstance): Promise<void> {
    if (typeof tool.getEventSource !== 'function') return;
    const toolId = tool.descriptor.id;
    try {
      const source = tool.getEventSource();
      await source.start(async (eventName, payload) => {
        const topic = `motor.tool.${toolId}.event.${eventName}`;
        await this.gateway.emit(topic, payload);
      });
      this.eventSources.set(toolId, source);
      this.logger.log(`异步事件源已启动: ${toolId} → motor.tool.${toolId}.event.*`);
    } catch (error) {
      this.logger.error(`启动事件源失败 ${toolId}`);
      throw Error('EVENT_SOURCE_FAILED');
    }
  }

  /** 停止工具的异步事件源 */
  private async stopEventSource(toolId: string): Promise<void> {
    const source = this.eventSources.get(toolId);
    if (!source) return;
    try {
      await source.stop();
    } catch {
      this.executor.pool.installFence('event:' + toolId, 'instance:' + toolId, '事件源未确认退出');
      throw Error('TOOL_BUSY');
    }
    this.eventSources.delete(toolId);
  }

  /**
   * 获取工具注册表（供其他模块使用）
   */
  getRegistry(): ToolRegistry {
    return this.registry;
  }

  /**
   * 获取执行器（供其他模块使用）
   */
  getExecutor(): ToolExecutor {
    return this.executor;
  }

  // ──────────────────────────────────────────────
  // InternalCommandHandler 实现
  async startRuntime(id: string, force = false) {
    if (this.executor.inspectInstance(id).fenced || this.executor.draining.has(id)) throw Error('TOOL_BUSY');
    const runtime = this.registry.get(id);
    if (runtime instanceof ToolRuntime && runtime.busy()) throw Error('TOOL_BUSY');
    if (runtime instanceof ToolRuntime && runtime.current?.ownership === 'attached' && force)
      throw Error('ATTACHED_ONLY');
    const result = await this.handler.handleStart(id, { force });
    if (result.success) {
      if (runtime instanceof ToolRuntime && runtime.current && !this.eventSources.has(id))
        await this.startEventSource(runtime.current);
      this.executor.invocations.processes.pause(id, false);
    }
    return result;
  }

  async stopRuntime(id: string, mode?: 'drain' | 'cancel', confirm?: boolean): Promise<ToolResult> {
    const tool = this.registry.get(id);
    if (!tool || this.executor.draining.has(id)) throw Error('TOOL_UNAVAILABLE');
    if (this.executor.inspectInstance(id).fenced) throw Error('TOOL_BUSY');
    const ledger = this.executor.invocations;
    const calls = ledger.activeFor(id);
    const busy = () => ledger.activeFor(id).length > 0 || (tool instanceof ToolRuntime && tool.busy());
    if (
      busy() &&
      mode !== 'drain' &&
      !(mode === 'cancel' && confirm === true && calls.every((c) => c.cancellable))
    )
      return {
        success: false,
        data: { calls },
        error: { code: 'TOOL_BUSY', message: '请确认排空或取消在途调用' },
      };
    this.executor.draining.add(id);
    try {
      if (mode === 'cancel' && confirm === true) for (const call of calls) ledger.cancel(call.invocationId);
      const deadline = Date.now() + 30000;
      while (busy()) {
        if (Date.now() >= deadline) throw Error('TOOL_BUSY');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await this.stopEventSource(id);
      const result = await this.handler.handleStop(id);
      if (result.success) ledger.processes.pause(id, true);
      return result;
    } finally {
      this.executor.draining.delete(id);
    }
  }

  // ──────────────────────────────────────────────

  /**
   * 判断是否能处理该 topic
   */
  canHandle(topic: string): boolean {
    return topic.startsWith('motor.tool');
  }

  /**
   * 处理内部命令
   */
  async handleCommand(
    message: BusMessage,
    context?: InternalCommandContext,
  ): Promise<{ success: boolean; data?: unknown; msg?: string }> {
    const owner = context?.transport === 'http' && context.trustedHost === true;
    if (!owner && context?.transport !== 'in-process') return { success: false, msg: 'PERMISSION_DENIED' };
    this.logger.log(`[handleCommand] 收到命令: topic=${message.topic}`);

    switch (message.topic) {
      case MOTOR_TOPICS.TOOL_EXECUTE: {
        const payload = (
          message.payload && typeof message.payload === 'object' && !Array.isArray(message.payload)
            ? message.payload
            : {}
        ) as {
          tool?: string;
          capability: string;
          parameters?: Record<string, unknown>;
          sessionId?: string;
          signal?: AbortSignal;
          interactiveWaitTimeoutMs?: number;
        };
        const result = await this.handler.handleExecute(
          {
            tool: payload.tool,
            capability: payload.capability,
            parameters: payload.parameters,
            sessionId: payload.sessionId,
            signal: payload.signal,
            interactiveWaitTimeoutMs: payload.interactiveWaitTimeoutMs,
          },
          owner,
        );
        return { success: result.success, data: result };
      }

      case MOTOR_TOPICS.TOOL_LIST: {
        const payload = message.payload as { detailed?: boolean; category?: string } | undefined;
        const result = this.handler.handleList(payload, owner);
        return { success: true, data: result };
      }

      case MOTOR_TOPICS.TOOL_STATUS: {
        const payload = message.payload as { toolId?: string };
        const result = this.handler.handleStatus(payload.toolId);
        return { success: true, data: result };
      }

      case MOTOR_TOPICS.TOOL_START: {
        const payload = message.payload as { toolId: string; force?: boolean };
        const result = await this.startRuntime(payload.toolId, payload.force);
        return { success: result.success, data: result };
      }

      case MOTOR_TOPICS.TOOL_STOP: {
        const payload = message.payload as { toolId: string; mode?: 'drain' | 'cancel'; confirm?: boolean };
        const result = await this.stopRuntime(payload.toolId, payload.mode, payload.confirm);
        return { success: result.success, data: result };
      }

      case MOTOR_TOPICS.TOOL_RESTART: {
        const payload = message.payload as { toolId: string };
        if (this.runtimeStatus(payload.toolId).ownership === 'attached') throw Error('ATTACHED_ONLY');
        const stopped = await this.stopRuntime(payload.toolId);
        const result = stopped.success ? await this.startRuntime(payload.toolId, true) : stopped;
        return { success: result.success, data: result };
      }

      case MOTOR_TOPICS.TOOL_RELOAD: {
        await this.reloadIdleCatalog();
        return { success: true, data: { message: '工具配置已重新加载' } };
      }

      case MOTOR_TOPICS.TOOL_INSTALL: {
        // 安装/同步工具包配置：从独立包的 config/<id>.json 同步到用户磁盘，然后 reload
        const payload = message.payload as { toolId: string };
        if (!payload?.toolId) {
          return { success: false, msg: '缺少 toolId 参数' };
        }
        if (!this.toolConfigService) {
          return { success: false, msg: 'ToolConfigService 不可用，无法安装' };
        }
        const result = await this.toolConfigService.installToolConfig(payload.toolId);
        if (!result.success) {
          return { success: false, data: result };
        }
        // 同步成功后 reload，让新配置生效
        await this.reloadIdleCatalog();
        return { success: true, data: result };
      }

      default:
        return { success: false, msg: `Motor 无法处理 topic: ${message.topic}` };
    }
  }
}
