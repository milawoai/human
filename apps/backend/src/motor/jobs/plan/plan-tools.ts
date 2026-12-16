import type { ResourceLease, ResourceRequirement } from '../../resources/resource.types';
import type { ToolExecutor } from '../../motor-tool-runner/core/tool-executor';
import type { ToolRegistry } from '../../motor-tool-runner/core/tool-registry';
import type { PlanValue } from './plan-contract';

type Fields = Record<string, 'string' | 'number'>;
type Values = Record<string, PlanValue>;
export class StepFailure extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export interface PlanToolCapabilities {
  cancellableInFlight?: boolean;
  resumable?: boolean;
  survivesHost?: boolean;
}

export function resolvePlanToolResources(tool: PlanTool, inputs: Values): readonly ResourceRequirement[] {
  if (typeof tool.resources === 'function') {
    const derived = tool.resources(inputs);
    if (!tool.providerInstanceId) return derived;
    const key = 'instance:' + tool.providerInstanceId;
    return derived.some(req => req.key === key) ? derived : [...derived, { key }];
  }
  return tool.resources ?? [{ key: 'instance:' + (tool.providerInstanceId ?? tool.toolId) }];
}

export interface PlanTool {
  providerInstanceId?: string;
  resources?: readonly ResourceRequirement[] | ((inputs: Values) => readonly ResourceRequirement[]);
  capabilities?: PlanToolCapabilities;
  toolId: string;
  version: string;
  name: string;
  inputs: Fields;
  outputs: Fields;
  timeoutMs?: number;
  validate?(values: Values): void;
  run(values: Values, jobId: string, key: string, signal: AbortSignal, leases?: readonly ResourceLease[], stepId?: string): Promise<Values>;
}

export class PlanTools {
  private readonly sources = new Set<() => PlanTool[]>();

  constructor() {
    this.register({
      resources: [], toolId: 'text.count', version: '1', name: '统计字符数',
      inputs: { text: 'string' }, outputs: { count: 'number' },
      async run({ text }) { return { count: [...String(text)].length }; },
    });
    this.register({
      resources: [], toolId: 'text.report', version: '1', name: '生成报告',
      inputs: { text: 'string' }, outputs: { report: 'string' },
      async run({ text }) { return { report: String(text) }; },
    });
  }

  register(tool: PlanTool) { return this.include(() => [tool]); }

  include(source: () => PlanTool[]) {
    const entry = () => source();
    this.sources.add(entry);
    try { this.list(); }
    catch (error) { this.sources.delete(entry); throw error; }
    return () => this.sources.delete(entry);
  }

  list() {
    const tools = [...this.sources].flatMap(source => source());
    const ids = new Set(tools.map(tool => JSON.stringify([tool.toolId, tool.version])));
    if (ids.size !== tools.length) throw new StepFailure('JOB_EXECUTOR_UNAVAILABLE', '后台工具标识冲突');
    return tools;
  }

  resolve(id: string, version: string) {
    return this.list().find(tool => tool.toolId === id && tool.version === version);
  }
}

export function ttsSource(registry: ToolRegistry, executor: ToolExecutor): PlanTool[] {
  const id = 'qwen3-mlx';
  const instance = registry.get(id);
  if (!instance || !['ready', 'running'].includes(instance.status)) return [];
  const descriptor = instance.descriptor;
  const capability = 'tts.synthesize';
  if (descriptor.category !== 'tts' || descriptor.contractVersion !== '1.0'
    || !descriptor.capabilities.some(item => item.name === capability)) return [];
  const timeout = Number(descriptor.config?.timeoutMs) || 180000;
  return [{
    toolId: id + '.' + capability, version: '1.0', name: descriptor.name,
    inputs: { text: 'string' }, outputs: { artifactKind: 'string', path: 'string', format: 'string' },
    providerInstanceId: id, resources: [{ key: 'instance:' + id, defaultCapacity: 1 }],
    capabilities: { cancellableInFlight: false, survivesHost: true },
    timeoutMs: timeout + 5000,
    validate({ text }) {
      if (typeof text !== 'string' || !text.trim() || text.length > 2000) throw new StepFailure('JOB_INVALID_INPUT', '合成文本需为 1 至 2000 个字符');
    },
    async run({ text }, jobId, key, _signal, resourceLeases, stepId) {
      const origin = 'http://127.0.0.1:' + (process.env.PORT ?? '12002');
      // The shared worker aborts all queued speech on abort. Let its own timeout stop it.
      const result = await executor.execute(id, capability, { text, format: 'wav' },
        { sessionId: jobId, toolCallId: key, publicBaseUrl: origin, resourceLeases, stepId });
      if (!result.success) {
        const code = result.error?.code ?? 'EXECUTION_ERROR';
        throw new StepFailure(/^[A-Z0-9_]{1,64}$/.test(code) ? code : 'EXECUTION_ERROR',
          code === 'TOOL_STOPPED' ? '语音插件已停止' : '语音合成失败');
      }
      const audio = result.data as { audioUrl?: string; format?: string } | undefined;
      const url = audio?.audioUrl;
      if (typeof url !== 'string' || !url.startsWith(origin + '/') ||
        !/^\/tts-cache\/qwen3-mlx\/speech-[A-Za-z0-9-]+\.wav$/.test(url.slice(origin.length)) ||
        (audio?.format !== undefined && audio.format !== 'wav')) {
        throw new StepFailure('CONTRACT_VIOLATION', '语音插件返回的音频引用无效');
      }
      return { artifactKind: 'audio', path: url.slice(origin.length), format: 'wav' };
    },
  }];
}
