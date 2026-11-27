import { dirname } from 'node:path'
import { initializeDailyLogDirectory, writeAppLog, type AppLogLevel } from '../logging/daily-log'

/** Keep the lifecycle callback API while storing entries in the unified daily file. */
export function createLifecycleLog(file: string): (message: string) => void {
  const directory = dirname(file)
  initializeDailyLogDirectory(directory)
  return message => {
    const level: AppLogLevel = /\b(error|exception|failed|failure)\b/i.test(message)
      ? 'error'
      : /\b(warn|warning|degraded)\b/i.test(message) ? 'warn' : 'info'
    writeAppLog({ level, source: 'backend-lifecycle', message })
  }
}
