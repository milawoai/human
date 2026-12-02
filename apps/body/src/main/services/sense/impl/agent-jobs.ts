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
