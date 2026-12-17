<script setup lang="ts">
import { Chat as TChat } from '@tdesign-vue-next/chat'
import type { ChatReasoning } from '@tdesign-vue-next/chat'
import type { IpcProxy } from '@renderer/plugin/ipc'
import Button from 'primevue/button'
import { computed, inject, onMounted, onUnmounted, ref, nextTick } from 'vue'
import { readSpeechPreference, saveSpeechPreference, playSessionSpeech } from '@shared/session-speech'
import { readDelegationJobIds, rememberDelegationJobId, removeDelegationJobIds } from '@shared/delegationJobs'
import {
  createFreshCompanionConversation,
  getConfirmedQuestionAction,
  loadCompanionConversation,
  type CompanionTranscriptMessage
} from '@shared/companion-conversation'

const ipc = inject<IpcProxy>('ipc')!

// ──────────────────────────────────────────────
// 类型定义
// ──────────────────────────────────────────────

interface ChatMessage {
  id: string
  role: 'user' | 'assistant' | 'error'
  content: string
  datetime?: string
  status?: 'pending' | 'success' | 'error'
  reasoning?: boolean | ChatReasoning
  reasoningContent?: string
}

interface DelegationJobCard {
  jobId: string
  state: string
  agentId: string
  progress?: string
  report?: string
  evidence?: Array<{ path: string; startLine?: number; endLine?: number; contentHash?: string }>
  error?: string
  canceling?: boolean
}

// ──────────────────────────────────────────────
// 状态
// ──────────────────────────────────────────────

const messageList = ref<ChatMessage[]>([])
const delegationJobs = ref<DelegationJobCard[]>([])
const delegationJobsHidden = ref(false)
const delegationJobsViewport = ref<HTMLElement | null>(null)
const statusLabel = ref('等待提问')
const chatInput = ref('')
const errorMessage = ref('')
const errorDetails = ref('')
const isAILoading = ref(false)
const isConversationLoading = ref(true)
const voiceState = ref<'idle' | 'recording' | 'rewriting' | 'error'>('idle')
const voiceDraft = ref('')
const voiceError = ref('')
const voicePanelOpen = ref(false)
const chatInputElement = ref<HTMLTextAreaElement | null>(null)
const currentVoiceSessionId = ref('')
const currentRewriteRequestId = ref('')
const chatSessionId = ref('')
const speechEnabled = ref(false)
const speechNotice = ref('')
let speechEpoch = 0
let latestRequestId = ''
let disposed = false
const delegationPollTimers = new Map<string, ReturnType<typeof setTimeout>>()
const delegationPollsInFlight = new Set<string>()
const DELEGATION_JOB_STORAGE_KEY = 'human.chatPanel.delegationJobs.v1'
const completedDelegationJobCount = computed(() => delegationJobs.value.filter(job => isTerminalJobState(job.state)).length)
const queuedConfirmedPayloads: any[] = []
const updatePlayback = (token = '') => { void ipc.live2d.setSpeechPlaybackState({ scope: 'chat-panel', token }).catch(() => {}) }
const beforeUnloadSpeech = () => { ++speechEpoch; updatePlayback() }
const changeSpeech = () => {
  ++speechEpoch
  updatePlayback()
  speechNotice.value = ''
  try {
    if (!chatSessionId.value) throw new Error('会话尚未就绪')
    saveSpeechPreference(localStorage, chatSessionId.value, speechEnabled.value)
  }
  catch { speechEnabled.value = false; speechNotice.value = '无法保存播报设置，已保持关闭' }
}

const scrollToLatest = async () => {
  await nextTick()
  const list = document.querySelector<HTMLElement>('.custom-chat .t-chat__list')
  if (list) list.scrollTop = list.scrollHeight
}

const scrollDelegationJobsToBottom = async () => {
  await nextTick()
  const viewport = delegationJobsViewport.value
  if (viewport) viewport.scrollTop = viewport.scrollHeight
}

const transcriptMessage = (message: CompanionTranscriptMessage): ChatMessage => ({
  id: message.id,
  role: message.role,
  content: message.content,
  datetime: message.timestamp ? new Date(message.timestamp).toLocaleTimeString() : undefined,
  status: 'success'
})

const savedDelegationJobIds = (conversationId: string): string[] => {
  return readDelegationJobIds(localStorage, DELEGATION_JOB_STORAGE_KEY, conversationId)
}

const rememberDelegationJob = (conversationId: string, jobId: string) => {
  rememberDelegationJobId(localStorage, DELEGATION_JOB_STORAGE_KEY, conversationId, jobId)
}

const jobStateLabel = (state: string) => ({
  accepted: '排队中', running: '分析中', awaiting_approval: '等待文件访问确认', cancelling: '正在取消',
  deleted: '任务记录已删除', succeeded: '分析完成', failed: '分析失败', cancelled: '已取消', unknown: '状态待确认'
}[state] || state)

const isTerminalJobState = (state: string) => ['succeeded', 'failed', 'cancelled', 'unknown', 'deleted'].includes(state)

const scheduleDelegationRefresh = (jobId: string, delayMs: number) => {
  if (!delegationJobs.value.some(job => job.jobId === jobId)) return
  const timer = delegationPollTimers.get(jobId)
  if (timer) clearTimeout(timer)
  delegationPollTimers.set(jobId, setTimeout(() => void refreshDelegationJob(jobId), delayMs))
}

const clearDelegationPolling = () => {
  for (const timer of delegationPollTimers.values()) clearTimeout(timer)
  delegationPollTimers.clear()
  delegationPollsInFlight.clear()
}

function markDeleted(card: DelegationJobCard) {
  clearTimeout(delegationPollTimers.get(card.jobId))
  delegationPollTimers.delete(card.jobId)
  Object.assign(card, { state: 'deleted', report: undefined, evidence: undefined, progress: undefined, error: undefined })
}
function handleDeleted(_: unknown, ids: string[]) {
  const removed = new Set(ids)
  for (const card of delegationJobs.value) if (removed.has(card.jobId)) markDeleted(card)
}

