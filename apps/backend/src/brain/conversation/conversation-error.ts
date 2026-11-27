export const safeConversationError = (error: unknown): string => {
  const message = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : '未知错误'
  return message
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, '$1[已隐藏]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[已隐藏密钥]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|secret)\s*[:=]\s*["']?)[^\s,"'}]+/gi, '$1[已隐藏]')
    .replace(/([?&](?:key|token|api_key|access_token)=)[^&#\s]+/gi, '$1[已隐藏]')
    .trim()
    .slice(0, 1200)
}
