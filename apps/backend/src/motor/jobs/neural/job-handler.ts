import { Injectable, OnModuleInit } from '@nestjs/common';
import { TOPIC } from 'neural-topics';
import { NeuralCoreService } from '../../../neural/neural-core/neural-core.service';
import { NeuralHttpService } from '../../../neural/neural-http/neural-http.service';
import type { BusMessage, Capability } from '../../../neural/interfaces';
import { JobsHostService } from '../core/jobs-host.service';
import { JobError } from '../jobs.errors';
import type { JobSnapshot } from '../jobs.types';
import { JOB_ACTOR } from './job-events';

const queryTopics = [TOPIC.MOTOR_JOB_GET, TOPIC.MOTOR_JOB_QUEUE_GET, TOPIC.MOTOR_JOB_RESULT] as const;
const TRUSTED_QUEUE_RUNTIMES = new Set(['nest', 'electron']);
const TRUSTED_QUEUE_SYSTEMS = new Set(['neural', 'brain', 'body', 'motor']);

function assertQueueCaller(source: BusMessage['source'] | undefined): void {
  if (!source || typeof source !== 'object'
    || typeof source.actorId !== 'string' || !source.actorId.trim()
    || !TRUSTED_QUEUE_RUNTIMES.has(source.runtime)
    || !TRUSTED_QUEUE_SYSTEMS.has(source.system)) {
    throw new JobError('JOB_SCOPE_MISMATCH', 'Untrusted queue query caller');
  }
}
const topics = [
  TOPIC.MOTOR_JOB_SUBMIT,
  TOPIC.MOTOR_JOB_GET,
  TOPIC.MOTOR_JOB_QUEUE_GET,
  TOPIC.MOTOR_JOB_CANCEL,
  TOPIC.MOTOR_JOB_CONTINUE,
  TOPIC.MOTOR_JOB_RESULT,
] as const;

function statusResponse(job: JobSnapshot): JobSnapshot {
  const messageByState: Record<JobSnapshot['state'], string> = {
    accepted: '等待执行',
    running: job.progress?.message ?? '正在执行',
    awaiting_approval: '等待权限审批',
    cancelling: '正在取消',
    timing_out: job.reason ?? '超时停止中',
    succeeded: '任务已完成',
    failed: '任务失败',
    cancelled: '任务已取消',
    interrupted: '上次任务已中断',
    unknown: '任务状态未知',
  };
  return { ...job, progress: { ...job.progress, message: messageByState[job.state] } };
}

@Injectable()
export class JobHandler implements OnModuleInit {
  constructor(private readonly host: JobsHostService, private readonly core: NeuralCoreService,
    private readonly http: NeuralHttpService) {}
  onModuleInit(): void {
    this.core.registerInternalActor(JOB_ACTOR);
    const capabilities: Capability[] = topics.map(topic => ({ id: topic, topic, actor: JOB_ACTOR,
      kinds: (queryTopics as readonly string[]).includes(topic) ? ['query'] : ['command'],
      mode: 'once', enabled: true, online: true }));
    this.core.registerCapabilities(capabilities);
    this.http.registerCommandHandler(this);
  }
  canHandle(topic: string): boolean { return topics.includes(topic as typeof topics[number]); }
  async handleCommand(message: BusMessage) {
    try {
      if (!this.canHandle(message.topic)) throw new JobError('JOB_INVALID_INPUT', 'Unsupported Job topic');
      const query = (queryTopics as readonly string[]).includes(message.topic);
      if (message.kind !== (query ? 'query' : 'command')) throw new JobError('JOB_INVALID_INPUT', 'Wrong message kind for Job operation');
      if (message.topic === TOPIC.MOTOR_JOB_SUBMIT) {
        const result = this.host.submit(message.payload);
        return { success: true, data: { jobId: result.job.jobId, kind: result.job.kind,
          ...(result.job.agentId ? { agentId: result.job.agentId } : {}),
          state: result.job.state, seq: result.job.seq, reused: result.reused } };
      }
      if (message.topic === TOPIC.MOTOR_JOB_QUEUE_GET) {
        assertQueueCaller(message.source);
        const raw = message.payload;
        if (raw !== undefined) {
          if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(key => key !== 'recent')) {
            throw new JobError('JOB_INVALID_INPUT', 'Expected only an optional queue history limit');
          }
          const recent = (raw as { recent?: unknown }).recent;
          if (recent !== undefined && (!Number.isSafeInteger(recent) || (recent as number) < 0 || (recent as number) > 50)) {
            throw new JobError('JOB_INVALID_INPUT', 'Invalid queue history limit');
          }
        }
        const recent = (raw as { recent?: number } | undefined)?.recent ?? 50;
        return { success: true, data: this.host.queueForNeural(recent) };
      }
      const payload = message.payload as { jobId?: unknown; seq?: number };
      const continuing = message.topic === TOPIC.MOTOR_JOB_CONTINUE;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).some(key => key !== 'jobId' && !(continuing && key === 'seq'))
        || typeof payload.jobId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(payload.jobId)) {
        throw new JobError('JOB_INVALID_INPUT', 'Expected only a valid jobId');
      }
      if (continuing) {
        if (!Number.isSafeInteger(payload.seq)) throw new JobError('JOB_INVALID_INPUT', 'Expected a Job sequence');
        return { success: true, data: statusResponse(await this.host.continue(payload.jobId, payload.seq!)) };
      }
      const data = message.topic === TOPIC.MOTOR_JOB_GET ? statusResponse(this.host.get(payload.jobId))
        : message.topic === TOPIC.MOTOR_JOB_CANCEL ? this.host.cancel(payload.jobId) : this.host.result(payload.jobId);
      return { success: true, data };
    } catch (error) {
      return { success: false, code: error instanceof JobError ? error.code : 'JOB_INTERNAL_ERROR',
        msg: error instanceof JobError ? error.message : 'Job operation failed' };
    }
  }
}
