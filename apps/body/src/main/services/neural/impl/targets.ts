let neuralBaseUrl = 'http://127.0.0.1:12002/neural'
const listeners = new Set<() => void>()
export function onNeuralTargetChanged(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
export function setNeuralTarget(baseUrl: string): void {
  const parsed = new URL(baseUrl)
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || parsed.pathname !== '/neural' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw Error('Invalid local Neural target')
  }
  if (neuralBaseUrl === parsed.href) return
  neuralBaseUrl = parsed.href.replace(/\/$/, '')
  for (const listener of listeners) listener()
}
export function getNeuralTarget(): string { return neuralBaseUrl }
