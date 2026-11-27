import { Injectable } from '@nestjs/common';
import {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  Context,
  Model,
  ProviderStreamOptions,
} from '@earendil-works/pi-ai';
import { BrainModelProfileConfig } from './config.types';
import {
  CONNECTION_TEST_MAX_TOKENS,
  CONNECTION_TEST_PROMPT,
  CONNECTION_TEST_PROVIDER,
  CONNECTION_TEST_TEXT_PREVIEW_LENGTH,
  CONNECTION_TEST_TIMEOUT_MS,
  ConnectionTestInput,
  ConnectionTestResult,
  classifyConnectionError,
  redactSecret,
} from './connection-test';
import { ModelConfigService } from './model-config.service';
import { ProviderAuthService } from './provider-auth.service';

const DEFAULT_TIMEOUT_MS = 600_000;
const DEFAULT_RETRY_ATTEMPTS = 2;
const PI_AI_MODULE = '@earendil-works/pi-ai';
const PI_AI_PROVIDERS_ALL_MODULE = '@earendil-works/pi-ai/providers/all';
const dynamicImport = <T = unknown>(specifier: string): Promise<T> =>
  new Function('s', 'return import(s)')(specifier) as Promise<T>;

export interface LlmRequest {
  profileName?: string;
  context: Context;
  options?: ProviderStreamOptions;
  timeoutMs?: number;
  retryAttempts?: number;
}

export interface LlmResolvedModel {
  profileName: string;
  profile: BrainModelProfileConfig;
  model: Model<Api>;
}

@Injectable()
export class LlmService {
  constructor(
    private readonly modelConfigService: ModelConfigService,
    private readonly providerAuthService: ProviderAuthService,
  ) {}

  async resolveModel(profileName?: string): Promise<LlmResolvedModel> {
    const { name, profile } = this.modelConfigService.getProfile(profileName, {
      strictEnv: false,
    });
    return {
      profileName: name,
      profile,
      model: await this.createModelFromProfile(profile),
    };
  }