const refreshDelegationJob = async (jobId: string) => {
  if (disposed || delegationPollsInFlight.has(jobId)) return
  delegationPollsInFlight.add(jobId)
  const card = delegationJobs.value.find(job => job.jobId === jobId)
  if (!card) {
    delegationPollsInFlight.delete(jobId)
    return
  }
  try {
    const response = await ipc.sense.getAgentDelegationJob(jobId)
    if (!delegationJobs.value.includes(card) || card.state === 'deleted') return
    if (response?.code === 'JOB_DELETED') return markDeleted(card)
    if (!response?.success || !response.data) {
      card.error = response?.msg || '读取任务状态失败，将继续检查'
      scheduleDelegationRefresh(jobId, 4000)
      return
    }
    const snapshot = response.data
    card.state = String(snapshot.state || card.state)
    card.progress = card.state === 'running' && typeof snapshot.progress?.message === 'string' ? snapshot.progress.message : undefined
    card.agentId = String(snapshot.agentId || card.agentId || 'claude-code')
    card.error = typeof snapshot.error?.message === 'string' ? snapshot.error.message : undefined
    if (card.state === 'succeeded' && !card.report) {
      const result = await ipc.sense.getAgentDelegationResult(jobId)
      if (String(card.state) === 'deleted' || result?.code === 'JOB_DELETED') return markDeleted(card)
      if (result?.success && result.data) {
        card.report = typeof result.data.report === 'string' ? result.data.report : ''
        card.evidence = Array.isArray(result.data.evidence) ? result.data.evidence : []
        void scrollDelegationJobsToBottom()
      } else {
        card.error = result?.msg || '任务已完成，但读取分析报告失败'
      }
    }
    if (!isTerminalJobState(card.state)) {
      scheduleDelegationRefresh(jobId, 1500)
    }
  } catch (error) {
    if (card.state === 'deleted') return
    card.error = error instanceof Error ? error.message : '读取任务状态失败，将继续检查'
    scheduleDelegationRefresh(jobId, 4000)
  } finally {
    delegationPollsInFlight.delete(jobId)
  }
}

const trackDelegationJob = (job: any, conversationId = chatSessionId.value) => {
  const jobId = typeof job?.jobId === 'string' ? job.jobId : ''
  if (!jobId || !conversationId || chatSessionId.value !== conversationId) return
  let card = delegationJobs.value.find(item => item.jobId === jobId)
  if (!card) {
    card = { jobId, state: String(job.state || 'accepted'), agentId: String(job.agentId || 'claude-code') }
    delegationJobs.value.push(card)
    delegationJobsHidden.value = false
    void scrollDelegationJobsToBottom()
  }
  rememberDelegationJob(conversationId, jobId)
  void refreshDelegationJob(jobId)
}

const removeDelegationJobCards = (jobIds: string[]) => {
  if (!jobIds.length) return
  for (const jobId of jobIds) {
    const timer = delegationPollTimers.get(jobId)
    if (timer) clearTimeout(timer)
    delegationPollTimers.delete(jobId)
  }
  delegationJobs.value = delegationJobs.value.filter(job => !jobIds.includes(job.jobId))
  if (chatSessionId.value) {
    removeDelegationJobIds(localStorage, DELEGATION_JOB_STORAGE_KEY, chatSessionId.value, jobIds)
  }
}

const clearCompletedDelegationJobs = () => {
  removeDelegationJobCards(delegationJobs.value.filter(job => isTerminalJobState(job.state)).map(job => job.jobId))
}

const openDelegationJobs = () => {
  delegationJobsHidden.value = false
  void scrollDelegationJobsToBottom()
}

const restoreDelegationJobs = (conversationId: string) => {
  delegationJobs.value = []
  delegationJobsHidden.value = false
  for (const jobId of savedDelegationJobIds(conversationId)) {
    trackDelegationJob({ jobId, state: 'accepted', agentId: 'claude-code' }, conversationId)
  }
}

const cancelDelegationJob = async (card: DelegationJobCard) => {
  card.canceling = true
  card.error = undefined
  try {
    const response = await ipc.sense.cancelAgentDelegationJob(card.jobId)
    if (!response?.success) card.error = response?.msg || '取消任务失败'
    else if (response.data?.requested === false) card.progress = '任务已进入终态，无需取消'
    await refreshDelegationJob(card.jobId)
  } catch (error) {
    card.error = error instanceof Error ? error.message : '取消任务失败'
  } finally {
    card.canceling = false
  }
}

const copyDelegationReport = async (report: string) => {
  try { await navigator.clipboard.writeText(report) } catch { /* Report remains selectable in the task card. */ }
}

const initializeConversation = async () => {
  isConversationLoading.value = true
  statusLabel.value = '恢复会话中'
  errorMessage.value = ''
  errorDetails.value = ''
  try {
    const restored = await loadCompanionConversation({
      current: () => ipc.sense.getCurrentCompanionConversation(),
      create: () => ipc.sense.createCompanionConversation(),
      transcript: conversationId => ipc.sense.getCompanionTranscript(conversationId)
    })
    chatSessionId.value = restored.conversation.conversationId
    messageList.value = restored.messages.map(transcriptMessage)
    speechEnabled.value = readSpeechPreference(localStorage, chatSessionId.value)
    restoreDelegationJobs(chatSessionId.value)
    statusLabel.value = messageList.value.length ? '会话已恢复' : '等待提问'
    await scrollToLatest()
    for (const payload of queuedConfirmedPayloads.splice(0)) handleConfirmed(null, payload)
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '恢复会话失败'
    statusLabel.value = '会话恢复失败'
  } finally {
    isConversationLoading.value = false
  }
}

const newChatSession = async () => {
  if (isAILoading.value || isConversationLoading.value) return
  isConversationLoading.value = true
  errorMessage.value = ''
  errorDetails.value = ''
  statusLabel.value = '创建会话中'
  try {
    const conversation = await createFreshCompanionConversation(
      () => ipc.sense.createCompanionConversation()
    )
    ++speechEpoch
    latestRequestId = ''
    updatePlayback()
    chatSessionId.value = conversation.conversationId
    speechEnabled.value = readSpeechPreference(localStorage, chatSessionId.value)
    speechNotice.value = ''
    messageList.value = []
    clearDelegationPolling()
    delegationJobs.value = []
    statusLabel.value = '等待提问'
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '创建新会话失败'
    statusLabel.value = '新会话失败'
  } finally {
    isConversationLoading.value = false
  }
}

// ──────────────────────────────────────────────
// 计算属性
// ──────────────────────────────────────────────

const activeAssistantMessage = computed(() => {
  for (let i = messageList.value.length - 1; i >= 0; i--) {
    if (messageList.value[i].role === 'assistant') {
      return messageList.value[i]
    }
  }
  return null
})

const canSendVoiceDraft = computed(() => voiceDraft.value.trim().length > 0)
const INPUT_HISTORY_KEY = 'human.chatPanel.inputHistory'
const inputHistory = ref<string[]>((() => {
  try {
    const stored = JSON.parse(localStorage.getItem(INPUT_HISTORY_KEY) ?? '[]')
    return Array.isArray(stored) ? stored.filter((item): item is string => typeof item === 'string').slice(-50) : []
  } catch {
    return []
  }
})())
let inputHistoryIndex = -1
let inputHistoryDraft = ''
const voiceStatusLabel = computed(() => {
  switch (voiceState.value) {
    case 'recording':
      return '录音中'
    case 'rewriting':
      return '书面化中'
    case 'error':
      return '语音输入错误'
    default:
      return '语音输入'
  }
})

