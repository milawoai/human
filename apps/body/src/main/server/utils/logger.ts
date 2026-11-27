import { writeAppLog } from '@main/services/logging/daily-log'

class ApiLogger {
  log(info: {
    type: 'server' | 'request'
    method: string
    url: string
    params?: unknown
    body?: unknown
    response?: unknown
    statusCode?: number
    startTime: number
    endTime: number
    error?: unknown
  }): void {
    const route = info.url.split(/[?#]/, 1)[0]
    const error = info.error instanceof Error ? info.error.message : info.error ? String(info.error) : undefined
    writeAppLog({
      level: error ? 'warn' : 'info',
      source: `http-${info.type}`,
      message: `${info.method} ${route}`,
      details: {
        durationMs: Math.max(0, info.endTime - info.startTime),
        ...(info.statusCode ? { statusCode: info.statusCode } : {}),
        ...(error ? { error } : {}),
      },
    })
  }
}

export const apiLogger = new ApiLogger()
