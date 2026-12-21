import { Logger } from '@nestjs/common';
import { validJobMeta } from '../../motor-tool-runner/core/tool-job';
import type { ResourceLease, ResourceRequirement } from '../../resources/resource.types';
import type { ToolExecutor } from '../../motor-tool-runner/core/tool-executor';
import type { ToolRegistry } from '../../motor-tool-runner/core/tool-registry';
import type { PlanValue } from './plan-contract';

type Fields = Record<string, 'string' | 'number'>;
type Values = Record<string, PlanValue>;
export class StepFailure extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

// Never forward provider diagnostics into HTTP replies or persisted plan steps.
const messages: Record<string, string> = require('@human/contracts/plan-errors.json');
function toolFailure(raw: unknown, fallback: 'INVALID_INPUT' | 'EXECUTION_ERROR') {
  const code = typeof raw === 'string' && /^[A-Z0-9_]{1,64}$/.test(raw) ? raw : fallback;
  return new StepFailure(code, Object.hasOwn(messages, code) ? messages[code] : messages[fallback]);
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
  description?: string;
  inputMeta?: Record<string, { label?: string; description?: string; placeholder?: string }>;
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
    try { this.collect(entry); }
    catch (error) { this.sources.delete(entry); throw error; }
    return () => this.sources.delete(entry);
  }

  list() { return this.collect(); }

  private collect(adding?: () => PlanTool[]) {
    const ids = new Set<string>();
    const tools: PlanTool[] = [];
    for (const source of this.sources) {
      for (const tool of source()) {
        const key = JSON.stringify([tool.toolId, tool.version]);
        if (ids.has(key)) {
          if (source === adding) throw new StepFailure('JOB_EXECUTOR_UNAVAILABLE', '后台工具标识冲突');
          Logger.warn('跳过重复的后台工具 ' + key, 'PlanTools');
          continue;
        }
        ids.add(key);
        tools.push(tool);
      }
    }
    return tools;
  }

  resolve(id: string, version: string) {
    return this.list().find(tool => tool.toolId === id && tool.version === version);
  }
}

export function ttsSource(registry: ToolRegistry, executor: Pick<ToolExecutor, 'executePlan'> & Partial<Pick<ToolExecutor, 'visible'>>): PlanTool[] {
  const id = 'qwen3-mlx';
  const instance = registry.get(id);
  if (!instance || !['ready', 'running', 'unloaded', 'loading', 'releasing'].includes(instance.status)) return [];
  const descriptor = instance.descriptor;
  const capability = 'tts.synthesize';
  if (executor.visible && !executor.visible(id, capability, 'user')) return [];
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
      const result = await executor.executePlan(id, capability, { text, format: 'wav' },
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

function scalarFields(schema: unknown, meta?: NonNullable<PlanTool['inputMeta']>): Fields | undefined {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return;
  const fields: Fields = Object.create(null);
  for (const [key, spec] of Object.entries(schema)) {
    if (
      !spec ||
      !['string', 'number'].includes(spec.type) ||
      (meta && spec.required !== undefined && spec.required !== true)
    )
      return;
    fields[key] = spec.type;
    if (meta) {
      const hints = Object.fromEntries(
        ['label', 'description', 'placeholder']
          .filter((k) => typeof spec[k] === 'string')
          .map((k) => [k, spec[k]]),
      );
      if (Object.keys(hints).length) meta[key] = hints;
    }
  }
  return { ...fields };
}

export function registeredPlanToolsSource(registry: ToolRegistry, executor: Pick<ToolExecutor, 'executePlan'> & Partial<Pick<ToolExecutor, 'visible'>>): PlanTool[] {
  const tools: PlanTool[] = [];
  for (const instance of registry.getAllInstances()) {
    if (!['ready', 'running', 'unloaded', 'loading', 'releasing'].includes(instance.status)) continue;
    const { id, name, capabilities } = instance.descriptor;
    for (const cap of capabilities) {
      if (executor.visible && !executor.visible(id, cap.name, 'user')) continue;
      const job = cap.job;
      const toolId = id + '.' + cap.name;
      if (toolId === 'qwen3-mlx.tts.synthesize' || !job || job.enabled === false) continue;
      const inputMeta: NonNullable<PlanTool['inputMeta']> = Object.create(null);
      const inputs = scalarFields(cap.parametersSchema === undefined ? {} : cap.parametersSchema, inputMeta);
      const outputs = scalarFields(cap.returnsSchema);
      if (!validJobMeta(job) || !inputs || !outputs || !Object.keys(outputs).length) {
        Logger.warn('后台工具声明或标量字段无效，跳过 ' + toolId, 'PlanTools');
        continue;
      }
      tools.push({
        toolId,
        version: job.version,
        providerInstanceId: id,
        resources: cap.resources,
        name: name + ' · ' + (cap.description || cap.name),
        description: cap.description,
        inputs,
        outputs,
        ...(Object.keys(inputMeta).length && { inputMeta: { ...inputMeta } }),
        timeoutMs: job.timeoutMs ?? 60000,
        capabilities: {
          cancellableInFlight: job.cancellableInFlight === true,
          survivesHost: job.survivesHost === true,
        },
        validate(values) {
          if (!instance.validate) return;
          let code: string | undefined;
          try {
            code = instance.validate(cap.name, values);
          } catch {
            throw toolFailure(undefined, 'INVALID_INPUT');
          }
          if (code !== undefined) {
            throw toolFailure(code, 'INVALID_INPUT');
          }
        },
        async run(values, jobId, key, signal, resourceLeases, stepId) {
          const result = await executor
            .executePlan(id, cap.name, values, {
              sessionId: jobId,
              toolCallId: key,
              signal,
              resourceLeases,
              stepId,
            })
            .catch(() => {
              throw toolFailure(undefined, 'EXECUTION_ERROR');
            });
          if (!result.success) {
            throw toolFailure(result.error?.code, 'EXECUTION_ERROR');
          }
          const data = result.data as Record<string, unknown>;
          return Object.fromEntries(
            Object.entries(outputs).map(([field, type]) => {
              const value = data && Object.hasOwn(data, field) ? data[field] : undefined;
              if (type === 'number' ? !Number.isFinite(value) : typeof value !== 'string') {
                throw new StepFailure('CONTRACT_VIOLATION', '工具返回字段无效');
              }
              return [field, value as PlanValue];
            }),
          );
        },
      });
    }
  }
  return tools;
}