// ──────────────────────────────────────────────
// 方法
// ──────────────────────────────────────────────

const findMessageById = (id: string) => {
  return messageList.value.find((m) => m.id === id)
}

const resetInputHistoryNavigation = () => {
  inputHistoryIndex = -1
  inputHistoryDraft = ''
}

const rememberInput = (text: string) => {
  const value = text.trim()
  if (!value) return
  if (inputHistory.value[inputHistory.value.length - 1] !== value) inputHistory.value.push(value)
  inputHistory.value = inputHistory.value.slice(-50)
  try {
    localStorage.setItem(INPUT_HISTORY_KEY, JSON.stringify(inputHistory.value))
  } catch {
    // Chat input still works when browser storage is unavailable.
  }
  resetInputHistoryNavigation()
}

const handleChatInputKeydown = (event: KeyboardEvent) => {
  if (voiceState.value === 'recording' || voiceState.value === 'rewriting' || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
  const input = chatInputElement.value
  if (!input || inputHistory.value.length === 0) return

  if (event.key === 'ArrowUp') {
    if (inputHistoryIndex < 0) {
      if (chatInput.value && input.selectionStart !== 0) return
      inputHistoryDraft = chatInput.value
      inputHistoryIndex = inputHistory.value.length
    }
    if (inputHistoryIndex === 0) return
    event.preventDefault()
    inputHistoryIndex -= 1
    chatInput.value = inputHistory.value[inputHistoryIndex]
  } else {
    if (inputHistoryIndex < 0) return
    event.preventDefault()
    inputHistoryIndex += 1
    if (inputHistoryIndex >= inputHistory.value.length) {
      inputHistoryIndex = -1
      chatInput.value = inputHistoryDraft
      inputHistoryDraft = ''
    } else {
      chatInput.value = inputHistory.value[inputHistoryIndex]
    }
  }
  void nextTick(() => {
    input.focus()
    const end = input.value.length
    input.setSelectionRange(end, end)
  })
}

const handlePromptDrop = (event: DragEvent) => {
  const files = Array.from(event.dataTransfer?.files ?? [])
  if (!files.length) return
  event.preventDefault()

  const paths = [...new Set(files.map(file => {
    try {
      return window.api.getPathForFile(file)
    } catch {
      return ''
    }
  }).filter(Boolean))]
  if (!paths.length) return

  const input = chatInputElement.value
  const value = chatInput.value
  const start = input?.selectionStart ?? value.length
  const end = input?.selectionEnd ?? value.length
  const before = value.slice(0, start)
  const after = value.slice(end)
  const insertion = paths.join('\n')
  const prefix = before && !/\s$/.test(before) ? '\n' : ''
  const suffix = after && !/^\s/.test(after) ? '\n' : ''
  chatInput.value = `${before}${prefix}${insertion}${suffix}${after}`
  resetInputHistoryNavigation()
  void nextTick(() => {
    const target = chatInputElement.value
    if (!target) return
    target.focus()
    const caret = before.length + prefix.length + insertion.length
    target.setSelectionRange(caret, caret)
  })
}

const handoffVoiceInput = (text: string) => {
  if (text.trim()) chatInput.value = text.trim()
  voicePanelOpen.value = false
  voiceState.value = 'idle'
  voiceDraft.value = ''
  voiceError.value = ''
  currentVoiceSessionId.value = ''
  resetInputHistoryNavigation()
  void nextTick(() => chatInputElement.value?.focus())
}

const appendVoiceDraft = (text: string) => {
  const segment = text.trim()
  if (!segment) return
  voiceDraft.value = voiceDraft.value ? `${voiceDraft.value} ${segment}` : segment
}

const buildReasoning = (content: string, status: 'thinking' | 'success'): ChatReasoning => ({
  expandIconPlacement: 'right',
  collapsed: false,
  collapsePanelProps: {
    header: status === 'thinking' ? '思考中' : '思考过程',
    content
  }
})

const sendQuestion = async (text?: string) => {
  const question = text || chatInput.value.trim()
  if (!question || !chatSessionId.value || isConversationLoading.value) return
  if (!text) rememberInput(question)

  const requestId = crypto.randomUUID()
  latestRequestId = requestId
  const sessionId = chatSessionId.value
  const narrate = speechEnabled.value
  const epoch = ++speechEpoch
  const speechPlayback = { scope: 'chat-panel', token: crypto.randomUUID() }
  updatePlayback(narrate ? speechPlayback.token : '')
  const currentSpeech = () => !disposed && latestRequestId === requestId && chatSessionId.value === sessionId && speechEpoch === epoch && speechEnabled.value && narrate
  speechNotice.value = ''
  statusLabel.value = '回答中'
  errorMessage.value = ''
  errorDetails.value = ''
  isAILoading.value = true

  // 添加用户消息
  messageList.value.push({
    id: `u-${requestId}`,
    role: 'user',
    content: question,
    datetime: new Date().toLocaleTimeString(),
    status: 'success'
  })

  // 添加 AI 占位消息
  const assistantMsg: ChatMessage = {
    id: requestId,
    role: 'assistant',
    content: '',
    datetime: new Date().toLocaleTimeString(),
    status: 'pending',
    reasoning: false,
    reasoningContent: ''
  }
  messageList.value.push(assistantMsg)

  chatInput.value = ''
  
  await scrollToLatest()

  const result = await ipc.sense.submitCompanionQuestion({
    question,
    requestId,
    conversationId: sessionId,
    speechSummaryEnabled: narrate
  })
  if (disposed || latestRequestId !== requestId) return

  if (!result?.success) {
    errorMessage.value = result?.msg || '提问失败'
    errorDetails.value = [result?.code ? `错误代码：${result.code}` : '', result?.details || '']
      .filter(Boolean)
      .join('\n')
    statusLabel.value = '错误'
    assistantMsg.role = 'error'
    assistantMsg.status = 'error'
    assistantMsg.content = errorMessage.value
    isAILoading.value = false
    return
  }

  const syncThink = String(result?.data?.data?.think || '').trim()
  const syncAnswer = String(result?.data?.data?.answer || '').trim()
  const delegatedJobs = result?.data?.data?.delegatedJobs
  if (Array.isArray(delegatedJobs)) delegatedJobs.forEach(job => trackDelegationJob(job, sessionId))
  
  if (syncThink) {
    assistantMsg.reasoningContent = syncThink
    assistantMsg.reasoning = buildReasoning(syncThink, 'success')
  }
  if (syncAnswer) {
    assistantMsg.content = syncAnswer
    assistantMsg.status = 'success'
    statusLabel.value = '回答完成'
    isAILoading.value = false
  }
  if (currentSpeech()) {
    const speech = result?.data?.data?.speech
    const message = speech ? await playSessionSpeech(speech, currentSpeech, payload => ipc.live2d.perform({ ...payload, speechPlayback })) : '本轮未生成有效的播报摘要，已保留文字回复'
    if (currentSpeech()) speechNotice.value = message
  }
}

const handleHearingEvent = (_event: any, data: any) => {
  const topic = data?.topic || ''
  const payload = data?.payload || {}
  const requestId = String(payload?.requestId || '')

  if (topic.includes('caption_stream') && payload?.type === 'segment_ready') {
    if (voiceState.value === 'recording') {
      appendVoiceDraft(String(payload?.text || ''))
    }
    return
  }

  if (topic.includes('caption_stream') && payload?.type === 'started') {
    currentVoiceSessionId.value = String(payload?.session_id || '')
    voiceState.value = 'recording'
    return
  }

  if (topic === 'brain.cortex.rewrite.completed') {
    if (requestId && requestId !== currentRewriteRequestId.value) return

    const normalizedQuestion = String(payload?.normalizedQuestion || '').trim()
    if (normalizedQuestion) {
      handoffVoiceInput(normalizedQuestion)
      statusLabel.value = '等待发送'
      voiceError.value = ''
    }
    return
  }

  const targetMsg = requestId ? findMessageById(requestId) : activeAssistantMessage.value
  if (!targetMsg) return
  if (topic.startsWith('brain.cortex.answer.') && requestId !== latestRequestId) return

  if (topic === 'brain.cortex.answer.stream.chunk' && payload?.delegatedJob) {
    trackDelegationJob(payload.delegatedJob, chatSessionId.value)
  }

  if (topic === 'brain.cortex.answer.stream.think') {
    const content = String(payload?.content || '')
    if (!content) return
    const currentReasoning = targetMsg.reasoningContent || ''
    targetMsg.reasoningContent = `${currentReasoning}${content}`
    targetMsg.reasoning = buildReasoning(targetMsg.reasoningContent, 'thinking')
    statusLabel.value = '回答中'
    isAILoading.value = true
    return
  }

  if (topic === 'brain.cortex.answer.stream.chunk') {
    const content = String(payload?.content || '')
    if (!content) return
    targetMsg.content = `${targetMsg.content}${content}`
    
    // 如果有正在进行的思考，标记为完成
    if (targetMsg.reasoningContent) {
      targetMsg.reasoning = buildReasoning(targetMsg.reasoningContent, 'success')
    }
    
    statusLabel.value = '回答中'
    isAILoading.value = true
    return
  }

  if (topic === 'brain.cortex.answer.completed') {
    const answer = String(payload?.answer || '').trim()
    if (answer) targetMsg.content = answer
    targetMsg.status = 'success'
    if (targetMsg.reasoningContent) {
      targetMsg.reasoning = buildReasoning(targetMsg.reasoningContent, 'success')
    }
    statusLabel.value = '回答完成'
    isAILoading.value = false
    return
  }

  if (topic === 'brain.cortex.answer.failed') {
    const err = String(payload?.error || '回答失败')
    errorDetails.value = [payload?.code ? `错误代码：${payload.code}` : '', payload?.details || '']
      .filter(Boolean)
      .join('\n')
    targetMsg.role = 'error'
    targetMsg.status = 'error'
    targetMsg.content = err
    errorMessage.value = err
    statusLabel.value = '错误'
    isAILoading.value = false
  }
}

const handleConfirmed = (_event: any, payload: any) => {
  const question = String(payload?.confirmedQuestion || '').trim()
  const requestId = String(payload?.requestId || '').trim() || crypto.randomUUID()
  
  if (!question) return
  if (findMessageById(requestId)) return
  const action = getConfirmedQuestionAction({
    hasConversation: Boolean(chatSessionId.value),
    restoring: isConversationLoading.value,
    busy: isAILoading.value
  })
  if (action === 'queue') {
    queuedConfirmedPayloads.push(payload)
    return
  }
  if (action === 'draft') {
    chatInput.value = question
    voiceDraft.value = question
    voiceState.value = 'idle'
    voiceError.value = '当前回答进行中，语音内容已放入输入框'
    return
  }

  void sendQuestion(question)
}

const startVoiceInput = async () => {
  voicePanelOpen.value = true
  voiceError.value = ''
  voiceDraft.value = ''
  currentVoiceSessionId.value = ''
  currentRewriteRequestId.value = ''

  const result = await ipc.sense.startHearing()
  if (!result?.success) {
    voiceState.value = 'error'
    voiceError.value = result?.msg || '启动录音失败'
    return
  }

  voiceState.value = 'recording'
}

const stopVoiceInput = async () => {
  if (voiceState.value !== 'recording') {
    handoffVoiceInput(voiceDraft.value)
    return
  }

  const result = await ipc.sense.stopHearing()
  if (!result?.success) {
    voiceState.value = 'error'
    voiceError.value = result?.msg || '停止录音失败'
    return
  }

  handoffVoiceInput(voiceDraft.value)
}

const closeVoiceInput = async () => {
  if (voiceState.value === 'rewriting') {
    voicePanelOpen.value = false
    return
  }
  if (voiceState.value === 'recording') {
    const result = await ipc.sense.stopHearing()
    if (!result?.success) {
      voiceState.value = 'error'
      voiceError.value = result?.msg || result?.data?.msg || '停止录音失败'
      return
    }
  }
  handoffVoiceInput(voiceDraft.value)
}

const stopAndRewriteVoice = async () => {
  const text = voiceDraft.value.trim()
  if (!text) return

  const stopResult = await ipc.sense.stopHearing()
  if (!stopResult?.success) {
    voiceState.value = 'error'
    voiceError.value = stopResult?.msg || stopResult?.data?.msg || '停止录音失败'
    return
  }
  const requestId = crypto.randomUUID()
  currentRewriteRequestId.value = requestId
  voiceState.value = 'rewriting'
  voiceError.value = ''

  const result = await ipc.sense.submitHearingQuestion({
    text,
    requestId,
    sessionId: currentVoiceSessionId.value || undefined
  })

  if (!result?.success) {
    handoffVoiceInput(text)
    errorMessage.value = '语音书面化失败，原始转写已保留在输入框'
    errorDetails.value = [result?.code ? `错误代码：${result.code}` : '', result?.details || result?.msg || '书面化服务未返回详细原因']
      .filter(Boolean)
      .join('\n')
    return
  }

  const normalizedQuestion = String(result?.data?.data?.normalizedQuestion || '').trim()
  if (voiceState.value === 'rewriting') {
    handoffVoiceInput(normalizedQuestion || text)
    if (!normalizedQuestion) errorMessage.value = '书面化未返回文本，原始转写已保留在输入框'
  }
}

const closePanel = async () => {
  ++speechEpoch
  updatePlayback()
  await ipc.sense.closeChatPanel()
}

// ──────────────────────────────────────────────
// 模型快切器（human-48b）
// ──────────────────────────────────────────────

interface ModelProfile {
  name: string
  model?: string
  models?: string[]
  defaultModel?: string
  baseUrl?: string
}
const RECENT_MODELS_KEY = 'human.recentModels'
const modelMenuOpen = ref(false)
const defaultProfile = ref('')
const modelProfiles = ref<ModelProfile[]>([])
const recentModels = ref<string[]>(JSON.parse(localStorage.getItem(RECENT_MODELS_KEY) ?? '[]'))
const modelToast = ref('')
let modelToastTimer: ReturnType<typeof setTimeout> | undefined

const currentModelLabel = computed(() => {
  const p = modelProfiles.value.find((x) => x.name === defaultProfile.value)
  return p?.model || defaultProfile.value || '未配置'
})

const showModelToast = (msg: string) => {
  modelToast.value = msg
  if (modelToastTimer) clearTimeout(modelToastTimer)
  modelToastTimer = setTimeout(() => (modelToast.value = ''), 3000)
}

const loadModels = async () => {
  try {
    const result = await ipc.modelConfig.list()
    const data = result?.data ?? {}
    modelProfiles.value = Array.isArray(data.profiles) ? data.profiles : []
    defaultProfile.value = typeof data.defaultProfile === 'string' ? data.defaultProfile : ''
  } catch {
    /* 快切器失败静默：不干扰聊天主功能 */
  }
}

const toggleModelMenu = () => {
  modelMenuOpen.value = !modelMenuOpen.value
  if (modelMenuOpen.value) void loadModels()
}

const rememberRecent = (label: string) => {
  const next = [label, ...recentModels.value.filter((m) => m !== label)].slice(0, 3)
  recentModels.value = next
  localStorage.setItem(RECENT_MODELS_KEY, JSON.stringify(next))
}

const doSwitchModel = async (profile: string, model: string) => {
  try {
    const result = await ipc.modelConfig.switchModel({ profile, model })
    if (result?.success) {
      defaultProfile.value = profile
      rememberRecent(`${profile}::${model}`)
      modelMenuOpen.value = false
      showModelToast(`已切换到 ${model}，下轮对话生效`)
    } else {
      showModelToast(result?.msg || '切换失败')
    }
  } catch (error) {
    showModelToast(`切换失败: ${(error as Error).message}`)
  }
}

function recheckHistory() {
  for (const card of delegationJobs.value) {
    if (['succeeded','failed','cancelled'].includes(card.state)) void refreshDelegationJob(card.jobId)
  }
}
let stopDeleted: (() => void) | undefined
onMounted(async () => {
  window.addEventListener('focus', recheckHistory)
  stopDeleted = window.electron.ipcRenderer.on('queue:deleted', handleDeleted)
  window.addEventListener('beforeunload', beforeUnloadSpeech)
  void loadModels()
  window.electron.ipcRenderer.on('sense:hearing-event', handleHearingEvent)
  window.electron.ipcRenderer.on('sense:hearing-confirmed', handleConfirmed)
  await initializeConversation()
  if (!chatSessionId.value || disposed) return
  await ipc.sense.consumePendingHearingConfirmed().then((result) => {
    const items = Array.isArray(result?.data) ? result.data : []
    for (const item of items) {
      handleConfirmed(null, item)
    }
  })
})

onUnmounted(() => {
  window.removeEventListener('focus', recheckHistory)
  stopDeleted?.()
  window.removeEventListener('beforeunload', beforeUnloadSpeech)
  disposed = true
  clearDelegationPolling()
  ++speechEpoch
  updatePlayback()
  window.electron.ipcRenderer.off('sense:hearing-event', handleHearingEvent)
  window.electron.ipcRenderer.off('sense:hearing-confirmed', handleConfirmed)
})
</script>

<template>
  <main class="chat-panel-container">
    <div class="panel-header">
      <span class="header-title">
        <i class="pi pi-comments" />
        AI 助手
      </span>
      <div class="header-actions">
        <div class="model-switcher">
          <button class="model-chip" @click="toggleModelMenu">
            <span class="model-dot" />
            <span class="model-label">{{ currentModelLabel }}</span>
            <i class="pi pi-chevron-down" />
          </button>
          <div v-if="modelMenuOpen" class="model-menu">
            <div v-if="recentModels.length" class="menu-group-label">最近使用</div>
            <button
              v-for="item in recentModels"
              :key="item"
              class="menu-item"
              @click="doSwitchModel(item.split('::')[0], item.split('::')[1])"
            >
              <i class="pi pi-history" />
              {{ item.split('::')[1] }}
              <span class="menu-sub">{{ item.split('::')[0] }}</span>
            </button>
            <div class="menu-group-label">全部档案</div>
            <template v-for="p in modelProfiles" :key="p.name">
              <div class="menu-profile">{{ p.name }}<span v-if="p.name === defaultProfile"> ★</span></div>
              <button
                v-for="m in (p.models && p.models.length ? p.models : (p.model ? [p.model] : []))"
                :key="p.name + m"
                class="menu-item"
                :class="{ current: p.name === defaultProfile && m === p.model }"
                @click="doSwitchModel(p.name, m)"
              >
                {{ m }}
                <i v-if="p.name === defaultProfile && m === p.model" class="pi pi-check" />
              </button>
            </template>
          </div>
          <Transition name="fade">
            <div v-if="modelToast" class="model-toast">{{ modelToast }}</div>
          </Transition>
        </div>
        <label><input v-model="speechEnabled" type="checkbox" :disabled="isConversationLoading || !chatSessionId" @change="changeSpeech" />总结播报</label>
        <Button size="small" text :disabled="isAILoading || isConversationLoading" :loading="isConversationLoading" @click="newChatSession">新会话</Button>
        <span class="status-pill">{{ statusLabel }}</span>
        <Button icon="pi pi-times" size="small" text class="close-btn" @click="closePanel" />
      </div>
    </div>

    <div class="panel-body">
      <TChat 
        class="custom-chat"
        :data="messageList" 
        layout="both"
        :reverse="false"
        :text-loading="isAILoading"
      />

      <section v-if="delegationJobs.length" class="delegation-jobs" aria-label="子 Agent 任务">
        <header class="delegation-jobs-toolbar" :class="{ 'is-collapsed': delegationJobsHidden }">
          <strong v-if="!delegationJobsHidden" class="delegation-jobs-title">子 Agent 任务（{{ delegationJobs.length }}）</strong>
          <div class="delegation-jobs-actions">
            <Button
              v-if="!delegationJobsHidden && completedDelegationJobCount"
              size="small"
              text
              icon="pi pi-trash"
              title="仅从本会话移除已结束任务卡，Job 记录仍保留"
              aria-label="清除已结束任务卡"
              @click="clearCompletedDelegationJobs"
            />
            <Button
              v-if="!delegationJobsHidden"
              size="small"
              text
              icon="pi pi-times"
              title="收起任务卡片区"
              aria-label="关闭任务卡片区"
              :aria-expanded="!delegationJobsHidden"
              @click="delegationJobsHidden = true"
            />
            <Button
              v-else
              size="small"
              text
              icon="pi pi-angle-up"
              class="delegation-jobs-reopen"
              :label="`显示任务卡片（${delegationJobs.length}）`"
              aria-label="重新打开任务卡片区"
              aria-expanded="false"
              @click="openDelegationJobs"
            />
          </div>
        </header>
        <div v-if="!delegationJobsHidden" id="delegation-job-list" ref="delegationJobsViewport" class="delegation-job-list">
          <article v-for="job in delegationJobs" :key="job.jobId" class="delegation-job-card">
            <header class="delegation-job-header">
              <div>
                <strong>{{ job.agentId === 'claude-code' ? 'Claude Code 工程分析' : job.agentId === 'opencode' ? 'OpenCode 工程分析' : job.agentId === 'zcode' ? 'ZCode 工程分析' : job.agentId === 'codex' ? 'Codex 工程分析' : job.agentId }}</strong>
                <span class="delegation-job-state" :class="`state-${job.state}`" role="status">
                  {{ jobStateLabel(job.state) }}<template v-if="job.progress"> · {{ job.progress }}</template>
                </span>
              </div>
              <div class="delegation-job-actions">
                <Button
                  v-if="!isTerminalJobState(job.state)"
                  size="small"
                  text
                  severity="danger"
                  :loading="job.canceling"
                  :disabled="job.canceling"
                  @click="cancelDelegationJob(job)"
                >
                  取消
                </Button>
                <Button
                  v-else
                  size="small"
                  text
                  icon="pi pi-times"
                  title="仅从本会话移除此任务卡"
                  aria-label="移除任务卡"
                  @click="removeDelegationJobCards([job.jobId])"
                />
              </div>
            </header>
            <p v-if="job.error" class="delegation-job-error" role="alert">{{ job.error }}</p>
            <div v-if="job.report" class="delegation-job-report">
              <pre>{{ job.report }}</pre>
              <Button size="small" text @click="copyDelegationReport(job.report)">复制分析结果</Button>
            </div>
            <ul v-if="job.evidence?.length" class="delegation-job-evidence" aria-label="分析证据">
              <li v-for="item in job.evidence" :key="`${item.path}:${item.startLine || 0}`">
                <code>{{ item.path }}<template v-if="item.startLine">:{{ item.startLine }}<template v-if="item.endLine">-{{ item.endLine }}</template></template></code>
              </li>
            </ul>
            <small class="delegation-job-id">任务编号：{{ job.jobId }}</small>
          </article>
        </div>
      </section>

      <div class="input-area">
        <div v-if="errorMessage" class="error-msg" role="alert">
          <i class="pi pi-exclamation-circle" />
          <span>{{ errorMessage }}</span>
          <details v-if="errorDetails" class="error-details">
            <summary>查看技术详情</summary>
            <pre>{{ errorDetails }}</pre>
          </details>
        </div>
        <p v-if="speechNotice" role="status">{{ speechNotice }}</p>
        <section v-if="voicePanelOpen" class="voice-panel">
          <div class="voice-panel-header">
            <span>
              <i class="pi pi-microphone" />
              {{ voiceStatusLabel }}
            </span>
            <div class="voice-panel-header-actions">
              <span v-if="voiceDraft" class="voice-count">{{ voiceDraft.length }} 字</span>
              <Button icon="pi pi-times" size="small" text aria-label="关闭语音输入" title="关闭语音输入" @click="closeVoiceInput" />
            </div>
          </div>
          <textarea
            v-model="voiceDraft"
            class="voice-draft"
            rows="3"
            placeholder="录音字幕会显示在这里..."
            :readonly="voiceState === 'recording' || voiceState === 'rewriting'"
          />
          <div v-if="voiceError" class="error-msg">
            <i class="pi pi-exclamation-circle" />
            {{ voiceError }}
          </div>
          <div class="voice-actions">
            <Button
              size="small"
              text
              :disabled="voiceState !== 'recording'"
              @click="stopVoiceInput"
            >
              <i class="pi pi-stop" />
              <span>停止</span>
            </Button>
            <Button
              size="small"
              severity="contrast"
              :disabled="voiceState === 'rewriting' || !canSendVoiceDraft"
              :loading="voiceState === 'rewriting'"
              @click="stopAndRewriteVoice"
            >
              <i class="pi pi-pen-to-square" />
              <span>停止并书面化</span>
            </Button>
          </div>
        </section>

        <div class="input-wrapper">
          <textarea
            ref="chatInputElement"
            v-model="chatInput" 
            placeholder="问我任何问题..." 
            @keydown="handleChatInputKeydown"
            @input="resetInputHistoryNavigation"
            @dragover.prevent
            @drop.prevent="handlePromptDrop"
            @keydown.enter.exact.prevent="sendQuestion()"
          />
          <Button 
            class="voice-btn"
            size="small"
            text
            :disabled="isAILoading || isConversationLoading || !chatSessionId || voiceState === 'recording' || voiceState === 'rewriting'"
            @click="startVoiceInput"
          >
            <i class="pi pi-microphone" />
          </Button>
          <Button 
            class="send-btn"
            severity="success" 
            size="small" 
            :disabled="!chatInput.trim() || isAILoading || isConversationLoading || !chatSessionId"
            @click="sendQuestion()"
          >
            <i class="pi pi-send" />
          </Button>
        </div>
      </div>
    </div>
  </main>
</template>

<style lang="scss" scoped>
  .chat-panel-container {
  width: 100vw;
  height: 100vh;
  display: flex;
  flex-direction: column;
  background: var(--human-bg);
  color:var(--human-text);
      overflow: hidden;
  backdrop-filter: blur(20px);
  border:1px solid var(--human-border);
}

.panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--human-spacing-3);
  padding: var(--human-spacing-2) var(--human-spacing-4);
  border-bottom:1px solid var(--human-border);
  -webkit-app-region: drag;
  background:var(--human-surface-raised);
}

