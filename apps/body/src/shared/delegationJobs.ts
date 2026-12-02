export interface DelegationJobStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

type JobIdMap = Record<string, string[]>

export function readDelegationJobIds(storage: DelegationJobStorage, storageKey: string, conversationId: string): string[] {
  try {
    const saved = JSON.parse(storage.getItem(storageKey) ?? '{}') as JobIdMap
    const ids = saved?.[conversationId]
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string').slice(-20) : []
  } catch {
    return []
  }
}

export function rememberDelegationJobId(storage: DelegationJobStorage, storageKey: string,
  conversationId: string, jobId: string): void {
  const ids = readDelegationJobIds(storage, storageKey, conversationId)
  writeDelegationJobIds(storage, storageKey, conversationId, [...new Set([...ids, jobId])].slice(-20))
}

export function removeDelegationJobIds(storage: DelegationJobStorage, storageKey: string,
  conversationId: string, removedIds: string[]): void {
  const removed = new Set(removedIds)
  writeDelegationJobIds(storage, storageKey, conversationId,
    readDelegationJobIds(storage, storageKey, conversationId).filter(id => !removed.has(id)))
}

function writeDelegationJobIds(storage: DelegationJobStorage, storageKey: string,
  conversationId: string, ids: string[]): void {
  try {
    const saved = JSON.parse(storage.getItem(storageKey) ?? '{}') as JobIdMap
    const next = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}
    if (ids.length) next[conversationId] = ids
    else delete next[conversationId]
    storage.setItem(storageKey, JSON.stringify(Object.fromEntries(Object.entries(next).slice(-30))))
  } catch {
    // The active panel remains usable when browser storage is unavailable.
  }
}
