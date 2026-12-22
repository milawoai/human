import { openCenter } from '../toolCenter'

// Legacy IPC callers share the work center's window and subscription.
export function openQueue() {
  return openCenter({ tab: 'queue' })
}
