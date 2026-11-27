import { writeAppLog } from '@main/services/logging/daily-log'

class ApiLogger {
  log(info: {
    type: 'server' | 'request'
    method: string
    url: string
    startTime: number
    endTime: number
    statusCode?: number
    error?: { message?: string; status?: number; statusText?: string } | string
  }): void {
    const route = info.url.split(/[?#]/, 1)[0]
    const error = typeof info.error === 'string'
      ? info.error
      : info.error?.message
    const errorStatus = typeof info.error === 'object' ? info.error?.status : undefined
    writeAppLog({
      level: error ? 'warn' : 'info',
      source: `http-${info.type}`,
      message: `${info.method} ${route}`,
      details: {
        durationMs: Math.max(0, info.endTime - info.startTime),
        ...(info.statusCode ?? errorStatus ? { statusCode: info.statusCode ?? errorStatus } : {}),
        ...(typeof info.error === 'object' && info.error?.statusText ? { statusText: info.error.statusText } : {}),
        ...(error ? { error } : {}),
      },
    })
  }
}

const logger = new ApiLogger()
export const getApiLogger = (): ApiLogger => logger
