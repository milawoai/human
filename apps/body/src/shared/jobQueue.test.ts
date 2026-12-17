import test from 'node:test'
import assert from 'node:assert/strict'
// @ts-expect-error Node strip-types needs a .ts extension.
import { historyFilter, mergeQueuePage, group, resourceStatus, waitReason, type Job, type Resource } from './jobQueue.ts'

const job: Job = {
  jobId: 'example', kind: 'execution-plan', title: '多步计划', state: 'running',
  createdAt: 1, enqueuedAt: 2, seq: 3,
  capabilities: { canWithdraw: true, canContinue: false, canCancel: false }
}
const resource: Resource = {
  key: 'engine', holders: [{ class: 'interactive', ownerId: 'private-session' }],
  capacity: 4, drainingCount: 0, activeCount: 1, interactiveWaitingCount: 0, fenced: false
}

test('between steps a running plan can be queued, approvals stay separate', () => {
  assert.equal(group(job), 1)
  assert.equal(group({ state:'running' }), 0)
  assert.equal(group({ state:'awaiting_approval', waiting:{kind:'approval', since:1} }), 0)
  for (const state of ['interrupted','unknown','future']) assert.equal(group({state}), 2)
  for (const state of ['cancelling','timing_out']) assert.equal(group({state}), 3)
  for (const state of ['succeeded','cancelled','failed']) assert.equal(group({state}), 4)
})
test('only resource queues use reported ordering, never infer from capacity', () => {
  const waiting = { kind:'resource_busy', resourceKey:'engine', since:1, aheadCount:2 }
  assert.equal(waitReason({...job, waiting}, [resource]), 'engine · 前台正在使用 · 前方 2 项')
  assert.equal(waitReason({...job, waiting:{...waiting, kind:'global_capacity'}}, [resource]), '等待空闲执行名额')
  assert.match(resourceStatus({...resource, fenced:true, drainingCount:1}), /隔离/)
  assert.match(resourceStatus({...resource, drainingCount:1}), /停止/)
  const fencedJob: Job = {
    ...job, state: 'unknown',
    fence: { fenceId: 'f1', resourceKeys: ['agent:claude', 'instance:qwen3-mlx'], fencedAt: 10, reason: 'host exited', pid: 1234 }
  }
  assert.match(waitReason(fencedJob, [resource]), /已隔离资源：agent:claude、instance:qwen3-mlx/)
  assert.match(waitReason({ ...job, state: 'unknown' }, [resource]), /未能确认执行结果/)
})

// @ts-expect-error Node strip-types needs a .ts extension.
import { getNeuralTarget, setNeuralTarget, onNeuralTargetChanged } from '../main/services/neural/impl/targets.ts'

test('notify observers once per effective port change and detach on close', () => {
  const initial = getNeuralTarget()
  const seen: string[] = []
  const stop = onNeuralTargetChanged(() => seen.push(getNeuralTarget()))
  const next = 'http://127.0.0.1:14005/neural'
  try {
    setNeuralTarget(initial)
    setNeuralTarget(next)
    setNeuralTarget(next)
    assert.throws(() => setNeuralTarget('http://example.com/neural'))
  } finally {
    stop()
    setNeuralTarget(initial)
  }
  assert.deepEqual(seen, [next])
})

test('agent activity reminders only describe running jobs', () => {
  const agent = { ...job, kind: 'agent-delegation', capabilities: undefined, progress: { message: '仍在等待' } }
  assert.equal(waitReason(agent, []), '仍在等待')
  assert.equal(waitReason({ ...agent, state: 'cancelled' }, []), '已取消')
  assert.equal(waitReason({ ...agent, state: 'succeeded' }, []), '已完成')
  assert.equal(waitReason({ ...agent, state: 'failed', error: { message: '进程退出' } }, []), '进程退出')
})

test('history date windows include the entire local end date', () => {
  const now = new Date(2026,11,17,16)
  for (const days of [1,7,30]) {
    assert.deepEqual(historyFilter('failed',' x ',String(days),'','',now), {
      state:'failed',query:'x',from:new Date(2026,11,18-days).getTime(),before:new Date(2026,11,18).getTime()
    })
  }
  assert.deepEqual(historyFilter('all','','custom','2026-12-01','2026-12-17'), {
    state:'all',query:'',from:new Date(2026,11,1).getTime(),before:new Date(2026,11,18).getTime()
  })
})
test('retain loaded history on live refresh, replace on revision change', () => {
  const page = (offset:number, version:string) => ({
    history:{offset,version,total:2,deletable:[String(offset)]},
    jobs:[job,{...job,state:'succeeded',jobId:String(offset)}],resources:[],
    limits:{managed:50,managedCount:1,running:4,runningCount:1}
  })
  const loaded = mergeQueuePage(page(0,'a'),page(1,'a'))
  assert.deepEqual(loaded.history?.deletable,['0','1'])
  assert.equal(mergeQueuePage(loaded,page(0,'a')).jobs.length,3)
  assert.equal(mergeQueuePage(loaded,page(0,'b')).jobs.length,2)
})
