<script setup lang="ts">
import { inject, onMounted, ref } from 'vue'
import Button from 'primevue/button'
import ToggleSwitch from 'primevue/toggleswitch'
import type { IpcProxy } from '@renderer/plugin/ipc'

const ipc = inject<IpcProxy>('ipc')!
interface Policy {
  enabled: boolean
  days: number
  limit: number
  keepFailures: boolean
  revision: number
  lastRun: number | null
  lastDeleted: number
}
interface Usage {
  total: number
  pending: number
  databaseBytes: number
  reusableBytes: number
  cacheBytes?: number
  policy: Policy
}
const usage = ref<Usage>()
const draft = ref<Policy>()
const busy = ref(false)
const notice = ref('')
const size = (bytes: number) => (bytes / 1048576).toFixed(1) + ' MiB'

async function update(save = false) {
  if (busy.value) return
  busy.value = true
  notice.value = ''
  try {
    const reply = save ? await ipc.jobQueue.setRetention({ ...draft.value,
      days: draft.value?.enabled ? draft.value.days : usage.value?.policy.days,
      limit: draft.value?.enabled ? draft.value.limit : usage.value?.policy.limit }) : await ipc.jobQueue.historyUsage()
    if (!reply.success) throw Error(reply.msg || '无法访问历史设置')
    if (reply.data.cancelled) {
      notice.value = '未保存，原设置仍生效。'
      return
    }
    usage.value = { cacheBytes: usage.value?.cacheBytes, ...reply.data }
    draft.value = { ...reply.data.policy }
    if (save) notice.value = '设置已保存'
  } catch (e) {
    notice.value = e instanceof Error ? e.message : '请检查托管后端并刷新'
  } finally { busy.value = false }
}
onMounted(() => void update())
</script>
<template>
  <section class="retention" aria-label="历史与自动清理">
    <div class="line">
      <h2>历史与自动清理</h2>
      <Button label="刷新用量" text :disabled="busy" @click="update()" />
    </div>
    <form v-if="usage && draft" @submit.prevent="update(true)">
      <p>当前作用域已结束 {{ usage.total }} 条 · 待回收执行库 {{ usage.pending }} 个</p>
      <p>共享 Motor 数据库 {{ size(usage.databaseBytes) }}，其中可复用 {{ size(usage.reusableBytes) }}。
        <span v-if="usage.cacheBytes != null">共享语音缓存 {{ size(usage.cacheBytes) }}。</span>
        删除后数据库文件不一定立即缩小。
      </p>
      <label class="line">自动清理（当前{{ usage.policy.enabled ? '已开启' : '已关闭' }}）
        <ToggleSwitch v-model="draft.enabled" aria-label="启用自动清理" :disabled="busy" />
      </label>
      <fieldset v-if="draft.enabled" :disabled="busy">
        <label>保留天数 <input v-model.number="draft.days" type="number" required min="1" max="3650"></label>
        <label>保留最近 <input v-model.number="draft.limit" type="number" required min="1" max="5000"> 条</label>
        <label><input v-model="draft.keepFailures" type="checkbox"> 保留失败记录</label>
      </fieldset>
      <p>按完成时间计算，满足天数或数量任一条件即清理。每天执行，受保护的记录可能使总数超过上限。工程文件、共享缓存和外部会话始终保留。</p>
      <p v-if="usage.policy.lastRun">上次清理 {{ new Date(usage.policy.lastRun).toLocaleString() }}，删除 {{ usage.policy.lastDeleted }} 条。</p>
      <Button :disabled="busy" type="submit" :label="draft.enabled ? '预览并保存' : '保存设置'" />
    </form>
    <p role="status">{{ notice }}</p>
  </section>
</template>
<style scoped>
.retention, form { display: grid; gap: var(--human-spacing-3); }
.line, fieldset { display: flex; align-items: center; flex-wrap: wrap; justify-content: space-between; gap: var(--human-spacing-3); }
h2 { font-size: var(--human-text-xl); margin: 0; }
p { margin: 0; color: var(--human-text-muted); }
fieldset { border: none; padding: 0; }
input { color: var(--human-text); background: var(--human-surface-raised); font: inherit; padding: var(--human-space-control-y) var(--human-space-control-x); }
form > button { justify-self: start; }
</style>