.header-title {
  display: flex;
  flex-shrink: 0;
  white-space: nowrap;
  align-items: center;
  gap: var(--human-spacing-2);
  font-size:var(--human-text-base);
  font-weight: 600;
  color:var(--human-text);
}

.header-actions {
  display: flex;
  align-items: center;
  gap: var(--human-spacing-3);
  min-width: 0;
  -webkit-app-region: no-drag;

  /* 顶部栏保持单行：空间不足时只截断模型名，其余控件不折行、不挤压 */
  > * {
    flex-shrink: 0;
    white-space: nowrap;
  }
}

.header-actions > .model-switcher {
  flex: 0 1 auto;
  min-width: 0;
}

.status-pill {
  max-width: 120px;
      overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  border:1px solid var(--human-border);
  border-radius: var(--human-radius-pill);
  padding: var(--human-spacing-half) var(--human-spacing-2);
  background:var(--human-accent-soft);
  font-size:var(--human-text-sm);
  color:var(--human-text-muted);
}

.panel-body {
  flex: 1;
  display: flex;
  flex-direction: column;
    min-height: 0;
      overflow: hidden;
  position: relative;
}

.custom-chat {
  flex: 1;
    min-height: 0;
  background: transparent !important;
  --td-bg-color-container: transparent;
  --td-bg-color-page: transparent;
  --td-text-color-primary:var(--human-text);
  --td-text-color-secondary:var(--human-text-muted);
  --td-bg-color-secondarycontainer:var(--human-surface-raised);
  --td-border-level-1-color:var(--human-border);

  :deep(.t-chat__list) {
    padding: var(--human-spacing-4);
    min-height: 0;
  box-sizing: border-box;
}

  :deep(.t-chat__inner) {
    margin-bottom: var(--human-spacing-4);
}

  :deep(.t-chat__base) {
  gap: var(--human-spacing-2);
    margin-bottom: var(--human-spacing-1);
}

  :deep(.t-chat__name) {
    color:var(--human-text-muted);
}

  :deep(.t-chat__time) {
    color:var(--human-text-muted);
}

  /* 用户气泡的正文在 <pre> 里。组件自带的 .t-chat__text .t-chat__text--user pre 会给它单独上「次要文字色」，
     只在父元素上写 color 压不过它：浅色主题下用户消息成了灰字压在同亮度的强调色气泡上，看不见。 */
  :deep(.t-chat__inner.user) {
    .t-chat__detail {
      background:var(--human-accent-strong);
      color:var(--human-on-accent);
      border-radius: var(--human-radius-card) var(--human-radius-card) var(--human-radius-bubble-tail) var(--human-radius-card);
      overflow: hidden;
}

    .t-chat__text,
    .t-chat__text .t-chat__text--user pre {
      color:var(--human-on-accent);
}
}

  :deep(.t-chat__inner.assistant),
  :deep(.t-chat__inner.error) {
    .t-chat__detail {
      background:var(--human-surface-raised);
      border:1px solid var(--human-border);
      border-radius: var(--human-radius-card) var(--human-radius-card) var(--human-radius-card) var(--human-radius-bubble-tail);
      overflow: hidden;
}
}

  :deep(.t-chat__inner.error .t-chat__detail) {
    border-color:var(--human-danger);
    background:var(--human-danger-soft);
}

  :deep(.t-chat__text) {
    color:var(--human-text);
}

  :deep(.t-chat__detail-reasoning) {
    background:var(--human-warning-soft);
    border-left:2px solid var(--human-warning);
    margin-bottom: var(--human-spacing-2);
  padding: var(--human-spacing-2) var(--human-spacing-3);
    font-size:var(--human-text-base);
    color:var(--human-warning);
}
}

