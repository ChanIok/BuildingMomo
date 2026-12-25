<script setup lang="ts">
import { nextTick } from 'vue'

const props = defineProps<{ value: string | number }>()
const emit = defineEmits<{ change: [value: number] }>()

let cancelling = false

function handleKeydown(event: KeyboardEvent) {
  if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return
  event.preventDefault()
  event.stopPropagation()

  const input = event.currentTarget as HTMLInputElement
  // blur 会同步触发 change，取消时不能把草稿提交给编辑器。
  cancelling = event.key === 'Escape'
  if (cancelling) input.value = String(props.value)
  input.blur()
  cancelling = false
}

async function handleChange(event: Event) {
  if (cancelling) return
  const input = event.currentTarget as HTMLInputElement
  if (Number.isFinite(input.valueAsNumber)) emit('change', input.valueAsNumber)
  // 相对变换提交后仍显示空值，校验未通过时恢复原值。
  await nextTick()
  input.value = String(props.value)
}
</script>

<template>
  <input type="number" :value="value" @keydown="handleKeydown" @change="handleChange" />
</template>
