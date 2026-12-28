<script setup lang="ts">
import { nextTick } from 'vue'
import { elevation, movementKeys } from '@/lib/input/bindings'
import { mainKey } from '@/lib/input/keyboard'
import { useInputStore } from '@/stores/inputStore'
import { useSettingsStore } from '@/stores/settingsStore'

const props = defineProps<{ value: string | number }>()
const emit = defineEmits<{ change: [value: number] }>()

const settingsStore = useSettingsStore()
const shortcuts = useInputStore()
let dirty = false
let pointerFocus = false

// 等待状态只标记在输入框上，避免输入首字符时触发 Vue 重绘、回填旧值。
function stopWaiting(event: Event) {
  const input = event.currentTarget as HTMLInputElement
  delete input.dataset.waitingForNumber
}

function handlePointerDown(event: PointerEvent) {
  stopWaiting(event)
  pointerFocus = true
  requestAnimationFrame(() => {
    pointerFocus = false
  })
}

function handleFocus(event: FocusEvent) {
  const input = event.currentTarget as HTMLInputElement
  // Tab 进入时方便直接覆盖，鼠标按下时保留原生光标定位。
  if (!pointerFocus) input.select()
}

async function commit(input: HTMLInputElement, selectAfter = false) {
  if (dirty) {
    // 先消费草稿，避免 Enter 后失焦再次提交相对变换。
    dirty = false
    if (Number.isFinite(input.valueAsNumber)) emit('change', input.valueAsNumber)
    await nextTick()
    // 使用实际回显值：相对变换清空，校验失败恢复原值。
    input.value = String(props.value)
  }
  if (selectAfter && document.activeElement === input) input.select()
}

function handleInput(event: Event) {
  stopWaiting(event)
  dirty = true
}

function isSceneShortcut(event: KeyboardEvent) {
  // 连续输入时数字优先于侧栏切换，Tab 仍由浏览器导航。
  if (event.key === 'Tab') return false
  const modified = event.ctrlKey || event.metaKey || event.altKey
  if (!modified && /^[0-9.,+-]$/.test(event.key)) return false
  if (shortcuts.match(event)) return true
  const key = mainKey(event)
  return (
    !modified &&
    (movementKeys.includes(key) || elevation.some((id) => shortcuts.bindings[id] === key))
  )
}

function handleKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.defaultPrevented) return
  const input = event.currentTarget as HTMLInputElement
  const continuous = settingsStore.settings.continuousNumericInput
  if (event.key !== 'Enter' && event.key !== 'Escape') {
    // 失焦后原事件继续冒泡，由全局快捷键入口执行一次。
    if (!input.dataset.waitingForNumber) return
    if (continuous && isSceneShortcut(event)) input.blur()
    else if (mainKey(event)) stopWaiting(event)
    return
  }
  event.preventDefault()
  event.stopPropagation()

  if (event.key === 'Escape') {
    dirty = false
    input.value = String(props.value)
  } else {
    const keepFocus = continuous !== event.shiftKey
    if (continuous && keepFocus) input.dataset.waitingForNumber = 'true'
    void commit(input, keepFocus)
    if (keepFocus) return
  }
  input.blur()
}

function handleChange(event: Event) {
  const input = event.currentTarget as HTMLInputElement
  if (event.type === 'blur' && input.dataset.waitingForNumber) {
    stopWaiting(event)
    // Chrome 失焦后仍保留全选文本，会阻止场景复制和剪切。
    window.getSelection()?.removeAllRanges()
  }
  void commit(input)
}
</script>

<template>
  <input
    type="number"
    :value="value"
    @pointerdown="handlePointerDown"
    @focus="handleFocus"
    @input="handleInput"
    @keydown="handleKeydown"
    @change="handleChange"
    @blur="handleChange"
  />
</template>