  async validateModelInitialization(profileName?: string): Promise<{ valid: boolean; error?: string }> {
    try {
      await this.resolveModel(profileName);
      return { valid: true };
    } catch (error) {
      return {
        valid: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * 连通测试（human-33k）：真实发送一条最短消息，确认「地址 + 密钥 + 模型」可用。
   * 与 complete() 用同一个调用入口和同一段模型构造代码；只请求 /models 证明不了模型可调用。
   * 不写任何文件，响应里只有成功与否、耗时、错误类别与脱敏后的错误文本。
   */
  async testConnection(input: ConnectionTestInput): Promise<ConnectionTestResult> {
    const startedAt = Date.now();
    let model: Model<Api>;
    let apiKey: string | undefined;
    try {
      if ('profile' in input) {
        const resolved = await this.resolveModel(input.profile);
        model = input.model ? { ...resolved.model, id: input.model, name: input.model } : resolved.model;
        apiKey = await this.providerAuthService.resolveApiKey(resolved.profileName, resolved.profile);
      } else {
        model = await this.createModelFromProfile({
          provider: input.provider || CONNECTION_TEST_PROVIDER,
          model: input.model,
          api: input.api,
          baseUrl: input.baseUrl,
          reasoning: input.reasoning ?? false,
        });
        apiKey = input.apiKeyEnv ? process.env[input.apiKeyEnv] : undefined;
        if (input.apiKeyEnv && !apiKey) {
          return {
            ok: false,
            latencyMs: 0,
            category: 'auth',
            error: `密钥变量 ${input.apiKeyEnv} 没有设置`,
          };
        }
      }
    } catch (error) {
      return this.connectionFailure(startedAt, error, undefined, false);
    }

    const options: ProviderStreamOptions = {
      maxTokens: CONNECTION_TEST_MAX_TOKENS,
      ...(apiKey ? { apiKey } : {}),
    };
    const { controller, cleanup } = this.createTimeoutController(CONNECTION_TEST_TIMEOUT_MS);
    try {
      const models = await this.getModels();
      const result = await models.complete(
        model,
        { messages: [{ role: 'user', content: CONNECTION_TEST_PROMPT, timestamp: Date.now() }] },
        { ...options, signal: controller.signal },
      );
      const latencyMs = Date.now() - startedAt;
      if (result.stopReason === 'stop' || result.stopReason === 'length') {
        const text = result.content
          .filter((block) => block.type === 'text')
          .map((block) => (block as { text: string }).text)
          .join('')
          .trim();
        return {
          ok: true,
          latencyMs,
          stopReason: result.stopReason,
          ...(text ? { textPreview: text.slice(0, CONNECTION_TEST_TEXT_PREVIEW_LENGTH) } : {}),
        };
      }
      return this.connectionFailure(
        startedAt,
        new Error(result.errorMessage || `stopReason: ${result.stopReason}`),
        apiKey,
        controller.signal.aborted,
      );
    } catch (error) {
      return this.connectionFailure(startedAt, error, apiKey, controller.signal.aborted);
    } finally {
      cleanup();
    }
  }

  private connectionFailure(
    startedAt: number,
    error: unknown,
    secret: string | undefined,
    aborted: boolean,
  ): ConnectionTestResult {
    const raw = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      category: aborted ? 'network' : classifyConnectionError(raw),
      error: redactSecret(raw, secret),
    };
  }

  private modelsInstance?: import('@earendil-works/pi-ai').MutableModels;

  async getModels(): Promise<import('@earendil-works/pi-ai').MutableModels> {
    if (!this.modelsInstance) {
      const { builtinModels } = await dynamicImport<typeof import('@earendil-works/pi-ai/providers/all')>(
        PI_AI_PROVIDERS_ALL_MODULE,
      );
      this.modelsInstance = builtinModels();
    }
    return this.modelsInstance;
  }

  async complete(request: LlmRequest): Promise<AssistantMessage> {
    const resolved = await this.resolveModel(request.profileName);
    const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const retryAttempts = request.retryAttempts ?? DEFAULT_RETRY_ATTEMPTS;
    const models = await this.getModels();

    return this.retry(async () => {
      const { controller, cleanup } = this.createTimeoutController(timeoutMs);
      try {
        return await models.complete(
          resolved.model,
          request.context,
          await this.buildStreamOptions(
            resolved.profileName,
            resolved.profile,
            request.options,
            controller.signal,
          ),
        );
      } catch (error) {
        throw this.mapError(error, resolved.profileName, resolved.profile.provider);
      } finally {
        cleanup();
      }
    }, retryAttempts);
  }

  async stream(request: LlmRequest): Promise<AssistantMessageEventStream> {
    const resolved = await this.resolveModel(request.profileName);
    const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const { controller, cleanup } = this.createTimeoutController(timeoutMs);
    const models = await this.getModels();

    try {
      const eventStream = models.stream(
        resolved.model,
        request.context,
        await this.buildStreamOptions(
          resolved.profileName,
          resolved.profile,
          request.options,
          controller.signal,
        ),
      );
      void eventStream.result().finally(cleanup);
      return eventStream;
    } catch (error) {
      cleanup();
      throw this.mapError(error, resolved.profileName, resolved.profile.provider);
    }
  }

  async streamSimple(
    model: Model<Api>,
    context: Context,
    options?: import('@earendil-works/pi-ai').SimpleStreamOptions,
  ): Promise<AssistantMessageEventStream> {
    const models = await this.getModels();
    return models.streamSimple(model, context, options);
  }

  private async createModelFromProfile(profile: BrainModelProfileConfig): Promise<Model<Api>> {
    const modelId = profile.model?.trim();
    if (!modelId) {
      throw new Error(`profile "${profile.provider}" has no resolved model`);
    }
    // custom provider: 从本地配置构建 OpenAI-compatible model
    if (profile.baseUrl && profile.api) {
      return {
        id: modelId,
        name: modelId,
        api: profile.api,
        provider: profile.provider,
        baseUrl: profile.baseUrl,
        reasoning: profile.reasoning ?? false,
        input: ['text'],
        cost: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
        },
        contextWindow: profile.contextWindow ?? 128_000,
        maxTokens: profile.maxTokens ?? 16_384,
      };
    }

    const models = await this.getModels();
    const model = models.getModel(profile.provider, modelId);
    if (!model) {
      throw new Error(`Model "${modelId}" for provider "${profile.provider}" not found in catalog`);
    }
    return model as Model<Api>;
  }

  private async getPiAi(): Promise<typeof import('@earendil-works/pi-ai')> {
    return dynamicImport<typeof import('@earendil-works/pi-ai')>(PI_AI_MODULE);
  }

  private async buildStreamOptions(
    profileName: string,
    profile: BrainModelProfileConfig,
    options: ProviderStreamOptions | undefined,
    signal: AbortSignal,
  ): Promise<ProviderStreamOptions> {
    const apiKey = await this.providerAuthService.resolveApiKey(profileName, profile);
    return {
      ...(options ?? {}),
      signal,
      ...(apiKey ? { apiKey } : {}),
    };
  }

  private createTimeoutController(timeoutMs: number): {
    controller: AbortController;
    cleanup: () => void;
  } {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    return {
      controller,
      cleanup: () => clearTimeout(timer),
    };
  }

  private async retry<T>(
    task: () => Promise<T>,
    attempts: number,
  ): Promise<T> {
    let lastError: unknown;
    const total = Math.max(1, attempts);
    for (let i = 0; i < total; i++) {
      try {
        return await task();
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }

  private mapError(error: unknown, profileName: string, provider: string): Error {
    const message = error instanceof Error ? error.message : String(error);
    return new Error(
      `[llm:${profileName}/${provider}] ${message}`,
    );
  }
}
