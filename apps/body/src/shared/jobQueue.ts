export interface Job {
  jobId: string
  seq: number
  kind: string
  state: string
  title: string
  source?: string
  agentId?: string
  createdAt: number
  enqueuedAt: number
  finishedAt?: number
  timeoutRequestedAt?: number
  currentStepId?: string
  steps?: { stepId: string; toolName?: string; toolId?: string; state: string }[]
  waiting?: { kind: string; since: number; resourceKey?: string; aheadCount?: number; blockerSummary?: string }
  capabilities?: { canWithdraw: boolean; canCancel: boolean; canContinue: boolean }
  error?: { message: string }
  progress?: { message: string }
  reason?: string
  fence?: { fenceId: string; resourceKeys: string[]; fencedAt: number; reason: string; pid?: number; processGroupId?: number }
}
export interface Resource {
  key: string
  capacity: number
  activeCount: number
  drainingCount: number
  interactiveWaitingCount: number
  fenced: boolean
  holders: { class: string; label?: string; ownerId: string }[]
}
export interface Snapshot {
  history?: { total: number; version: string; offset: number; deletable: string[] }
  jobs: Job[]
  resources: Resource[]
  limits: { running: number; runningCount: number; managed: number; managedCount: number }
}
export const groups = ['运行与审批中', '排队等待中', '需要处理', '正在停止', '已结束']
export function group(job: Pick<Job, 'state' | 'capabilities' | 'waiting'>) {
  switch (job.state) {
    case 'accepted': return 1
    case 'running': return job.capabilities?.canWithdraw || job.waiting ? 1 : 0
    case 'awaiting_approval': return 0
    case 'timing_out': case 'cancelling': return 3
    case 'succeeded': case 'failed': case 'cancelled': return 4
    default: return 2
  }
}
const labels: Record<string,string> = {
  accepted:'排队中', running:'执行中', awaiting_approval:'待审批', interrupted:'已中断',
  unknown:'结果未知', timing_out:'超时停止中', cancelling:'取消中', succeeded:'已完成',
  cancelled:'已取消', failed:'失败', skipped:'已跳过', pending:'未开始', needs_reconciliation:'待核对'
}
export const label = (state: string) => labels[state] ?? state
export function title(job: Job) {
  switch (job.kind) {
    case 'agent-delegation': return (job.agentId || '外部助手') + ' · 工程分析'
    case 'pi-workspace': return '工作区任务'
    case 'pi-workspace-durable': return '可恢复的工作区任务'
    default: return job.title || job.kind
  }
}
export function resourceStatus(r: Resource) {
  if (r.fenced) return '上次执行尚未确认停止，资源已隔离'
  if (r.drainingCount) return '等待底层调用停止'
  if (r.interactiveWaitingCount) return '前台请求等待中'
  if (r.holders.some(h => h.class === 'interactive')) return '前台正在使用'
  return '后台正在使用'
}
export function waitReason(job: Job, resources: Resource[]) {
  const w = job.waiting
  if (job.state === 'awaiting_approval') return '请在权限确认窗口处理申请'
  if (w?.kind === 'global_capacity') return '等待空闲执行名额'
  if (w?.kind === 'resource_busy') {
    const r = resources.find(item => item.key === w.resourceKey)
    const ahead = w.aheadCount ? ' · 前方 ' + w.aheadCount + ' 项' : ''
    return (w.resourceKey || '共享资源') + ' · ' + (r ? resourceStatus(r) : '等待资源释放') + ahead
  }
  if (group(job) === 1) return '等待调度'
  if (job.state === 'unknown' && job.fence) {
    return '上次执行未确认停止，已隔离资源：' + job.fence.resourceKeys.join('、') + '。请先核实外部调用已结束。'
  }
  if (job.state === 'unknown') return '未能确认执行结果，请核对后再提交。'
  const progress = job.kind === 'agent-delegation' && job.state !== 'running' ? undefined : job.progress?.message
  return job.error?.message || job.reason || progress || label(job.state)
}

export function historyFilter(state: string, query: string, period: string, start: string, end: string, now = new Date()) {
  const filter: { state: string; query: string; from?: number; before?: number } = { state, query: query.trim() }
  if (period === 'custom') {
    if (start) filter.from = new Date(start + 'T00:00:00').getTime()
    if (end) {
      const next = new Date(end + 'T00:00:00')
      filter.before = next.setDate(next.getDate() + 1)
    }
  } else if (period !== 'all') {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate())
    filter.before = day.setDate(day.getDate() + 1)
    filter.from = day.setDate(day.getDate() - Number(period))
  }
  return filter
}

export function mergeQueuePage(previous: Snapshot | undefined, page: Snapshot) {
  const next = page.history
  if (!previous?.history || !next || previous.history.version !== next.version) return page
  const existing = previous.jobs.filter(j => group(j) === 4)
  const incoming = page.jobs.filter(j => group(j) === 4)
  const ended = next.offset ? [...existing, ...incoming] : [...incoming, ...existing.slice(incoming.length)]
  return { ...page, jobs: [...page.jobs.filter(j => group(j) !== 4), ...ended],
    history: { ...next, deletable: [...new Set([...previous.history.deletable, ...next.deletable])] } }
}
