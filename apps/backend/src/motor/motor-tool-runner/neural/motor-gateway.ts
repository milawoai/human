/**
 * Motor Tool Runner — Neural Core 网关
 *
 * 负责与 Neural Core 通信：注册 Actor/Capability、发送事件
 */
import { Injectable, Logger } from '@nestjs/common';
import { NeuralCoreService } from '@/neural/neural-core/neural-core.service';
import { NeuralWsGateway } from '@/neural/neural-ws/neural-ws.gateway';
import { Capability, BusMessage, ActorRef } from '@/neural/interfaces';
import {
  MOTOR_TOOL_RUNNER_ACTOR,
  MOTOR_TOPICS,
  ToolInstance,
} from '@/motor/motor-tool-runner/core/tool-descriptor';

@Injectable()
export class MotorGateway {
  private readonly logger = new Logger(MotorGateway.name);

  constructor(
    private readonly coreService: NeuralCoreService,
    private readonly wsGateway: NeuralWsGateway,
  ) {}

  /**
   * 注册 Motor Tool Runner 为内部 Actor
   *
   * 同时注册全局管理类 Capability（reload/start/stop/restart），
   * 使这些命令能经 Neural Core trigger 路由到 handleCommand。
   * 这些 capability 不绑具体工具 id，按 topic 直接匹配。
   */
  register(): void {
    this.coreService.registerInternalActor(MOTOR_TOOL_RUNNER_ACTOR);
    this.registerManagementCapabilities();
    this.logger.log(`Motor Tool Runner Actor 注册: ${MOTOR_TOOL_RUNNER_ACTOR.actorId}`);
  }

  /**
   * 注册全局管理类 Capability（reload/start/stop/restart）
   *
   * 不同于 registerToolCapabilities（每个工具一项，挂 motor.tool.execute/list/status），
   * 管理命令是 motor 级别的，按各自 topic 直接路由，id 用 motor.tool.<verb> 形式。
   * kinds 同时含 command 和 query，使 trigger 的 command 与 query 分支都能路由。
   */
  registerManagementCapabilities(): void {
    const mgmtTopics = [
      MOTOR_TOPICS.TOOL_RELOAD,
      MOTOR_TOPICS.TOOL_START,
      MOTOR_TOPICS.TOOL_STOP,
      MOTOR_TOPICS.TOOL_RESTART,
      MOTOR_TOPICS.TOOL_INSTALL,
    ];
    const capabilities: Capability[] = mgmtTopics.map((topic) => ({
      id: topic, // motor.tool.reload 等
      actor: MOTOR_TOOL_RUNNER_ACTOR,
      topic,
      kinds: ['command', 'query'] as const,
      mode: 'once' as const,
      enabled: true,
      online: true,
    }));
    this.coreService.registerCapabilities(capabilities);
    this.logger.log(`管理 Capability 注册: ${mgmtTopics.join(', ')}`);
  }

  /**
   * 注册工具的 Capabilities 到 Neural Core
   */
  private readonly toolCapabilities = new Map<string, string[]>();

  unregisterToolCapabilities(id: string) {
    const ids = this.toolCapabilities.get(id);
    if (ids) this.coreService.unregisterCapabilities(MOTOR_TOOL_RUNNER_ACTOR.actorId, ids);
    this.toolCapabilities.delete(id);
  }

  registerToolCapabilities(tool: ToolInstance): void {
    const capabilities: Capability[] = tool.descriptor.capabilities.map((cap) => ({
      id: `${tool.descriptor.id}.${cap.name}`,
      actor: MOTOR_TOOL_RUNNER_ACTOR,
      topic: MOTOR_TOPICS.TOOL_EXECUTE,
      kinds: ['command', 'query'] as const,
      mode: 'once' as const,
      enabled: true,
      online: true,
    }));

    // 注册 list 和 status 能力
    capabilities.push({
      id: `${tool.descriptor.id}.list`,
      actor: MOTOR_TOOL_RUNNER_ACTOR,
      topic: MOTOR_TOPICS.TOOL_LIST,
      kinds: ['query'] as const,
      mode: 'once' as const,
      enabled: true,
      online: true,
    });

    capabilities.push({
      id: `${tool.descriptor.id}.status`,
      actor: MOTOR_TOOL_RUNNER_ACTOR,
      topic: MOTOR_TOPICS.TOOL_STATUS,
      kinds: ['query'] as const,
      mode: 'once' as const,
      enabled: true,
      online: true,
    });

    this.toolCapabilities.set(tool.descriptor.id, capabilities.map(c => c.id));
    this.coreService.registerCapabilities(capabilities);
    this.logger.log(
      `工具 Capabilities 注册: ${tool.descriptor.id}, 数量: ${capabilities.length}`,
    );
  }

  /**
   * 发送事件到 Neural Core（广播给订阅者）
   *
   * route 算出订阅者后，dispatch 到每个订阅者的 WS 连接。
   * 若无 WS 订阅者，事件仍被 route 记录（trace），只是无人接收。
   */
  async emit(topic: string, payload: unknown): Promise<void> {
    const message: BusMessage = {
      id: this.generateId(),
      kind: 'event',
      topic,
      source: MOTOR_TOOL_RUNNER_ACTOR,
      timestamp: Date.now(),
      payload,
    };

    try {
      const result = this.coreService.route(message);
      // 把事件推送给所有匹配的订阅者（WS 连接）
      let sent = 0;
      for (const sub of result.subscribers) {
        if (this.wsGateway.sendToConnection(sub.connectionId, 'message', message)) {
          sent++;
        }
      }
      this.logger.debug(`事件发送: ${topic} (推送 ${sent}/${result.subscribers.length} 订阅者)`);
    } catch (error) {
      this.logger.error(`事件发送失败: ${topic}, ${error}`);
    }
  }

  /**
   * 发送响应到指定 target
   */
  async reply(
    target: ActorRef,
    correlationId: string,
    payload: unknown,
  ): Promise<void> {
    const message: BusMessage = {
      id: this.generateId(),
      kind: 'response',
      topic: MOTOR_TOPICS.TOOL_EXECUTE,
      source: MOTOR_TOOL_RUNNER_ACTOR,
      target,
      timestamp: Date.now(),
      correlationId,
      payload,
    };

    try {
      await this.coreService.route(message);
      this.logger.debug(`响应发送: ${correlationId}`);
    } catch (error) {
      this.logger.error(`响应发送失败: ${correlationId}, ${error}`);
    }
  }

  private generateId(): string {
    return `motor-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
  }
}
