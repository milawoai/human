import { Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { JobsHostService } from '@/motor/jobs/core/jobs-host.service';
import type { CompanionDelegationJob, CompanionDelegationRequest } from './companion-extension';
import { ToolRouterService } from '../basal-ganglia/tool-router.service';
import { fallbackSpeechSummary, visibleSpeechAnswer } from '../speech/speech-summary';
import { ConversationIndexStore } from './conversation-index.store';
import { CompanionTurnContext } from './companion-extension';
import { PiConversationFactory } from './pi-conversation.factory';
import { safeConversationError } from './conversation-error';

export interface CompanionAskInput {
  conversationId: string;
  requestId: string;
  question: string;
  profileName?: string;
  memoryText?: string;
  speechSummaryEnabled?: boolean;
  timeoutMs?: number;
}

export interface CompanionRuntimeEvent {
  type: 'think' | 'chunk' | 'delegation';
  content: string;
  delegatedJob?: CompanionDelegationJob;
}

export interface CompanionAskResult {
  requestId: string;
  confirmedQuestion: string;
  think: string;
  answer: string;
  summary?: string;
  delegatedJobs?: CompanionDelegationJob[];
  stopReason?: string;
  errorMessage?: string;
}

export class CompanionRuntimeError extends Error {
  constructor(public readonly code: string, message: string, public readonly details?: string) {
    super(message);
  }
}

interface ActiveRun {
  requestId: string;
  rawAnswer: string;
  emittedAnswer: string;
  think: string;
  settled: Promise<void>;
  resolveSettled: () => void;
  onEvent?: (event: CompanionRuntimeEvent) => void;
  aborted: boolean;
  delegatedJobs: CompanionDelegationJob[];
}

interface RuntimeEntry {
  profileKey: string;
  session: any;
  turnContext: CompanionTurnContext;
  unsubscribe: () => void;
  dispose: () => void;
  active?: ActiveRun;
}

@Injectable()
export class CompanionRuntimeService implements OnModuleDestroy {
  private readonly logger = new Logger(CompanionRuntimeService.name);
  private readonly runtimes = new Map<string, RuntimeEntry>();
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly factory: PiConversationFactory,
    private readonly index: ConversationIndexStore,
    private readonly jobsHost?: JobsHostService,
    @Optional() private readonly toolRouter?: ToolRouterService,
  ) {}

  async ask(input: CompanionAskInput, onEvent?: (event: CompanionRuntimeEvent) => void): Promise<CompanionAskResult> {
    const conversation = this.index.get(input.conversationId);
    if (!conversation) {
      throw new CompanionRuntimeError('CONVERSATION_NOT_FOUND', 'Conversation not found');
    }
    if (conversation.status === 'unavailable') {
      throw new CompanionRuntimeError('CONVERSATION_UNAVAILABLE', 'Conversation is unavailable');
    }
    if (this.inFlight.has(input.conversationId)) {
      throw new CompanionRuntimeError('CONVERSATION_BUSY', 'Conversation is busy');
    }
    this.inFlight.add(input.conversationId);
    try {
      return await this.askReserved(input, onEvent);
    } finally {
      this.inFlight.delete(input.conversationId);
    }
  }

  private async askReserved(input: CompanionAskInput, onEvent?: (event: CompanionRuntimeEvent) => void): Promise<CompanionAskResult> {
    const profileKey = await this.factory.resolveProfileKey(input.profileName);
    let entry = this.runtimes.get(input.conversationId);
    if (entry?.active) throw new CompanionRuntimeError('CONVERSATION_BUSY', 'Conversation is busy');
    if (entry && entry.profileKey !== profileKey) {
      entry.unsubscribe();
      entry.dispose();
      this.runtimes.delete(input.conversationId);
      entry = undefined;
    }
    if (!entry) entry = await this.openRuntime(input, profileKey);

    let resolveSettled = () => {};
    const settled = new Promise<void>((resolve) => { resolveSettled = resolve; });
    const active: ActiveRun = {
      requestId: input.requestId,
      rawAnswer: '',
      emittedAnswer: '',
      think: '',
      settled,
      resolveSettled,
      onEvent,
      aborted: false,
      delegatedJobs: [],
    };
    entry.active = active;
    Object.assign(entry.turnContext, {
      memoryText: input.memoryText,
      speechSummaryEnabled: input.speechSummaryEnabled === true,
      onSpeechSummary: (summary: string | undefined) => { activeSummary = summary; },
    });

    let activeSummary: string | undefined;
    let timedOut = false;
    const timeoutMs = input.timeoutMs ?? 600_000;
    const timer = setTimeout(() => {
      timedOut = true;
      entry?.session.abort();
    }, timeoutMs);
    try {
      await this.routeDelegationTool(input.question, entry.session);
      await entry.session.prompt(input.question);
      await active.settled;
      if (timedOut) throw new CompanionRuntimeError('CONVERSATION_TIMEOUT', 'Conversation request timed out');
      if (active.aborted) throw new CompanionRuntimeError('CONVERSATION_CANCELLED', 'Conversation request cancelled');
      const finalMessage = [...entry.session.state.messages].reverse()
        .find((message: any) => message.role === 'assistant');
      const errorMessage = entry.session.state.errorMessage ?? finalMessage?.errorMessage;
      if (errorMessage) {
        throw new CompanionRuntimeError(
          'CONVERSATION_FAILED',
          '对话请求失败',
          safeConversationError(errorMessage),
        );
      }
      const answer = this.assistantText(finalMessage).trim();
      const summary = activeSummary ?? (input.speechSummaryEnabled === true
        ? fallbackSpeechSummary(answer)
        : undefined);
      const sessionFile = entry.session.sessionManager.getSessionFile();
      if (sessionFile) this.index.markAvailable(input.conversationId, sessionFile);
      return {
        requestId: input.requestId,
        confirmedQuestion: input.question,
        think: active.think.trim(),
        answer,
        summary,
        delegatedJobs: [...active.delegatedJobs],
        stopReason: finalMessage?.stopReason,
      };
    } catch (error) {
      if (entry.active === active) {
        entry.session.abort();
        entry.active = undefined;
        active.resolveSettled();
        entry.unsubscribe();
        entry.dispose();
        if (this.runtimes.get(input.conversationId) === entry) this.runtimes.delete(input.conversationId);
      }
      if (error instanceof CompanionRuntimeError) throw error;
      const details = safeConversationError(error);
      this.logger.error(`Pi companion request failed requestId=${input.requestId}: ${details}`);
      throw new CompanionRuntimeError('CONVERSATION_FAILED', '对话请求失败', details);
    } finally {
      clearTimeout(timer);
    }
  }

  cancel(conversationId: string, requestId: string): boolean {
    const entry = this.runtimes.get(conversationId);
    if (!entry?.active || entry.active.requestId !== requestId) return false;
    entry.session.abort();
    return true;
  }

  async onModuleDestroy(): Promise<void> {
    const settling: Promise<void>[] = [];
    for (const entry of this.runtimes.values()) {
      if (entry.active) {
        entry.session.abort();
        settling.push(entry.active.settled);
      }
    }
    await Promise.race([
      Promise.allSettled(settling),
      new Promise<void>(resolve => setTimeout(resolve, 2_000)),
    ]);
    for (const entry of this.runtimes.values()) {
      entry.unsubscribe();
      entry.dispose();
    }
    this.runtimes.clear();
  }

  private async openRuntime(input: CompanionAskInput, profileKey: string): Promise<RuntimeEntry> {
    const turnContext: CompanionTurnContext = this.jobsHost
      ? { delegateAnalysis: request => this.submitDelegatedAnalysis(input.conversationId, request) }
      : {};
    const opened = await this.factory.open({
      conversationId: input.conversationId,
      profileName: input.profileName,
      turnContext,
    });
    const entry: RuntimeEntry = {
      profileKey,
      session: opened.session,
      turnContext,
      unsubscribe: () => {},
      dispose: opened.dispose,
    };
    const callableToolNames = typeof opened.session.getCallableToolNames === 'function'
      ? opened.session.getCallableToolNames()
      : [];
    this.logger.log(`[Pi companion] session tools=${callableToolNames.join(',') || 'none'}`);
    entry.unsubscribe = opened.session.subscribe((event: any) => this.handleSessionEvent(entry, event));
    this.runtimes.set(input.conversationId, entry);
    return entry;
  }

  private async routeDelegationTool(userText: string, session: any): Promise<void> {
    const callableToolNames: string[] = typeof session.getCallableToolNames === 'function'
      ? session.getCallableToolNames()
      : [];
    if (this.explicitlyRequestsAgentDelegation(userText) && callableToolNames.includes('human_agent_delegate')) {
      session.setActiveToolsByName(['human_agent_delegate']);
      this.logger.log('[Pi companion] explicit Agent delegation requested; delegate tool enabled');
      return;
    }
    const router = this.toolRouter;
    if (!router) return;
    const mode = router.getMode();
    if (mode === 'off') return;
    try {
      const decision = await router.decide({
        userText,
        candidates: [
          {
            toolId: 'human_agent_delegate',
            category: 'agent-delegation',
            description: '将用户明确指定的本机工程分析任务交给可用的 Claude Code、OpenCode、ZCode 或 Codex profile，只读分析并返回报告。',
          },
          {
            toolId: 'companion_response',
            category: 'conversation',
            description: '直接基于对话上下文回答，不访问本机工程文件。',
          },
        ],
      });
      this.logger.log(`[Pi companion] tool route mode=${decision.mode} selected=${decision.selectedToolIds.join(',') || 'none'}`);
      if (decision.mode === 'active') {
        session.setActiveToolsByName(decision.selectedToolIds.includes('human_agent_delegate')
          ? ['human_agent_delegate']
          : []);
      }
    } catch (error) {
      if (mode === 'active') session.setActiveToolsByName([]);
      this.logger.warn(`Companion tool routing failed; mode=${mode}; delegation ${mode === 'active' ? 'disabled' : 'left to Pi'}`);
    }
  }

  private explicitlyRequestsAgentDelegation(userText: string): boolean {
    const namesAgent = /claude\s*code|open\s*code|z\s*code|子\s*agent|子代理/i.test(userText);
    const asksDelegation = /调用|委派|交给|使用|让.{0,12}(?:分析|检查|读取)/i.test(userText);
    return namesAgent && asksDelegation;
  }

  private async submitDelegatedAnalysis(
    conversationId: string,
    request: CompanionDelegationRequest,
  ): Promise<CompanionDelegationJob> {
    if (!this.jobsHost) throw new Error('Agent delegation Job host is unavailable');
    if (!isAbsolute(request.projectPath)) throw new Error('项目路径必须是绝对路径');
    const projectPath = request.projectPath.trim();
    const task = request.task.trim();
    if (!projectPath || !task) throw new Error('项目路径和分析任务不能为空');

    const idempotencyDigest = createHash('sha256')
      .update(`${conversationId}\0${request.toolCallId}`)
      .digest('hex');
    const submitted = this.jobsHost.submit({
      idempotencyKey: `companion-agent-${idempotencyDigest}`,
      kind: 'agent-delegation',
      spec: {
        agentId: request.agentId ?? 'claude-code',
        mode: 'read-only',
        cwd: '.',
        prompt: [
          '请对用户指定的工程进行只读代码分析。只读取理解问题所需的文件，不修改文件、不运行命令。',
          `工程路径：${projectPath}`,
          `用户问题：${task}`,
          '请用中文给出有依据的分析，注明关键文件路径；如果读取受限或证据不足，请明确说明。',
        ].join('\n\n'),
      },
    });
    const delegatedJob: CompanionDelegationJob = {
      jobId: submitted.job.jobId,
      state: submitted.job.state,
      agentId: submitted.job.agentId ?? 'claude-code',
      reused: submitted.reused,
    };
    const active = this.runtimes.get(conversationId)?.active;
    if (active && !active.delegatedJobs.some(job => job.jobId === delegatedJob.jobId)) {
      active.delegatedJobs.push(delegatedJob);
      active.onEvent?.({
        type: 'delegation',
        content: `已交给 ${delegationAgentName(delegatedJob.agentId)} 分析，任务 ${delegatedJob.jobId}。完成后结果会显示在此会话。`,
        delegatedJob,
      });
    }
    return delegatedJob;
  }

  private handleSessionEvent(entry: RuntimeEntry, event: any): void {
    const active = entry.active;
    if (!active) return;
    if (event.type === 'message_update') {
      const update = event.assistantMessageEvent;
      if (update?.type === 'thinking_delta') {
        active.think += update.delta;
        active.onEvent?.({ type: 'think', content: update.delta });
      } else if (update?.type === 'text_delta') {
        active.rawAnswer += update.delta;
        const visible = visibleSpeechAnswer(active.rawAnswer);
        const content = visible.slice(active.emittedAnswer.length);
        active.emittedAnswer = visible;
        if (content) active.onEvent?.({ type: 'chunk', content });
      }
    }
    if (event.type === 'agent_settled') {
      active.aborted = event.aborted === true;
      entry.active = undefined;
      active.resolveSettled();
    }
  }

  private assistantText(message: any): string {
    if (!message || message.role !== 'assistant') return '';
    if (typeof message.content === 'string') return message.content;
    return Array.isArray(message.content)
      ? message.content.filter((part: any) => part.type === 'text').map((part: any) => part.text ?? '').join('')
      : '';
  }
}

function delegationAgentName(agentId: string): string {
  if (agentId === 'claude-code') return 'Claude Code';
  if (agentId === 'opencode') return 'OpenCode';
  if (agentId === 'codex') return 'Codex';
  if (agentId === 'zcode') return 'ZCode';
  return agentId;
}
