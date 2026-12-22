<script setup lang="ts">
import { computed } from 'vue'
import { Brain, Check, ChevronDown } from 'lucide-vue-next'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useI18n } from '@/composables/app/useI18n'
import { useSettingsStore } from '@/stores/settingsStore'
import {
  getModelSettings,
  REASONING_LEVELS,
  setModelSettings,
  type AiReasoning,
} from '@/lib/ai/connection'
import { hasReasoningOverride } from '@/lib/ai/reasoning'

const props = defineProps<{ disabled: boolean }>()
const emit = defineEmits<{ settings: [] }>()
const { t } = useI18n()
const settings = useSettingsStore()
const config = computed(() => getModelSettings(settings.ai, settings.ai.connection))
const custom = computed(() => hasReasoningOverride(settings.ai.connection.provider, config.value))
const current = computed(() => config.value.reasoning ?? 'provider-default')
const label = computed(() =>
  custom.value ? t('ai.customEffort') : t(`ai.reasoningChoices.${current.value}`)
)

function select(level: AiReasoning) {
  if (props.disabled || custom.value || level === current.value) return
  setModelSettings(settings.ai, settings.ai.connection, { ...config.value, reasoning: level })
}
</script>

<template>
  <DropdownMenu>
    <DropdownMenuTrigger as-child :disabled="disabled">
      <button
        type="button"
        :aria-label="t('ai.reasoningLabel') + ': ' + label"
        :title="t('ai.reasoningLabel')"
        class="flex h-8 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
      >
        <Brain class="size-4" />
        {{ label }}
        <ChevronDown class="size-3" />
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuContent side="top" align="end" class="w-40">
      <DropdownMenuItem v-if="custom" @select="emit('settings')">
        {{ t('ai.reasoningCustom') }} →
      </DropdownMenuItem>
      <template v-else>
        <DropdownMenuItem v-for="level in REASONING_LEVELS" :key="level" @select="select(level)">
          {{ t(`ai.reasoningChoices.${level}`) }}
          <Check v-if="level === current" class="ml-auto size-4" />
        </DropdownMenuItem>
      </template>
    </DropdownMenuContent>
  </DropdownMenu>
</template>
