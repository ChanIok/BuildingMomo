<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { Box, Image, MessagesSquare } from 'lucide-vue-next'
import { Button } from '@/components/ui/button'
import { useAiHistory } from '@/composables/ai/useAiHistory'
import { useI18n } from '@/composables/app/useI18n'
import { useNotification } from '@/composables/app/useNotification'
import {
  clearResources,
  measureResources,
  type ResourceGroup,
} from '@/lib/persistence/resourceCache'

const { t } = useI18n()
const notification = useNotification()
const history = useAiHistory()
const groups = [
  { id: 'models', icon: Box },
  { id: 'images', icon: Image },
] as const
type Target = ResourceGroup | 'ai'
type Usage = { count: number; bytes: number }

const total = ref<number>()
const usage = ref<Partial<Record<Target, Usage>>>({})
const measuring = ref(false)
const clearing = ref<Target>()
const controller = new AbortController()

function formatSize(bytes?: number) {
  if (bytes === undefined) return measuring.value ? '…' : t('settings.storage.unavailable')
  if (bytes < 1024) return bytes + ' B'
  const unit = Math.min(3, Math.floor(Math.log(bytes) / Math.log(1024)))
  return Number((bytes / 1024 ** unit).toFixed(2)) + ' ' + ['B', 'KB', 'MB', 'GB'][unit]
}

async function refresh() {
  if (controller.signal.aborted) return
  measuring.value = true
  total.value = undefined
  usage.value = {}
  // 浏览器可能只开放部分存储 API，单项统计失败不影响其他项。
  await Promise.allSettled([
    navigator.storage?.estimate?.().then((estimate) => {
      total.value = estimate.usage
    }),
    history.usage().then((value) => {
      usage.value.ai = value
    }),
    ...groups.map(async ({ id }) => {
      usage.value[id] = await measureResources(id, controller.signal)
    }),
  ])
  measuring.value = false
}

async function clear(target: Target) {
  if (clearing.value || measuring.value) return
  const ai = target === 'ai'
  const confirmed = await notification.confirm({
    title: ai
      ? t('settings.storage.aiTitle')
      : t('settings.storage.cacheTitle', {
          name: t('settings.storage.' + target),
        }),
    description: t(ai ? 'settings.storage.aiWarning' : 'settings.storage.cacheWarning'),
    confirmText: t(ai ? 'settings.storage.erase' : 'settings.storage.clear'),
    cancelText: t('common.cancel'),
  })
  if (!confirmed) return
  clearing.value = target
  try {
    if (ai) {
      if (!(await history.clear())) {
        notification.warning(t('settings.storage.busy'))
        return
      }
    } else {
      await clearResources(target)
    }
    notification.success(t(ai ? 'settings.storage.erased' : 'settings.storage.cleared'))
  } catch {
    notification.error(t('settings.storage.failed'))
  } finally {
    clearing.value = undefined
    await refresh()
  }
}

onMounted(refresh)
onUnmounted(() => controller.abort())
</script>

<template>
  <div class="space-y-5">
    <h3 class="text-lg">{{ t('settings.menu.storage') }}</h3>

    <div class="flex items-center justify-between rounded-md bg-muted px-4 py-3">
      <span class="text-sm">{{ t('settings.storage.usage') }}</span>
      <span class="text-lg font-medium tabular-nums">{{ formatSize(total) }}</span>
    </div>

    <section>
      <h4 class="mb-1 text-sm font-medium">{{ t('settings.storage.resources') }}</h4>
      <div v-for="{ id, icon } in groups" :key="id" class="flex items-center gap-3 py-2 text-sm">
        <component :is="icon" class="size-4 shrink-0 text-muted-foreground" />
        <span class="flex-1">{{ t('settings.storage.' + id) }}</span>
        <span class="text-muted-foreground tabular-nums">{{ formatSize(usage[id]?.bytes) }}</span>
        <Button
          variant="outline"
          size="sm"
          :aria-label="t('settings.storage.clearGroup', { name: t('settings.storage.' + id) })"
          :disabled="measuring || !!clearing || !usage[id]?.count"
          @click="clear(id)"
        >
          {{ t(clearing === id ? 'settings.storage.clearing' : 'settings.storage.clear') }}
        </Button>
      </div>
      <p class="mt-1 text-xs leading-5 text-muted-foreground">
        {{ t('settings.storage.hint') }}
      </p>
    </section>

    <section class="flex items-center gap-3 border-t pt-5">
      <MessagesSquare class="size-4 shrink-0 text-muted-foreground" />
      <div class="flex-1 space-y-1">
        <h4 class="text-sm font-medium">{{ t('settings.storage.ai') }}</h4>
        <p class="text-xs leading-5 text-muted-foreground">
          {{
            usage.ai
              ? t('settings.storage.aiUsage', {
                  count: usage.ai.count,
                  size: formatSize(usage.ai.bytes),
                })
              : formatSize()
          }}
        </p>
        <p v-if="history.busy.value" class="text-xs text-muted-foreground">
          {{ t('settings.storage.busy') }}
        </p>
      </div>
      <Button
        variant="outline"
        size="sm"
        class="text-destructive hover:text-destructive"
        :disabled="measuring || !!clearing || history.busy.value || !usage.ai?.count"
        @click="clear('ai')"
      >
        {{ t(clearing === 'ai' ? 'settings.storage.clearing' : 'settings.storage.erase') }}
      </Button>
    </section>
  </div>
</template>
