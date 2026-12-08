import type { BaseResponse } from '@shared/types/ipc'
import { TOPIC } from 'neural-topics'
import { neuralTrigger } from '@main/services/neural/impl/neural-http'

const validJobId = (jobId: unknown): jobId is string =>
  typeof jobId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(jobId)

async function queryJob(topic: string, jobId: unknown): Promise<BaseResponse> {
  if (!validJobId(jobId)) return { success: false, code: 'JOB_INVALID_INPUT', msg: '任务编号无效' }
  try {
    const response = await neuralTrigger({ kind: 'query', topic, payload: { jobId } })
    return response?.success
      ? { success: true, data: response.data }
      : { success: false, code: response?.code, msg: response?.msg || '无法读取任务状态' }
  } catch (error) {
    return { success: false, msg: '连接任务服务失败', details: error instanceof Error ? error.message : String(error) }
  }
}

export const getAgentDelegationJob = (jobId: unknown): Promise<BaseResponse> =>
  queryJob(TOPIC.MOTOR_JOB_GET, jobId)

export const getAgentDelegationResult = (jobId: unknown): Promise<BaseResponse> =>
  queryJob(TOPIC.MOTOR_JOB_RESULT, jobId)

export async function cancelAgentDelegationJob(jobId: unknown): Promise<BaseResponse> {
  if (!validJobId(jobId)) return { success: false, code: 'JOB_INVALID_INPUT', msg: '任务编号无效' }
  try {
    const response = await neuralTrigger({ kind: 'command', topic: TOPIC.MOTOR_JOB_CANCEL, payload: { jobId } })
    return response?.success
      ? { success: true, data: response.data }
      : { success: false, code: response?.code, msg: response?.msg || '无法取消任务' }
  } catch (error) {
    return { success: false, msg: '连接任务服务失败', details: error instanceof Error ? error.message : String(error) }
  }
}

async function durableCommand(topic: string, payload: Record<string, unknown>): Promise<BaseResponse> {
  try {
    const response = await neuralTrigger({ kind: 'command', topic, payload })
    return response?.success
      ? { success: true, data: response.data }
      : { success: false, code: response?.code, msg: response?.msg || 'Durable Job 操作失败' }
  } catch {
    return { success: false, msg: '连接任务服务失败，请检查后端后重试' }
  }
}

export function submitDurableJob(input: { prompt: string; workspaceId: string; idempotencyKey: string }): Promise<BaseResponse> {
  if (typeof input?.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 32_000
    || typeof input.workspaceId !== 'string' || !input.workspaceId.trim()
    || !validJobId(input.idempotencyKey)) {
    return Promise.resolve({ success: false, code: 'JOB_INVALID_INPUT', msg: '请填写任务并选择授权工作区' })
  }
  return durableCommand(TOPIC.MOTOR_JOB_SUBMIT, {
    kind: 'pi-workspace-durable',
    idempotencyKey: input.idempotencyKey,
    spec: { prompt: input.prompt, workspaceId: input.workspaceId, cwd: '.' }
  })
}

export function continueDurableJob(input: { jobId: string; seq: number }): Promise<BaseResponse> {
  if (!validJobId(input?.jobId) || !Number.isSafeInteger(input.seq) || input.seq < 1) {
    return Promise.resolve({ success: false, code: 'JOB_INVALID_INPUT', msg: '任务编号或状态版本无效' })
  }
  return durableCommand(TOPIC.MOTOR_JOB_CONTINUE, { jobId: input.jobId, seq: input.seq })
}
