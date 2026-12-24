import { digest } from '../../policy/tool-policy';
import { ToolInvocationLedger, type InvocationHandle, type ToolCaller } from '../../invocations/tool-invocation-ledger';
import { registeredPlanToolsSource, StepFailure, ttsSource } from '../../jobs/plan/plan-tools';
import { validJobMeta } from './tool-job';
import { MotorResourcePool } from '../../resources/resource-pool.service';
import type { ResourceLease } from '../../resources/resource.types';
/**
 * Motor Tool Runner — 工具执行器
 *
 * 负责执行工具能力并发送执行事件
 * 支持 pi-agent-core 的执行能力扩展
 */
import { Injectable, Logger } from '@nestjs/common';
import type { BeforeToolCallContext, AfterToolCallContext } from '@earendil-works/pi-agent-core';
import type { AgentToolResult, AgentToolUpdateCallback } from '@earendil-works/pi-agent-core';
import type { TextContent, ImageContent } from '@earendil-works/pi-ai';
import { ToolRuntime } from './tool-runtime';
import { ToolRegistry } from './tool-registry';
import { MotorGateway } from '../neural/motor-gateway';
import {
  MOTOR_TOPICS,
  ToolResult,
  ToolDescriptor,
} from './tool-descriptor';
import { ToolContext, ToolErrorCodes, generateSessionId } from './tool-context';
import {
  validateFields,
  getDefaultRegistry,
  ContractFieldSchema,
  CapabilityContract,
} from '@human/contracts';

export interface DirectFieldMeta {
  label?: string;
  description?: string;
  placeholder?: string;
  required?: boolean;
  defaultValue?: string | number | boolean;
  options?: string[];
  pathKind?: 'file' | 'directory';
  persist?: boolean;
  sensitive?: boolean;
}

const SENSITIVE_FIELD_RE =
  /token|secret|password|passwd|api[_-]?key|cookie|credential|authorization|private[_-]?key/i;

function parseL1Fields(
  schema: unknown,
  pathFields?: readonly string[],
  meta?: Record<string, DirectFieldMeta>,
): Record<string, 'string' | 'number' | 'boolean'> | undefined {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return undefined;
  const fields: Record<string, 'string' | 'number' | 'boolean'> = Object.create(null);
  for (const [key, raw] of Object.entries(schema)) {
    const spec = raw as Record<string, unknown> | null;
    if (!spec || typeof spec !== 'object' || !['string', 'number', 'boolean'].includes(String(spec.type))) {
      return undefined;
    }
    const type = spec.type as 'string' | 'number' | 'boolean';
    fields[key] = type;
    if (meta) {
      const entry: DirectFieldMeta = { required: spec.required !== false };
      if (typeof spec.label === 'string') entry.label = spec.label;
      if (typeof spec.description === 'string') entry.description = spec.description;
      if (typeof spec.placeholder === 'string') entry.placeholder = spec.placeholder;
      if (
        typeof spec.default === type &&
        (type !== 'number' || Number.isFinite(spec.default as number))
      ) {
        entry.defaultValue = spec.default as string | number | boolean;
      }
      if (
        type === 'string' &&
        Array.isArray(spec.enum) &&
        spec.enum.length > 0 &&
        spec.enum.every((item) => typeof item === 'string')
      ) {
        entry.options = [...(spec.enum as string[])];
      }
      if (spec.pathKind === 'file' || spec.pathKind === 'directory') {
        entry.pathKind = spec.pathKind;
      } else if (pathFields?.includes(key)) {
        entry.pathKind = 'directory';
      }
      const isSensitive = spec.sensitive === true || SENSITIVE_FIELD_RE.test(key);
      if (isSensitive) entry.sensitive = true;
      if (!isSensitive && spec.persist === true) entry.persist = true;
      meta[key] = entry;
    }
  }
  return { ...fields };
}

/** 执行钩子 */
export interface ToolExecutorHooks {
  beforeToolCall?: (
    context: BeforeToolCallContext,
    signal?: AbortSignal
  ) => Promise<{ block?: boolean; reason?: string } | undefined>;
  afterToolCall?: (
    context: AfterToolCallContext,
    signal?: AbortSignal
  ) => Promise<{
    content?: (TextContent | ImageContent)[];
    details?: unknown;
    isError?: boolean;
    terminate?: boolean;
  } | undefined>;
}