.delegation-jobs {
  flex-shrink: 0;
  display: grid;
  gap: var(--human-space-related);
  max-height: 30vh;
  overflow: hidden;
  padding: var(--human-space-related) var(--human-space-panel);
  border-top: 1px solid var(--human-border);
  background: var(--human-surface);
}

.delegation-jobs-toolbar,
.delegation-jobs-toolbar > div {
  display: flex;
  align-items: center;
  gap: var(--human-space-related);
  min-width: 0;
}

.delegation-jobs-toolbar {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  justify-content: initial;
}

.delegation-jobs-toolbar.is-collapsed {
  grid-template-columns: minmax(0, 1fr);
}

.delegation-jobs-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.delegation-jobs-toolbar > div {
  flex-shrink: 0;
  flex-wrap: nowrap;
  justify-content: flex-end;
}

.delegation-jobs-actions :deep(.p-button) {
  flex-shrink: 0;
  white-space: nowrap;
}

.delegation-jobs-reopen {
  width: 100%;
  justify-content: center;
}

.delegation-jobs-reopen :deep(.p-button-label) {
  white-space: nowrap;
}

.delegation-job-list {
  display: grid;
  gap: var(--human-space-related);
  max-height: calc(30vh - var(--human-space-section));
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
}

.delegation-job-card {
  display: grid;
  gap: var(--human-space-related);
  padding: var(--human-space-card);
  border: 1px solid var(--human-border);
  border-radius: var(--human-radius-card);
  background: var(--human-surface-raised);
  color: var(--human-text);
}

