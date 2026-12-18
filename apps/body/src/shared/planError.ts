import messages from '../../../../packages/contracts/plan-errors.json' with { type: 'json' }

export function planError(code?: string | null): string {
  if (!code || !/^[A-Z0-9_]{1,64}$/.test(code)) return '任务请求失败，请检查托管后端。'
  const message = Object.hasOwn(messages, code) ? messages[code as keyof typeof messages] : messages.EXECUTION_ERROR
  return code + ' · ' + message
}
