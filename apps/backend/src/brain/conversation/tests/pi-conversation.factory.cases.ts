import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Api, Model } from '@earendil-works/pi-ai';
import { ConversationIndexStore } from '../conversation-index.store';
import { PiConversationFactory } from '../pi-conversation.factory';
import type { CompanionTurnContext } from '../companion-extension';

const loadAi = (): Promise<typeof import('@earendil-works/pi-ai')> =>
  new Function('return import("@earendil-works/pi-ai")')();

function fixtureModel(id: string): Model<Api> {
  return {
    id, name: id, provider: 'human-fixture', api: 'openai-completions',
    baseUrl: 'http://unused', reasoning: false, input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 8192, maxTokens: 1024,
  } as Model<Api>;
}

export async function runPiConversationFactoryCases(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'human-pi-factory-'));
  const store = new ConversationIndexStore(path.join(root, 'session.db'));
  const conversation = store.create({ conversationId: '11111111-1111-4111-8111-111111111111' });
  const contexts: unknown[] = [];
  const ai = await loadAi();
  const streamSimple = (model: Model<Api>, context: unknown) => {
    contexts.push(structuredClone(context));
    const stream = ai.createAssistantMessageEventStream();
    const message = {
      role: 'assistant', api: model.api, provider: model.provider, model: model.id,
      content: [{ type: 'text', text: '可见回答。<human_speech_summary>{"text":"简短播报。"}</human_speech_summary>' }],
      stopReason: 'stop', timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    } as any;
    stream.push({ type: 'start', partial: message });
    stream.push({ type: 'done', reason: 'stop', message });
    return stream;
  };
  const llm = {
    resolveModel: async (profileName?: string) => ({
      profileName: profileName ?? 'current',
      profile: { provider: 'human-fixture', model: profileName ?? 'current' },
      model: fixtureModel(profileName ?? 'current'),
    }),
    getModels: async () => ({ streamSimple }),
  };
  const auth = { resolveApiKey: async () => 'fixture-key' };
  let speechSummary = '';

  try {
    const factory = new PiConversationFactory(store, llm as any, auth as any, { root });
    const delegated: unknown[] = [];
    const activeTurn: CompanionTurnContext = {
      memoryText: 'REQUEST_ONLY_MEMORY',
      onSpeechSummary: (value: string | undefined) => { speechSummary = value ?? ''; },
      delegateAnalysis: async (input) => {
        delegated.push(input);
        return { jobId: 'job-visible-1', state: 'accepted', agentId: 'claude-code' };
      },
    };
    const opened = await factory.open({
      conversationId: conversation.conversationId,
      profileName: 'old-model',
      turnContext: activeTurn,
    });
    assert.strictEqual(opened.profileKey, 'old-model');
    assert.strictEqual(opened.session.sessionManager.getSessionId(), conversation.conversationId);
    assert.deepStrictEqual(opened.session.getActiveToolNames(), ['human_agent_delegate']);
    assert.deepStrictEqual(opened.session.getCallableToolNames(), ['human_agent_delegate']);
    const delegateTool = opened.session.getToolDefinition('human_agent_delegate');
    assert.ok(delegateTool, 'the explicitly injected Human delegate tool must be registered');
    assert.match(opened.session.systemPrompt, /指定 Codex 时选择 codex/);
    assert.match(opened.session.systemPrompt, /指定 ZCode 时选择 zcode/);
    assert.match(opened.session.systemPrompt, /必须调用 human_agent_delegate/,
      'Pi must be instructed to honor explicit Agent delegation requests');
    const toolResult = await delegateTool.execute(
      'call-visible-1',
      { projectPath: '/Users/zhou/sample-project', task: '只读分析入口和主要职责', agentId: 'opencode' } as any,
      undefined,
      undefined,
      {} as any,
    );
    assert.ok(JSON.stringify(toolResult).includes('job-visible-1'));
    assert.deepStrictEqual(delegated, [{
      toolCallId: 'call-visible-1',
      agentId: 'opencode',
      projectPath: '/Users/zhou/sample-project',
      task: '只读分析入口和主要职责',
    }]);
    const zcodeResult = await delegateTool.execute(
      'call-visible-zcode',
      { projectPath: '/Users/zhou/sample-project', task: '只读分析工程结构', agentId: 'zcode' } as any,
      undefined,
      undefined,
      {} as any,
    );
    assert.ok(JSON.stringify(zcodeResult).includes('job-visible-1'));
    assert.equal(delegated[1].agentId, 'zcode');
    const codexResult = await delegateTool.execute(
      'call-visible-codex',
      { projectPath: '/Users/zhou/sample-project', task: '只读分析工程结构', agentId: 'codex' } as any,
      undefined,
      undefined,
      {} as any,
    );
    assert.ok(JSON.stringify(codexResult).includes('job-visible-1'));
    assert.equal(delegated[2].agentId, 'codex');
    await opened.session.prompt('你好');
    assert.ok(JSON.stringify(contexts[0]).includes('REQUEST_ONLY_MEMORY'));
    const requestTools = ai.getCurrentTools((contexts[0] as any).messages);
    assert.deepStrictEqual(
      requestTools.map((tool: any) => tool.name),
      ['human_agent_delegate'],
      'the registered delegate tool must reach the actual Pi model request',
    );
    assert.strictEqual(speechSummary, '', 'speech summary must default off');
    assert.strictEqual(JSON.stringify(opened.session.state.messages).includes('human_speech_summary'), false);
    activeTurn.speechSummaryEnabled = true;
    await opened.session.prompt('请生成播报摘要');
    assert.strictEqual(speechSummary, '简短播报。');
    const sessionFile = opened.session.sessionManager.getSessionFile();
    assert.ok(sessionFile && sessionFile.startsWith(root));
    store.markAvailable(conversation.conversationId, sessionFile);
    opened.dispose();

    const restored = await factory.open({ conversationId: conversation.conversationId, profileName: 'new-model' });
    assert.strictEqual(restored.session.model?.id, 'new-model');
    assert.strictEqual(restored.profileKey, 'new-model');
    restored.dispose();
    console.log('PASS: isolated Pi factory, inline context cleanup and current-model restore');
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