.delegation-job-header,
.delegation-job-header > div {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--human-space-related);
}

.delegation-job-header > div {
  justify-content: flex-start;
  flex-wrap: wrap;
}

.delegation-job-actions {
  flex-shrink: 0;
}

.delegation-job-state,
.delegation-job-id {
  color: var(--human-text-muted);
  font-size: var(--human-text-sm);
}

.state-succeeded { color: var(--human-success); }
.state-failed, .state-cancelled { color: var(--human-danger); }
.state-awaiting_approval { color: var(--human-warning); }

.delegation-job-report {
  display: grid;
  gap: var(--human-space-related);
  min-width: 0;
}

.delegation-job-report pre {
  max-height: 20vh;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  padding: var(--human-space-card);
  border-radius: var(--human-radius-control);
  background: var(--human-surface);
  color: var(--human-text);
  font-family: var(--human-font-mono);
  font-size: var(--human-text-sm);
}

.delegation-job-error { color: var(--human-danger); }

.delegation-job-evidence {
  display: grid;
  gap: var(--human-space-related);
  padding-inline-start: var(--human-space-section);
  color: var(--human-text-muted);
  font-size: var(--human-text-sm);
}

.delegation-job-evidence code {
  overflow-wrap: anywhere;
  color: var(--human-text);
  font-family: var(--human-font-mono);
}

