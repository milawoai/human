import type { InlineExtension } from '@earendil-works/pi-coding-agent';
import { Type } from '@sinclair/typebox';
import { speechDisplayMessage, speechSystemPrompt, splitSpeechSummary } from '../speech/speech-summary';

export interface CompanionDelegationRequest {
  toolCallId: string;
  agentId?: 'claude-code' | 'opencode' | 'zcode' | 'codex';
  projectPath: string;
  task: string;
}

export interface CompanionDelegationJob {
  jobId: string;
  state: string;
  agentId: string;
  reused?: boolean;
}

export interface CompanionTurnContext {
  memoryText?: string;
  speechSummaryEnabled?: boolean;
  onSpeechSummary?: (summary: string | undefined) => void;
  delegateAnalysis?: (input: CompanionDelegationRequest) => Promise<CompanionDelegationJob>;
}

function assistantText(message: any): string {
  if (!message || message.role !== 'assistant') return '';
  if (typeof message.content === 'string') return message.content;
  return Array.isArray(message.content)
    ? message.content.filter((part: any) => part.type === 'text').map((part: any) => part.text ?? '').join('')
    : '';
}

export function createCompanionExtension(turn: CompanionTurnContext): InlineExtension {
  return {
    name: 'human-companion',
    hidden: true,
    factory: (api) => {
      api.registerTool({
        name: 'human_agent_delegate',
        label: '委派子 Agent 分析',
        description: '对用户明确指定的本机工程执行只读代码分析。用户指定 OpenCode、ZCode 或 Codex 时选择对应 Agent，未指定时使用 Claude Code。适用于读取工程目录、梳理入口/模块/调用逻辑；普通知识问答不要调用。只能读取，不能编辑、运行命令或提交变更。',
        promptSnippet: '需要检查用户本机工程时，可指定 Claude Code、OpenCode、ZCode 或 Codex 子 Agent 只读分析；任务会在后台运行。',
        parameters: Type.Object({
          projectPath: Type.String({ minLength: 1, maxLength: 4096, description: '用户明确指定的工程绝对路径' }),
          task: Type.String({ minLength: 1, maxLength: 4000, description: '要回答的工程分析问题' }),
          agentId: Type.Optional(Type.Union([
            Type.Literal('claude-code'), Type.Literal('opencode'), Type.Literal('zcode'), Type.Literal('codex'),
          ], { description: '用户明确指定的 Agent；未指定时使用 Claude Code' })),
        }),
        async execute(toolCallId, params) {
          if (!turn.delegateAnalysis) {
            return { content: [{ type: 'text', text: '本机工程委派服务尚未就绪。' }], details: undefined, isError: true };
          }
          const job = await turn.delegateAnalysis({
            toolCallId,
            ...(params.agentId ? { agentId: params.agentId } : {}),
            projectPath: params.projectPath,
            task: params.task,
          });
          return {
            content: [{ type: 'text', text: `${job.agentId} 已受理只读分析任务，jobId=${job.jobId}。结果会显示在当前会话的任务卡中。` }],
            details: job,
          };
        },
      });
      api.on('context', (event) => {
        const memoryText = turn.memoryText?.trim();
        const speechPrompt = turn.speechSummaryEnabled === true
          ? speechSystemPrompt('', true).trim()
          : undefined;
        if (!memoryText && !speechPrompt) return;
        const messages = [...event.messages];
        const lastUser = messages.findLastIndex((message) => message.role === 'user');
        const inserts: any[] = [];
        if (speechPrompt) inserts.push({ role: 'system', content: speechPrompt, timestamp: Date.now() });
        if (memoryText) inserts.push({ role: 'user', content: memoryText, timestamp: Date.now() });
        messages.splice(Math.max(0, lastUser), 0, ...inserts);
        return { messages };
      });
      api.on('message_end', (event) => {
        if (event.message.role !== 'assistant') return;
        const parsed = splitSpeechSummary(
          assistantText(event.message),
          turn.speechSummaryEnabled === true,
        );
        turn.onSpeechSummary?.(parsed.summary);
        return { message: speechDisplayMessage(event.message) };
      });
    },
  };
}
