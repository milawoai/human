import assert from 'node:assert/strict'
import test from 'node:test'
// @ts-expect-error Node strip-types needs a .ts extension.
import { readDelegationJobIds, rememberDelegationJobId, removeDelegationJobIds } from './delegationJobs.ts'

function storageFixture() {
  const values = new Map<string, string>()
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
  }
}

test('removing task cards only forgets selected Job IDs for that conversation', () => {
  const storage = storageFixture()
  rememberDelegationJobId(storage, 'jobs', 'conversation-a', 'job-a')
  rememberDelegationJobId(storage, 'jobs', 'conversation-a', 'job-b')
  rememberDelegationJobId(storage, 'jobs', 'conversation-b', 'job-c')

  removeDelegationJobIds(storage, 'jobs', 'conversation-a', ['job-a'])

  assert.deepEqual(readDelegationJobIds(storage, 'jobs', 'conversation-a'), ['job-b'])
  assert.deepEqual(readDelegationJobIds(storage, 'jobs', 'conversation-b'), ['job-c'])
})