.input-area {
  flex-shrink: 0;
  padding: var(--human-space-panel);
  background:var(--human-surface);
  border-top:1px solid var(--human-border);
}

.voice-panel {
  display: flex;
  flex-direction: column;
  gap: var(--human-spacing-2);
  margin-bottom: var(--human-spacing-2);
  padding: var(--human-spacing-2);
  border:1px solid var(--human-border);
  border-radius: var(--human-radius-md);
  background:var(--human-accent-soft);
}

.voice-panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--human-spacing-2);
  font-size:var(--human-text-sm);
  color:var(--human-text-muted);

  span {
  display: flex;
  align-items: center;
  gap: var(--human-spacing-1);
}

.voice-panel-header-actions {
  display: flex;
  align-items: center;
  gap: var(--human-spacing-1);
}
}

.voice-count {
  color:var(--human-text-muted);
}

.voice-draft {
  width: 100%;
  min-height: 68px;
  max-height: 110px;
  box-sizing: border-box;
  padding: var(--human-spacing-2) var(--human-spacing-2);
  border:1px solid var(--human-border);
  border-radius: var(--human-radius-md);
  background:var(--human-input);
  color:var(--human-text);
  font-size:var(--human-text-base);
  line-height: 1.5;
  resize: vertical;
  outline: none;
  font-family:var(--human-font-body);

  &::placeholder {
    color:var(--human-text-muted);
}
}

