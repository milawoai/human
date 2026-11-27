import { appendFileSync, chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { format } from 'node:util'
import { app } from 'electron'

export type AppLogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface AppLogEntry {
  level: AppLogLevel
  source: string
  message: string
  details?: Record<string, unknown>
}

let logDirectory: string | undefined
let pendingEntries: AppLogEntry[] = []

const localDate = (date: Date): string => {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function sanitizeText(value: unknown): string {
  const text = typeof value === 'string' ? value : value == null ? '' : format(value)
  const redacted = text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_KEY]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|password|secret)\s*["']?\s*[:=]\s*["']?)[^\s,"'}]+/gi, '$1[REDACTED]')
    .replace(/([?&](?:key|token|api_key|access_token)=)[^&#\s]+/gi, '$1[REDACTED]')
  const includeContent = process.env.HUMAN_LOG_INCLUDE_CONVERSATION_CONTENT === '1'
  return (includeContent ? redacted : redacted
    .replace(/\b(prompt|question|confirmedQuestion|normalizedQuestion|answer|text|transcript|transcription|response|body)\s*[=:]\s*[^\r\n]*/gi, '$1=[OMITTED]')
    .replace(/(["']?(?:prompt|question|confirmedQuestion|normalizedQuestion|answer|text|content|transcript|transcription|requestBody|responseBody)["']?\s*:\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,}\]\s]+)/gi, '$1[OMITTED]'))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 16_000)
}

function safeEntry(entry: AppLogEntry, timestamp = new Date()): string {
  const details = entry.details
    ? Object.fromEntries(Object.entries(entry.details).map(([key, value]) => [key, typeof value === 'string' ? sanitizeText(value) : value]))
    : undefined
  return JSON.stringify({
    timestamp: timestamp.toISOString(),
    level: entry.level,
    source: sanitizeText(entry.source),
    message: sanitizeText(entry.message),
    ...(details ? { details } : {}),
    pid: process.pid,
  })
}

function append(entry: AppLogEntry): void {
  if (!logDirectory) {
    pendingEntries.push(entry)
    if (pendingEntries.length > 500) pendingEntries = pendingEntries.slice(-500)
    return
  }
  try {
    mkdirSync(logDirectory, { recursive: true, mode: 0o700 })
    try { chmodSync(logDirectory, 0o700) } catch { /* Platform ACLs may not map POSIX modes. */ }
    const file = join(logDirectory, `${localDate(new Date())}.log`)
    appendFileSync(file, `${safeEntry(entry)}\n`, { encoding: 'utf8', mode: 0o600 })
    try { chmodSync(file, 0o600) } catch { /* Platform ACLs may not map POSIX modes. */ }
  } catch {
    // Logging must never interrupt app startup, IPC, or shutdown.
  }
}

export function initializeDailyLogDirectory(directory: string): void {
  logDirectory = directory
  const queued = pendingEntries
  pendingEntries = []
  for (const entry of queued) append(entry)
}

export function writeAppLog(entry: AppLogEntry): void {
  append(entry)
}

export function installAppLogging(): void {
  const methods: Array<[keyof Console, AppLogLevel]> = [
    ['debug', 'debug'], ['log', 'info'], ['info', 'info'], ['warn', 'warn'], ['error', 'error'],
  ]
  for (const [method, level] of methods) {
    const original = console[method] as (...args: unknown[]) => void
    console[method] = ((...args: unknown[]) => {
      try { original.apply(console, args) } catch { /* Console output is best effort. */ }
      append({ level, source: 'electron-main', message: format(...args) })
    }) as never
  }

  process.on('uncaughtExceptionMonitor', (error, origin) => {
    append({ level: 'error', source: 'electron-main', message: `${origin}: ${error.stack || error.message}` })
  })
  process.on('unhandledRejection', (reason) => {
    append({ level: 'error', source: 'electron-main', message: `Unhandled rejection: ${format(reason)}` })
  })

  app.on('web-contents-created', (_event, contents) => {
    contents.on('console-message', (_consoleEvent, details) => {
      writeRendererConsole(details.level, details.sourceUrl, details.lineNumber, details.message)
    })
    contents.on('render-process-gone', (_goneEvent, details) => {
      append({
        level: 'error',
        source: 'electron-renderer',
        message: 'Renderer process exited unexpectedly',
        details: { reason: details.reason, exitCode: details.exitCode },
      })
    })
  })
}

export function writeRendererConsole(level: number, source: unknown, lineNumber: number, message: unknown): void {
  writeAppLog({
    level: level >= 3 ? 'error' : level === 2 ? 'warn' : level === 1 ? 'info' : 'debug',
    source: 'electron-renderer',
    message: sanitizeText(message),
    details: { source: sanitizeText(source), lineNumber },
  })
}
