import { Injectable, OnModuleInit } from '@nestjs/common';
import { TOPIC } from 'neural-topics';
import { NeuralCoreService } from '../../neural/neural-core/neural-core.service';
import { NeuralHttpService } from '../../neural/neural-http/neural-http.service';
import type { BusMessage, Capability } from '../../neural/interfaces';
import { BRAIN_CORTEX_ACTOR } from '../cortex/brain-cortex.actor';
import {
  ModelConfigAdminError,
  ModelConfigAdminService,
} from './model-config-admin.service';

/**
 * 档案与密钥维护的 Neural 处理器（human-33k）。
 *
 * 写法沿用 JobHandler：显式的 topic 列表、校验 message.kind、拒绝负载里的未知字段、错误带 code。
 * 只做负载校验和转交，业务在 ModelConfigAdminService。
 * brain.language.providers.* 前缀已由 BrainCortexService 认领，所以连通测试（providers.test）在 cortex 里处理，不在这里。
 */
const QUERY_TOPICS = [TOPIC.BRAIN_LANGUAGE_PROFILES_READ, TOPIC.BRAIN_LANGUAGE_SECRETS_READ] as const;
const COMMAND_TOPICS = [
  TOPIC.BRAIN_LANGUAGE_PROFILES_SAVE,
  TOPIC.BRAIN_LANGUAGE_PROFILES_UPSERT,
  TOPIC.BRAIN_LANGUAGE_PROFILES_DELETE,
  TOPIC.BRAIN_LANGUAGE_SECRETS_SET,
  TOPIC.BRAIN_LANGUAGE_SECRETS_CLEAR,
] as const;
const TOPICS = [...QUERY_TOPICS, ...COMMAND_TOPICS] as const;

/** 每个 topic 允许出现在负载里的键；多出来的键直接拒绝 */
const PAYLOAD_KEYS: Record<(typeof TOPICS)[number], readonly string[]> = {
  [TOPIC.BRAIN_LANGUAGE_PROFILES_READ]: [],
  [TOPIC.BRAIN_LANGUAGE_PROFILES_SAVE]: ['text', 'revision', 'dryRun'],
  [TOPIC.BRAIN_LANGUAGE_PROFILES_UPSERT]: ['name', 'profile', 'revision'],
  [TOPIC.BRAIN_LANGUAGE_PROFILES_DELETE]: ['name', 'revision', 'replacementDefault'],
  [TOPIC.BRAIN_LANGUAGE_SECRETS_READ]: [],
  [TOPIC.BRAIN_LANGUAGE_SECRETS_SET]: ['name', 'value', 'revision'],
  [TOPIC.BRAIN_LANGUAGE_SECRETS_CLEAR]: ['name', 'revision', 'confirmReferences'],
};

type Payload = Record<string, unknown>;
const isObject = (value: unknown): value is Payload =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

@Injectable()
export class ModelConfigAdminHandler implements OnModuleInit {
  constructor(
    private readonly admin: ModelConfigAdminService,
    private readonly core: NeuralCoreService,
    private readonly http: NeuralHttpService,
  ) {}

  onModuleInit(): void {
    // registerCapabilities 从已登记的 actor 取实例信息，所以顺序是 actor、能力、处理器。
    // 同一进程重复登记同一个 actor 是安全的。
    this.core.registerInternalActor(BRAIN_CORTEX_ACTOR);
    const capabilities: Capability[] = TOPICS.map((topic) => ({
      id: topic,
      topic,
      actor: BRAIN_CORTEX_ACTOR,
      kinds: [(QUERY_TOPICS as readonly string[]).includes(topic) ? 'query' : 'command'],
      mode: 'once',
      enabled: true,
      online: true,
    }));
    this.core.registerCapabilities(capabilities);
    this.http.registerCommandHandler(this);
  }

  canHandle(topic: string): boolean {
    return (TOPICS as readonly string[]).includes(topic);
  }

  async handleCommand(message: BusMessage): Promise<{ success: boolean; data?: unknown; code?: string; msg?: string }> {
    try {
      const topic = message.topic as (typeof TOPICS)[number];
      if (!this.canHandle(message.topic)) {
        throw new ModelConfigAdminError('INVALID_INPUT', 'Unsupported model config topic');
      }
      const query = (QUERY_TOPICS as readonly string[]).includes(topic);
      if (message.kind !== (query ? 'query' : 'command')) {
        throw new ModelConfigAdminError('INVALID_INPUT', `Wrong message kind for ${topic}`);
      }
      const payload = this.readPayload(message.payload, PAYLOAD_KEYS[topic], topic);
      const data = topic === TOPIC.BRAIN_LANGUAGE_PROFILES_READ
        ? this.admin.readProfilesFile()
        : topic === TOPIC.BRAIN_LANGUAGE_PROFILES_SAVE
          ? payload.dryRun === true
            ? { ...this.admin.validateProfilesText({ text: String(payload.text ?? '') }), written: false }
            : this.admin.saveProfilesText({ text: String(payload.text ?? ''), revision: String(payload.revision ?? '') })
          : topic === TOPIC.BRAIN_LANGUAGE_PROFILES_UPSERT
            ? await this.admin.upsertProfile({
                name: String(payload.name ?? ''),
                profile: payload.profile as Record<string, unknown>,
                revision: String(payload.revision ?? ''),
              })
            : topic === TOPIC.BRAIN_LANGUAGE_PROFILES_DELETE
              ? this.admin.deleteProfile({
                  name: String(payload.name ?? ''),
                  revision: String(payload.revision ?? ''),
                  replacementDefault: typeof payload.replacementDefault === 'string' ? payload.replacementDefault : undefined,
                })
              : topic === TOPIC.BRAIN_LANGUAGE_SECRETS_READ
                ? this.admin.readSecrets()
                : topic === TOPIC.BRAIN_LANGUAGE_SECRETS_SET
                  ? this.admin.setSecret({
                      name: String(payload.name ?? ''),
                      value: String(payload.value ?? ''),
                      revision: String(payload.revision ?? ''),
                    })
                  : this.admin.clearSecret({
                      name: String(payload.name ?? ''),
                      revision: String(payload.revision ?? ''),
                      confirmReferences: payload.confirmReferences === true,
                    });
      return { success: true, data };
    } catch (error) {
      if (error instanceof ModelConfigAdminError) {
        return { success: false, code: error.code, msg: error.message, ...(error.data ? { data: error.data } : {}) };
      }
      return {
        success: false,
        code: 'MODEL_CONFIG_INTERNAL_ERROR',
        msg: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private readPayload(value: unknown, allowedKeys: readonly string[], topic: string): Payload {
    if (!isObject(value)) {
      throw new ModelConfigAdminError('INVALID_INPUT', `payload must be an object for ${topic}`);
    }
    const unsupported = Object.keys(value).filter((key) => !allowedKeys.includes(key));
    if (unsupported.length > 0) {
      throw new ModelConfigAdminError('INVALID_INPUT', `Unsupported payload fields for ${topic}: ${unsupported.join(', ')}`);
    }
    return value;
  }
}