/** 扩展的 ToolContext */
export interface ExtendedToolContext extends ToolContext {
  /** In-process only. Never deserialize leases from a bus payload or pass them to plugins. */
  resourceLeases?: readonly ResourceLease[];
  stepId?: string;
  interactiveWaitTimeoutMs?: number;
  toolCallId?: string;
  signal?: AbortSignal;
  onUpdate?: AgentToolUpdateCallback<unknown>;
  hooks?: ToolExecutorHooks;
}

@Injectable()
export class ToolExecutor {
  // Explicit resource claims can omit instance:<id>. Keep the provider alive until execute settles.
  readonly draining = new Set<string>();
  readonly revokedInstances = new WeakSet<object>();
  private readonly executing = new Map<string, number>();

  hasInFlight(id: string) { return this.executing.has(id); }

  inspectInstance(id: string) {
    return this.pool.inspect('instance:' + id);
  }

  private readonly logger = new Logger(ToolExecutor.name);

  constructor(
    private readonly registry: ToolRegistry,
    private readonly gateway: MotorGateway,
    readonly pool: MotorResourcePool = new MotorResourcePool(),
    readonly invocations: ToolInvocationLedger = new ToolInvocationLedger(),
  ) {
    this.registry.bindProcesses?.(this.invocations.processes);
    this.invocations.processes.reconcile(this.pool);
  }

  /**
   * 执行工具能力
   *
   * @param toolId 工具 ID
   * @param capability 能力名称
   * @param params 参数
   * @param context 执行上下文（支持 ExtendedToolContext）
   * @param hooks 执行钩子（可覆盖 context.hooks）
   */
  async execute(
    toolId: string,
    capability: string,
    params: Record<string, unknown>,
    context: ToolContext | ExtendedToolContext,
    hooks?: ToolExecutorHooks,
  ): Promise<ToolResult> {
    return this.tracked({ principal: 'system' }, toolId, capability, params, context, hooks);
  }

  visible(id: string, name: string, actor: ToolCaller['principal']) {
    const t = this.registry.get(id)?.descriptor;
    const c = t?.capabilities.find(cap => cap.name === name);
    return !!t && !!c && this.invocations.policy.grant(t,c,actor).mode !== 'deny';
  }

  grants() {
    return this.registry.getAllInstances().flatMap(({descriptor:t}) =>
      t.capabilities.map(c => this.invocations.policy.describe(t,c)));
  }

  updateGrant(body: Record<string,unknown>) {
    const t = this.registry.get(String(body?.toolId))?.descriptor;
    const c = t?.capabilities.find(cap => cap.name === body?.capability);
    if (!t || !c || t.version !== body.version) throw Error('INVALID_INPUT');
    return this.invocations.policy.set(t,c,body.principal as ToolCaller['principal'],
      body.mode as 'allow'|'ask'|'deny',body.directory as string|undefined);
  }

  executeOwner(id:string, capability:string, params:Record<string,unknown>, context:ExtendedToolContext) {
    return this.tracked({principal:'user'},id,capability,params,context);
  }

  // Plan admission is restricted to Owner HTTP. A lease alone never grants an identity.
  executePlan(toolId: string, capability: string, params: Record<string, unknown>, context: ExtendedToolContext) {
    return this.tracked({ principal: 'user', jobId: context.sessionId, stepId: context.stepId },
      toolId, capability, params, context);
  }

  executeAgent(toolId: string, capability: string, params: Record<string, unknown>,
    context: ExtendedToolContext, runId: string) {
    return this.tracked({ principal: 'agent', runId }, toolId, capability, params, context);
  }

  executeAutomation(ruleId: string, toolId: string, capability: string, params: Record<string, unknown>,
    context: ToolContext) {
    // The scheduler must reuse sessionId for retries of one trigger only.
    if (!ruleId.trim() || !context.sessionId?.trim()) throw Error('INVALID_RULE');
    return this.tracked({ principal: 'automation', ruleId }, toolId, capability, params, context);
  }