.voice-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--human-spacing-2);
  flex-wrap: wrap;

  span {
    margin-left: var(--human-spacing-1);
}
}

.input-wrapper {
  position: relative;
  display: flex;
  align-items: flex-end;
  background:var(--human-surface-raised);
  border:1px solid var(--human-border);
  border-radius: var(--human-radius-md);
  padding: var(--human-spacing-2) var(--human-spacing-3);
  transition: all 0.2s;

  &:focus-within {
    border-color:var(--human-accent);
    background:var(--human-surface-raised);
}
}

.input-wrapper textarea {
  flex: 1;
  background: transparent;
  border: none;
  color:var(--human-text);
  font-size:var(--human-text-base);
  line-height: 1.5;
  padding: var(--human-spacing-1) 0;
  max-height: 120px;
  min-height: 24px;
  outline: none;
  resize: none;
  font-family:var(--human-font-body);

  &::placeholder {
    color:var(--human-text-subtle);
}
}

.model-switcher { position: relative; }
.model-chip {
  display: inline-flex;
  align-items: center;
  gap: var(--human-spacing-1);
  max-width: 100%;
  padding: var(--human-spacing-1) var(--human-spacing-2);
  border-radius: var(--human-radius-lg);
  border:1px solid var(--human-border);
  background:var(--human-surface);
  color: inherit;
  font-size:var(--human-text-sm);
  cursor: pointer;
}
.model-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.model-dot { width:7px; height:7px; border-radius:var(--human-radius-pill); background:var(--human-success); }
.model-menu {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  z-index: 30;
  width: 260px;
  max-height: 380px;
  overflow: auto;
  background:var(--human-surface);
  border:1px solid var(--human-border);
  border-radius: var(--human-radius-md);
  box-shadow:var(--human-shadow);
  padding: var(--human-spacing-1);
}
.menu-group-label { font-size:var(--human-text-xs); color:var(--human-text-subtle); padding:var(--human-spacing-1) var(--human-spacing-2) var(--human-spacing-half); }
.menu-profile { font-size:var(--human-text-xs); color:var(--human-text-muted); padding:var(--human-spacing-1) var(--human-spacing-2) var(--human-spacing-half); }
.menu-item {
  display: flex;
  align-items: center;
  gap: var(--human-spacing-1);
  width: 100%;
  text-align: left;
  padding: var(--human-spacing-1) var(--human-spacing-2);
  background: transparent;
  border: 0;
  color: inherit;
  font-size:var(--human-text-sm);
  border-radius: var(--human-radius-sm);
  cursor: pointer;
}
.menu-item:hover { background:var(--human-surface); }
.menu-item.current { color:var(--human-accent); }
.menu-sub { margin-left:auto; color:var(--human-text-subtle); font-size:var(--human-text-xs); }
.model-toast {
  position: fixed;
  bottom: 84px;
  left: 50%;
  transform: translateX(-50%);
  background:var(--human-surface);
  border:1px solid var(--human-border);
  padding: var(--human-spacing-2) var(--human-spacing-4);
  border-radius: var(--human-radius-md);
  font-size:var(--human-text-sm);
  z-index: 40;
}
.send-btn {
  margin-left: var(--human-spacing-2);
  margin-bottom: var(--human-spacing-half);
  width: 32px;
  height: 32px;
  padding: 0 !important;
  border-radius: var(--human-radius-control) !important;
}

.voice-btn {
  margin-left: var(--human-spacing-2);
  margin-bottom: var(--human-spacing-half);
  width: 32px;
  height: 32px;
  padding: 0 !important;
  border-radius: var(--human-radius-control) !important;
  color:var(--human-text-muted) !important;

  &:hover,
  &:focus-visible,
  &:active {
    color:var(--human-accent) !important;
}
}

.error-msg {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--human-spacing-1);
  color:var(--human-danger);
  font-size:var(--human-text-sm);
  margin-top: var(--human-spacing-2);
  padding-top: var(--human-spacing-2);
  border-top:1px solid var(--human-danger);
}

.error-details {
  flex-basis: 100%;
  min-width: 0;
  color:var(--human-text-muted);
  font-size:var(--human-text-xs);

  summary {
    cursor: pointer;
    color:var(--human-danger);
  }

  pre {
    max-height: 12rem;
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    margin: var(--human-spacing-1) 0 0;
    padding: var(--human-spacing-2);
    border-radius: var(--human-radius-sm);
    background:var(--human-surface-raised);
    color:var(--human-text);
    font-size:var(--human-text-xs);
    font-family:var(--human-font-mono);
  }
}


/* 隐藏滚动条但保留功能 */
::-webkit-scrollbar {
  width: 4px;
}

::-webkit-scrollbar-track {
  background: transparent;
}

::-webkit-scrollbar-thumb {
  background:var(--human-surface-raised);
  border-radius: var(--human-radius-md);
}

::-webkit-scrollbar-thumb:hover {
  background:var(--human-surface-raised);
}
</style>
