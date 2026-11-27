<script setup lang="ts">
/**
 * 带行号与错误标记的文本区（human-33k）。
 *
 * 无第三方依赖：一个只读的行号栏加一个 textarea，两者的行高一致，滚动时行号跟着走。
 * 不做语法高亮；错误行在行号栏里标出来。
 */
import { computed, ref } from 'vue'

const props = withDefaults(
  defineProps<{
    modelValue: string
    /** 要标记的行号，从 1 开始 */
    errorLines?: number[]
    label?: string
    readonly?: boolean
  }>(),
  { errorLines: () => [], label: '', readonly: false },
)

const emit = defineEmits<{ (e: 'update:modelValue', value: string): void }>()

const area = ref<HTMLTextAreaElement | null>(null)
const gutter = ref<HTMLElement | null>(null)

const lines = computed(() => props.modelValue.split('\n').length)
const errorSet = computed(() => new Set(props.errorLines))

const onInput = (event: Event) => {
  emit('update:modelValue', (event.target as HTMLTextAreaElement).value)
}

// Tab 键插入两个空格，而不是把焦点移走
const onKeydown = (event: KeyboardEvent) => {
  if (event.key !== 'Tab') return
  event.preventDefault()
  const target = event.target as HTMLTextAreaElement
  const start = target.selectionStart
  const end = target.selectionEnd
  const next = `${props.modelValue.slice(0, start)}  ${props.modelValue.slice(end)}`
  emit('update:modelValue', next)
  requestAnimationFrame(() => {
    target.selectionStart = start + 2
    target.selectionEnd = start + 2
  })
}

const onScroll = () => {
  if (area.value && gutter.value) gutter.value.scrollTop = area.value.scrollTop
}
</script>

<template>
  <div class="code-area">
    <div ref="gutter" class="gutter" aria-hidden="true">
      <div
        v-for="number in lines"
        :key="number"
        class="gutter-line"
        :class="{ error: errorSet.has(number) }"
      >
        {{ number }}
      </div>
    </div>
    <textarea
      ref="area"
      class="code-input"
      :value="modelValue"
      :aria-label="label"
      :readonly="readonly"
      wrap="off"
      spellcheck="false"
      autocomplete="off"
      autocapitalize="off"
      @input="onInput"
      @keydown="onKeydown"
      @scroll="onScroll"
    />
  </div>
</template>

<style scoped>
/* 行号栏与文本区的行高必须一致，否则错位 */
.code-area {
  display: flex;
  border: 1px solid var(--human-border);
  border-radius: var(--human-radius-control);
  background: var(--human-input);
  overflow: hidden;
}
.gutter {
  margin: 0;
  padding: var(--human-space-related) 0;
  border: 0;
  min-width: 3rem;
  overflow: hidden;
  text-align: right;
  color: var(--human-text-subtle);
  background: var(--human-surface-raised);
  user-select: none;
}
.gutter-line {
  padding: 0 var(--human-space-compact-x);
  font-family: var(--human-font-mono);
  font-size: var(--human-text-sm);
  line-height: 1.6;
}
.gutter-line.error {
  background: var(--human-danger-soft);
  color: var(--human-danger);
  font-weight: 600;
}
.code-input {
  flex: 1;
  margin: 0;
  padding: var(--human-space-related);
  border: 0;
  background: transparent;
  color: inherit;
  resize: none;
  white-space: pre;
  overflow: auto;
  min-height: 18rem;
  font-family: var(--human-font-mono);
  font-size: var(--human-text-sm);
  line-height: 1.6;
  tab-size: 2;
  outline: none;
}
</style>