  finishAutomationTrigger(ruleId: string, triggerId: string) {
    this.invocations.policy.finishRequest({ principal: 'automation', ruleId }, triggerId);
  }

  private async tracked(caller: ToolCaller, toolId: string, capability: string,
    params: Record<string, unknown>, context: ExtendedToolContext, hooks?: ToolExecutorHooks) {
    const cap = this.registry.get(toolId)?.descriptor.capabilities.find(c => c.name === capability);
    const cancellable = cap?.job?.cancellableInFlight === true;
    return this.invocations.start({
      reportPolicy: caller.principal === 'user' && caller.jobId ? { inputs: params, fields: cap?.parametersSchema, outputs: cap?.returnsSchema } : undefined,
      argsDigest: digest(params), ownerBridge: caller.principal === 'user' && !caller.jobId,
      caller, toolId, capability, sessionId: context.sessionId, toolCallId: context.toolCallId,
      signal: context.signal, cancellable,
    }, handle => this.executeCore(toolId, capability, params,
      { ...context, signal: cancellable ? handle.signal : context.signal }, handle, hooks)).completion;
  }

  // Only the scheduler can supply a toolbox step lease.
  private directTools(handle?: InvocationHandle, step?: {
    sessionId: string; stepId: string; resourceLeases: readonly ResourceLease[]; signal: AbortSignal;
  }) {
    const target: Pick<ToolExecutor, 'executePlan'> = {
      executePlan: (id, cap, values, context) => {
        if (!handle) throw Error('INVOCATION_REQUIRED');
        return this.executeCore(id, cap, values, { ...context, ...step }, handle).then(result => {
          if (!result.success && typeof result.error?.message === 'string')
            handle.diagnostic = result.error.message;
          return result;
        });
      },
    };
    const planSet = new Set(
      [...ttsSource(this.registry, target), ...registeredPlanToolsSource(this.registry, target)].map(
        (t) => `${t.toolId}@${t.version}`,
      ),
    );
    const entries: Array<{
      toolId: string;
      version: string;
      providerInstanceId: string;
      toolGroupName: string;
      capability: string;
      category: string;
      risk: string;
      name: string;
      description?: string;
      inputs: Record<string, 'string' | 'number' | 'boolean'>;
      inputMeta: Record<string, DirectFieldMeta>;
      outputs: Record<string, 'string' | 'number' | 'boolean'>;
      timeoutMs?: number;
      cancellable: boolean;
      survivesHost?: boolean;
      planSupported: boolean;
      validate?: (values: Record<string, string | number | boolean>) => void;
      run: (
        values: Record<string, string | number | boolean>,
        invocationId: string,
        signal: AbortSignal,
      ) => Promise<Record<string, string | number | boolean>>;
    }> = [];

    for (const tts of ttsSource(this.registry, target)) {
      if (!tts.providerInstanceId || !this.visible(tts.providerInstanceId, 'tts.synthesize', 'user')) continue;
      const desc = this.registry.get(tts.providerInstanceId)?.descriptor;
      const cap = desc?.capabilities.find((c) => c.name === 'tts.synthesize');
      entries.push({
        toolId: tts.toolId,
        version: tts.version,
        providerInstanceId: tts.providerInstanceId,
        toolGroupName: desc?.name ?? tts.name,
        capability: 'tts.synthesize',
        category: desc?.category ?? 'tts',
        risk: cap?.risk ?? 'public-read',
        name: `${desc?.name ?? tts.name} · 语音合成`,
        description: cap?.description ?? '将输入文字直接合成为可试听的本地语音音频',
        inputs: { text: 'string' },
        inputMeta: {
          text: {
            label: '合成文本',
            description: '支持 1 至 2000 个字符，合成后可直接播放试听',
            placeholder: '请输入要转换的文字…',
            required: true,
          },
        },
        outputs: tts.outputs,
        timeoutMs: tts.timeoutMs,
        cancellable: tts.capabilities?.cancellableInFlight === true,
        survivesHost: tts.capabilities?.survivesHost,
        planSupported: true,
        validate: (vals) => tts.validate?.(vals),
        run: (vals, invId, sig) =>
          tts.run(vals, invId, invId, sig) as Promise<Record<string, string | number | boolean>>,
      });
    }

    for (const instance of this.registry.getAllInstances()) {
      if (!['ready', 'running', 'unloaded', 'loading', 'releasing'].includes(instance.status)) continue;
      const { id, name, category, capabilities } = instance.descriptor;
      for (const cap of capabilities) {
        if (!this.visible(id, cap.name, 'user')) continue;
        const job = cap.job;
        const fullId = `${id}.${cap.name}`;
        if (fullId === 'qwen3-mlx.tts.synthesize' || !job || job.enabled === false || !validJobMeta(job)) {
          continue;
        }
        const inputMeta: Record<string, DirectFieldMeta> = Object.create(null);
        const inputs = parseL1Fields(
          cap.parametersSchema === undefined ? {} : cap.parametersSchema,
          cap.pathFields,
          inputMeta,
        );
        const outputs = parseL1Fields(cap.returnsSchema);
        if (!inputs || !outputs || !Object.keys(outputs).length) continue;
        entries.push({
          toolId: fullId,
          version: job.version,
          providerInstanceId: id,
          toolGroupName: name,
          capability: cap.name,
          category: category ?? (cap.name.includes('.') ? cap.name.split('.')[0] : 'general'),
          risk: cap.risk ?? 'public-read',
          name: `${name} · ${cap.description || cap.name}`,
          description: cap.description,
          inputs,
          inputMeta: { ...inputMeta },
          outputs,
          timeoutMs: job.timeoutMs ?? 60000,
          cancellable: job.cancellableInFlight === true,
          planSupported: planSet.has(`${fullId}@${job.version}`),
          validate(vals) {
            if (!instance.validate) return;
            let code: string | undefined;
            try {
              code = instance.validate(cap.name, vals);
            } catch {
              throw new StepFailure('INVALID_INPUT', '请检查工具参数');
            }
            if (code !== undefined) {
              throw new StepFailure(/^[A-Z0-9_]{1,64}$/.test(code) ? code : 'INVALID_INPUT', '请检查工具参数');
            }
          },
          async run(vals, invId, sig) {
            const result = await target
              .executePlan(id, cap.name, vals, {
                sessionId: invId,
                toolCallId: invId,
                signal: sig,
              })
              .catch(() => {
                throw new StepFailure('EXECUTION_ERROR', '工具调用失败');
              });
            if (!result.success) {
              const rawCode = result.error?.code;
              throw new StepFailure(
                typeof rawCode === 'string' && /^[A-Z0-9_]{1,64}$/.test(rawCode) ? rawCode : 'EXECUTION_ERROR',
                '工具调用失败',
              );
            }
            const data = result.data as Record<string, unknown>;
            return Object.fromEntries(
              Object.entries(outputs).map(([field, type]) => {
                const value = data && Object.hasOwn(data, field) ? data[field] : undefined;
                const valid =
                  type === 'number'
                    ? Number.isFinite(value)
                    : type === 'boolean'
                      ? typeof value === 'boolean'
                      : typeof value === 'string';
                if (!valid) throw new StepFailure('CONTRACT_VIOLATION', '工具返回字段无效');
                return [field, value as string | number | boolean];
              }),
            );
          },
        });
      }
    }
    return entries;
  }

