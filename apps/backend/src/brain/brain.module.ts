import { RuntimeModule } from '../runtime/runtime.module';
import { ToolManagementController } from './tool-config/tool-management.controller';
import { PlanTools, registeredPlanToolsSource, ttsSource } from '../motor/jobs/plan/plan-tools';
import { ToolRegistry } from '../motor/motor-tool-runner/core/tool-registry';
import { ToolExecutor } from '../motor/motor-tool-runner/core/tool-executor';
/**
 * BrainModule — 脑系统总模块
 *
 * 包含 BrainInitService（系统初始化）等子模块。
 * Brain 作为内部 Actor 注册到 NeuralCore，无需 WS 连接。
 *
 * 依赖：
 * - NeuralCoreModule（@Global，自动可用）
 * - NeuralWsModule（推送事件给 WS 订阅者）
 * - NeuralHttpModule（注册自身为命令处理器）
 */
import { Global, Module } from '@nestjs/common';
import { NeuralModule } from '../neural/neural.module';
import { MotorToolRunnerModule } from '../motor/motor-tool-runner/motor-tool-runner.module';
import { BrainInitService } from './init/brain-init.service';
import { ToolConfigService } from './tool-config/tool-config.service';
import { BrainLanguageCenterModule } from './language-center/language-center.module';
import { ModelConfigAdminHandler } from './language-center/model-config-admin.handler';
import { BrainCortexService } from './cortex/brain-cortex.service';
import { BrainAgentService } from './agent/brain-agent.service';
import { AgentSessionStore } from './agent/agent-session.store';
import { MemoryModule } from './hippocampus/memory.module';
import { BrainSpeechService } from './speech/brain-speech.service';
import { ToolRoutingLogStore } from './basal-ganglia/tool-routing-log.store';
import { ToolRouterService } from './basal-ganglia/tool-router.service';
import { JobsModule } from '../motor/jobs/jobs.module';
import { PiWorkspaceWorkerService } from './agent/worker/pi-workspace-worker.service';
import { AgentDelegationWorkerService } from './agent/worker/agent-delegation-worker.service';
import { ConversationIndexStore } from './conversation/conversation-index.store';
import { PiConversationFactory } from './conversation/pi-conversation.factory';
import { CompanionRuntimeService } from './conversation/companion-runtime.service';
import { BrainConversationService } from './conversation/brain-conversation.service';


@Global()
@Module({
  controllers: [ToolManagementController],
  imports: [RuntimeModule, NeuralModule, BrainLanguageCenterModule, MemoryModule, MotorToolRunnerModule, JobsModule],
  providers: [
    {
      provide: 'TTS_PLAN_SOURCE',
      inject: [PlanTools, ToolRegistry, ToolExecutor],
      useFactory(tools: PlanTools, registry: ToolRegistry, executor: ToolExecutor) {
        const dispose = tools.include(() => ttsSource(registry, executor));
        const removeRegistered = tools.include(() => registeredPlanToolsSource(registry, executor));
        return { onModuleDestroy() { removeRegistered(); dispose(); } };
      },
    },
    PiWorkspaceWorkerService,
    AgentDelegationWorkerService,
    ConversationIndexStore,
    PiConversationFactory,
    CompanionRuntimeService,
    BrainConversationService,
    BrainInitService,
    BrainCortexService,
    BrainAgentService,
    CompanionRuntimeService,
    AgentSessionStore,
    ToolConfigService,
    BrainSpeechService,
    ToolRoutingLogStore,
    ToolRouterService,
    // 需要 NeuralModule 的服务，所以登记在 BrainModule 而不是 language-center 模块
    ModelConfigAdminHandler,
  ],
  exports: [
    BrainInitService,
    BrainCortexService,
    BrainAgentService,
    ToolConfigService,
    ToolRoutingLogStore,
    ToolRouterService,
  ],
})
export class BrainModule {}
