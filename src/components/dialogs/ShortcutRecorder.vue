<script setup lang="ts">
import { ref, watch } from 'vue'
import { useI18n } from '@/composables/app/useI18n'
import { chord, mainKey } from '@/lib/input/keyboard'

defineProps<{ label: string; value: string }>()
const emit = defineEmits<{ record: [value: string] }>()
const { t } = useI18n()
const recording = ref(false)
const preview = ref('')

function start(event: MouseEvent) {
  ;(event.currentTarget as HTMLButtonElement).focus()
  preview.value = ''
  recording.value = true
}

// 只在录入期间捕获，早于对话框的 Esc 和焦点循环处理。
watch(
  recording,
  (enabled, _, cleanup) => {
    if (!enabled) return
    function capture(event: KeyboardEvent) {
      event.preventDefault()
      event.stopImmediatePropagation()
      if (event.repeat || event.isComposing) return
      if (event.key === 'Escape') {
        recording.value = false
      } else if (!mainKey(event)) {
        preview.value = chord(event)
      } else if (event.type === 'keydown') {
        recording.value = false
        emit('record', chord(event))
      }
    }
    window.addEventListener('keydown', capture, true)
    window.addEventListener('keyup', capture, true)
    cleanup(() => {
      window.removeEventListener('keydown', capture, true)
      window.removeEventListener('keyup', capture, true)
    })
  },
  { flush: 'sync' }
)
</script>

<template>
  <button
    type="button"
    class="min-h-7 min-w-16 rounded-sm px-2.5 py-1 text-xs font-medium tabular-nums transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    :class="
      recording
        ? 'bg-primary/15 text-primary ring-1 ring-primary/50'
        : 'bg-background text-foreground hover:bg-background/80 dark:bg-background/75 dark:hover:bg-background'
    "
    :aria-label="label + ' · ' + (value || t('settings.inputBindings.unbound'))"
    :aria-pressed="recording"
    @click="start"
    @blur="recording = false"
  >
    <template v-if="recording">
      {{ preview ? preview + '+…' : t('settings.inputBindings.record') }}
    </template>
    <template v-else-if="value">{{ value }}</template>
    <span v-else class="text-muted-foreground">{{ t('settings.inputBindings.unbound') }}</span>
  </button>
</template>