  directCatalog() {
    return this.directTools().map(
      ({
        toolId,
        version,
        providerInstanceId,
        toolGroupName,
        capability,
        category,
        risk,
        name,
        description,
        inputs,
        inputMeta,
        outputs,
        cancellable,
        planSupported,
      }) => ({
        toolId,
        version,
        toolGroupId: providerInstanceId,
        toolGroupName,
        capability,
        category,
        risk,
        name,
        description,
        inputs,
        inputMeta,
        outputs,
        cancellable,
        planSupported,
      }),
    );
  }

  submitDirect(body: Record<string, unknown>, jobs: import('../../jobs/core/jobs-host.service').JobsHostService) {
    if (!body || typeof body !== 'object' || Object.keys(body).some(k => !['toolId','version','inputs'].includes(k)))
      throw Error('INVALID_INPUT');
    const { toolId, version, inputs } = body;
    if (typeof toolId === 'string' && this.registry.getAllInstances().some(({descriptor:t}) =>
      t.capabilities.some(c => toolId === t.id + '.' + c.name && !this.visible(t.id,c.name,'user'))))
      throw Error('PERMISSION_DENIED');
    const tool = this.directTools().find(t => t.toolId === toolId && t.version === version);
    if (!tool?.providerInstanceId) throw Error('TOOL_UNAVAILABLE');
    if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs) ||
        Object.keys(inputs).some(k => !Object.hasOwn(tool.inputs, k)) ||
        Buffer.byteLength(JSON.stringify(inputs)) > 65536) throw Error('INVALID_INPUT');
    const rawInputs = inputs as Record<string, unknown>;
    const values: Record<string, string | number | boolean> = {};
    for (const [key, type] of Object.entries(tool.inputs)) {
      const meta = tool.inputMeta[key];
      const val = Object.hasOwn(rawInputs, key) ? rawInputs[key] : undefined;
      if (val === undefined || (type === 'string' && val === '' && meta?.required === false)) {
        if (meta?.defaultValue !== undefined) {
          values[key] = meta.defaultValue;
          continue;
        }
        if (meta?.required === false) continue;
        throw Error('INVALID_INPUT');
      }
      if (typeof val !== type || (type === 'number' && !Number.isFinite(val))) throw Error('INVALID_INPUT');
      if (meta?.options && !meta.options.includes(String(val))) throw Error('INVALID_INPUT');
      values[key] = val as string | number | boolean;
    }
    const id = tool.providerInstanceId;
    const capability = tool.capability;
    const cancellable = tool.cancellable;
    const cap = this.registry.get(id)?.descriptor.capabilities.find(c => c.name === capability);
    if (!cap) throw Error('TOOL_UNAVAILABLE');
    let handle: InvocationHandle;
    let data: ToolResult['data'];
    const job = jobs.submitToolbox({
      toolId: tool.toolId, version: tool.version, name: tool.name, providerInstanceId: id,
      inputs: {}, outputs: { invocationId: 'string' }, resources: cap.resources,
      timeoutMs: tool.timeoutMs, capabilities: { cancellableInFlight: cancellable, survivesHost: tool.survivesHost ?? cap.job?.survivesHost },
      run: async (_, jobId, key, signal, leases) => {
        const step = { sessionId: jobId, stepId: 'run', resourceLeases: leases!, signal };
        const selected = this.directTools(handle, step).find(t => t.toolId === toolId && t.version === version);
        if (!selected) throw new StepFailure('TOOL_UNAVAILABLE', '工具已不可用');
        selected.validate?.(values);
        data = await selected.run(values, key, signal);
        if (Buffer.byteLength(JSON.stringify(data) ?? '') > 65536)
          throw new StepFailure('OUTPUT_LIMIT', '工具结果过大');
        return { invocationId: handle.id };
      },
    });
    try {
      const { invocationId, completion } = this.invocations.start({
        reportPolicy: { inputs: values, fields: tool.inputMeta, outputs: { ...tool.outputs, ...cap.returnsSchema } },
        caller: { principal: 'user', jobId: job.jobId, stepId: 'run' }, toolId: id, capability, cancellable,
        cancelJob: job.cancel,
      }, async current => {
        handle = current;
        const terminal = await job.settled;
        if (terminal.state === 'succeeded') return { success: true, data };
        if (terminal.state === 'cancelled') return { success: false, error: { code: 'CANCELLED', message: '工具调用已取消' } };
        const code = terminal.error?.code ?? 'EXECUTION_ERROR';
        const message = code === 'TOOL_TIMEOUT' ? '工具调用超时' : current.diagnostic || terminal.error?.message || '工具调用失败';
        return { success: false, error: { code, message } };
      });
      void completion.catch(() => this.logger.error('工具调用账本结算失败 ' + invocationId));
      return { invocationId, jobId: job.jobId };
    } catch (error) {
      job.cancel();
      throw error;
    }
  }

  private async executeCore(
    toolId: string, capability: string, params: Record<string, unknown>,
    context: ToolContext | ExtendedToolContext, invocation: InvocationHandle, hooks?: ToolExecutorHooks,
  ): Promise<ToolResult> {
    // 查找工具
    const tool = this.registry.get(toolId);
    if (!tool) {
      const result: ToolResult = {
        success: false,
        error: {
          code: ToolErrorCodes.TOOL_NOT_FOUND,
          message: `工具 ${toolId} 未找到`,
        },
      };
      return result;
    }

    // 检查工具是否就绪
    if (this.revokedInstances.has(tool) || this.draining.has(toolId) || !['ready','running','unloaded','loading','releasing'].includes(tool.status)) {
      const result: ToolResult = {
        success: false,
        error: {
          code: ToolErrorCodes.TOOL_NOT_READY,
          message: `工具 ${toolId} 未就绪，当前状态: ${tool.status}`,
        },
      };
      return result;
    }

    // 检查工具是否支持该能力
    const capabilityDef = tool.descriptor.capabilities.find(
      (c) => c.name === capability,
    );
    if (!capabilityDef) {
      const result: ToolResult = {
        success: false,
        error: {
          code: ToolErrorCodes.CAPABILITY_NOT_FOUND,
          message: `工具 ${toolId} 不支持能力 ${capability}`,
        },
      };
      return result;
    }

    // A service capability must never fall through to an unmanaged provider.
    if (capabilityDef.service) {
      return {
        success: false,
        error: { code: ToolErrorCodes.TOOL_NOT_READY, message: '受管服务执行尚不可用' },
      };
    }

    // 契约基线解析：声明了 category 的工具，其能力出入参以注册表契约为强制基线
    // （插件 manifest 的 Schema 只能补充约束，不能替代或放松契约 —— 防止省略 Schema 绕过校验）
    let contractCap: CapabilityContract | undefined;
    if (tool.descriptor.category) {
      const contract = getDefaultRegistry().get(
        tool.descriptor.category,
        tool.descriptor.contractVersion ?? '',
      );
      if (!contract) {
        // fail-closed：能加载到这里的类别工具理论上已通过加载时校验，
        // 若运行时契约不可得（注册表被裁剪等），拒绝执行而非放行
        const result: ToolResult = {
          success: false,
          error: {
            code: ToolErrorCodes.CONTRACT_VIOLATION,
            message: `工具 ${toolId} 声明契约 ${tool.descriptor.category}@${tool.descriptor.contractVersion ?? '未声明版本'} 不可用，拒绝执行`,
          },
        };
        return result;
      }
      contractCap = contract.capabilities.find((c) => c.name === capability);
    }

    // 调用时入参校验：契约 Schema（强制基线）+ manifest Schema（补充约束）均须通过；
    // 宽松策略只校验声明过的字段，与无类别的存量工具兼容
    const paramErrors = this.checkSchemas(params, [
      { origin: '契约', schema: contractCap?.parameters as Record<string, ContractFieldSchema> | undefined },
      { origin: '声明', schema: capabilityDef.parametersSchema as Record<string, ContractFieldSchema> | undefined },
    ], 'parameters');
    if (paramErrors.length > 0) {
      const result: ToolResult = {
        success: false,
        error: {
          code: ToolErrorCodes.PARAMETER_VALIDATION_ERROR,
          message: `工具 ${toolId}.${capability} 参数校验失败: ${paramErrors.join('; ')}`,
        },
      };
      return result;
    }

    // 获取扩展上下文
    const extendedContext = context as ExtendedToolContext;
    const sessionId = extendedContext.sessionId || generateSessionId();
    const toolCallId = extendedContext.toolCallId || sessionId;
    const signal = extendedContext.signal;
    const onUpdate = extendedContext.onUpdate;
    const effectiveHooks = hooks || extendedContext.hooks;

    // 执行前钩子
    if (effectiveHooks?.beforeToolCall) {
      const beforeResult = await effectiveHooks.beforeToolCall(
        {
          assistantMessage: {} as any,
          toolCall: { id: toolCallId, name: `${toolId}.${capability}` } as any,
          args: params,
          context: {
            messages: [],
          },
        },
        signal
      );
      if (beforeResult?.block) {
        return {
          success: false,
          error: {
            code: ToolErrorCodes.EXECUTION_BLOCKED,
            message: beforeResult.reason || 'Blocked by beforeToolCall hook',
          },
        };
      }
    }

    const { resourceLeases, interactiveWaitTimeoutMs, stepId, service: _untrustedService, ...pluginContext } = extendedContext;
    const unpin = tool instanceof ToolRuntime ? tool.pin() : undefined;
    const requirements = capabilityDef.resources ?? [{ key: 'instance:' + toolId }];
    let acquired: ResourceLease[] = [];
    let started = false;
    let startTime = Date.now();
    try {
      let result: ToolResult;
      const markStopping = () => {
        for (const lease of acquired) this.pool.markDraining(lease);
      };
      try {
        if (this.inspectInstance(toolId).fenced) throw Error('RESOURCE_WAIT_TIMEOUT');
        const decision = this.invocations.policy.authorize(tool.descriptor, capabilityDef,
          invocation.caller, sessionId, params, invocation.signal);
        const verifyGrant = typeof decision === 'function' ? decision : await decision;
        if (tool instanceof ToolRuntime) {
          invocation.signal.throwIfAborted();
          await tool.prepare();
          invocation.signal.throwIfAborted();
          verifyGrant();
        }
        if (resourceLeases === undefined) {
          acquired = await this.pool.acquireInteractiveAll(requirements,
            { class: 'interactive', ownerId: sessionId, label: tool.descriptor.name },
            { timeoutMs: interactiveWaitTimeoutMs ?? 4000, signal: invocation.signal });
        }
        const check = () => {
          if (this.revokedInstances.has(tool) || this.draining.has(toolId)) throw Error('TOOL_STOPPED');
          verifyGrant();
          invocation.signal.throwIfAborted();
          signal?.throwIfAborted();
          if (this.inspectInstance(toolId).fenced) throw Error('RESOURCE_WAIT_TIMEOUT');
          if (this.registry.get(toolId) !== tool || !['ready','running','unloaded','loading','releasing'].includes(tool.status)) {
            throw new Error('TOOL_STOPPED');
          }
          if (resourceLeases !== undefined && !this.pool.covers(resourceLeases, requirements, sessionId, stepId)) {
            throw new Error('RESOURCE_LEASE_INVALID');
          }
        };
        check();
        invocation.running();
        await this.gateway.emit(MOTOR_TOPICS.TOOL_STARTED, {
          sessionId, tool: toolId, capability, toolName: tool.descriptor.name, toolCallId,
        });
        started = true;
        startTime = Date.now();
        check();
        signal?.addEventListener('abort', markStopping, { once: true });
        this.executing.set(toolId, (this.executing.get(toolId) ?? 0) + 1);
        try {
          result = await tool.execute(capability, params, {
            ...pluginContext, reportProgress: invocation.progress, publicBaseUrl: extendedContext.publicBaseUrl ?? this.publicBaseUrl,
          });
        } finally {
          const remaining = this.executing.get(toolId)! - 1;
          if (remaining) this.executing.set(toolId, remaining);
          else this.executing.delete(toolId);
        }
      } finally {
        signal?.removeEventListener('abort', markStopping);
        // Borrowed leases are released by the plan runner after its own execution settles.
        for (const lease of acquired) this.pool.release(lease);
        unpin?.();
      }

      // 调用时出参校验：契约 Schema（强制基线）+ manifest Schema（补充约束）。
      // 插件输出不合契约即判失败，坏结果不向总线扩散（运行层兜底）
      if (result.success) {
        const returnErrors = this.checkSchemas(result.data, [
          { origin: '契约', schema: contractCap?.returns as Record<string, ContractFieldSchema> | undefined },
          { origin: '声明', schema: capabilityDef.returnsSchema as Record<string, ContractFieldSchema> | undefined },
        ], 'result');
        if (returnErrors.length > 0) {
          this.logger.error(
            `工具 ${toolId}.${capability} 输出不符合契约: ${returnErrors.join('; ')}`,
          );
          result = {
            success: false,
            error: {
              code: ToolErrorCodes.CONTRACT_VIOLATION,
              message: `工具 ${toolId}.${capability} 输出不符合契约: ${returnErrors.join('; ')}`,
            },
          };
        }
      }

      // 执行后钩子
      if (effectiveHooks?.afterToolCall) {
        await effectiveHooks.afterToolCall(
          {
            assistantMessage: {} as any,
            toolCall: { id: toolCallId, name: `${toolId}.${capability}` } as any,
            args: params,
            result: this.toAgentToolResult(result),
            isError: !result.success,
            context: {
              messages: [],
            },
          },
          signal
        );
      }

      // 发送 completed 事件
      await this.gateway.emit(MOTOR_TOPICS.TOOL_COMPLETED, {
        sessionId,
        tool: toolId,
        capability,
        duration: Date.now() - startTime,
        success: result.success,
        toolCallId,
      });

      this.logger.log(
        `工具执行完成: ${toolId}.${capability}, 耗时: ${Date.now() - startTime}ms`,
      );

      return result;
    } catch (error) {
      // 发送 failed 事件
      const errorMessage = error instanceof Error ? error.message : String(error);

      if (started) await this.gateway.emit(MOTOR_TOPICS.TOOL_FAILED, {
        sessionId,
        tool: toolId,
        capability,
        error: signal?.aborted ? ToolErrorCodes.CANCELLED : ToolErrorCodes.EXECUTION_ERROR,
        duration: Date.now() - startTime,
        toolCallId,
      });

      this.logger.error(`工具执行失败: ${toolId}.${capability}`);

      const code = signal?.aborted ? ToolErrorCodes.CANCELLED :
        ['USER_STOPPED','PERMISSION_DENIED','RESOURCE_WAIT_TIMEOUT', 'RESOURCE_LEASE_INVALID', 'TOOL_STOPPED',
          'PATH_ESCAPE', 'TOOL_CONFIG_CHANGED', 'DEVELOPMENT_RESTART_REQUIRED', 'TOOL_UNAVAILABLE'].includes(errorMessage)
          ? errorMessage : ToolErrorCodes.EXECUTION_ERROR;
      const friendlyMessages: Record<string, string> = {
        RESOURCE_WAIT_TIMEOUT: '工具所需资源正被其他任务占用，等待超时，请稍后再试',
        RESOURCE_LEASE_INVALID: '工具资源授权已失效，请重试',
        TOOL_STOPPED: '工具已停止或暂不可用',
      };

      return {
        success: false,
        error: {
          code,
          message: friendlyMessages[code] ?? errorMessage,
        },
      };
    }
  }

  /**
   * 依次执行多份 Schema 校验，汇总错误（带来源标注）。
   * 空 Schema / 未声明跳过 —— 保证「契约未定义该字段且插件也未声明」时不误伤。
   */
  private checkSchemas(
    value: unknown,
    schemas: Array<{ origin: string; schema?: Record<string, ContractFieldSchema> }>,
    rootName: string,
  ): string[] {
    const errors: string[] = [];
    for (const { origin, schema } of schemas) {
      if (!schema || Object.keys(schema).length === 0) continue;
      const check = validateFields(value, schema, rootName);
      for (const err of check.errors) {
        errors.push(`[${origin}] ${err}`);
      }
    }
    return errors;
  }

  /**
   * 宿主对外 HTTP 基地址（TTS 音频等静态资源经 /tts-cache 暴露给 Body）
   */
  private get publicBaseUrl(): string {
    const port = process.env.PORT ?? '12002';
    return `http://127.0.0.1:${port}`;
  }

  /**
   * 将 ToolResult 转换为 AgentToolResult 格式
   */
  private toAgentToolResult<T = unknown>(result: ToolResult): AgentToolResult<T> {
    if (result.success) {
      return {
        content: [
          {
            type: 'text' as const,
            text: typeof result.data === 'string'
              ? result.data
              : JSON.stringify(result.data),
          },
        ],
        details: result.data as any,
      };
    } else {
      return {
        content: [
          {
            type: 'text' as const,
            text: result.error?.message || 'Unknown error',
          },
        ],
        details: result.error as any,
        terminate: true,
      };
    }
  }

  /**
   * 执行工具能力（通过能力名称自动查找工具）
   */
  async executeByCapability(
    capability: string,
    params: Record<string, unknown>,
    context: ExtendedToolContext,
  ): Promise<ToolResult> {
    const tool = this.registry.findByCapability(capability);
    if (!tool) {
      return this.execute('', capability, params, context);
    }

    return this.execute(tool.descriptor.id, capability, params, context);
  }
}
