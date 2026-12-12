<script setup lang="ts">
import { Folder, MoreHorizontal, RefreshCw } from 'lucide-vue-next'
import { Button } from '@/components/ui/button'
import { useI18n } from '@/composables/app/useI18n'
import type { ArchiveEntry } from '@/types/archive'

defineProps<{
  entry: ArchiveEntry
  groupName?: string
  time: string
  menuOpen: boolean
  canUpdate: boolean
}>()
const emit = defineEmits<{
  activate: []
  press: [event: PointerEvent]
  menu: [event: MouseEvent]
  update: []
}>()
const { t } = useI18n()
</script>

<template>
  <div
    class="group relative flex h-[52px] items-center rounded-md pr-2 transition-colors hover:bg-accent has-focus-visible:bg-accent"
    :class="{ 'bg-accent': menuOpen }"
    @contextmenu.stop.prevent="emit('menu', $event)"
  >
    <button
      type="button"
      class="flex h-full min-w-0 flex-1 touch-pan-y items-center rounded-[inherit] pr-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      :title="entry.name"
      @pointerdown="emit('press', $event)"
      @click="emit('activate')"
    >
      <!-- 触屏可从左侧留白拖动，正文区域仍可上下滚动。 -->
      <span aria-hidden="true" class="w-3 shrink-0 touch-none self-stretch" />
      <span class="min-w-0 flex-1">
        <span class="flex items-center gap-2">
          <span class="truncate text-sm font-medium text-foreground">{{ entry.name }}</span>
          <span
            v-if="groupName"
            class="flex max-w-[40%] shrink-0 items-center gap-1 truncate rounded bg-primary/7 px-1.5 py-0.5 text-xs text-foreground/75"
            :title="groupName"
          >
            <Folder class="size-3 shrink-0" />
            <span class="truncate">{{ groupName }}</span>
          </span>
        </span>
        <span
          class="mt-0.5 block truncate text-xs text-foreground/65 tabular-nums dark:text-muted-foreground"
        >
          {{ t('archive.itemCount', { n: entry.itemCount }) }}
          <span class="mx-1.5" aria-hidden="true">·</span>{{ time }}
        </span>
      </span>
    </button>
    <Button
      v-if="canUpdate"
      variant="ghost"
      size="icon"
      class="size-7 text-muted-foreground opacity-0 group-hover:opacity-100 group-has-focus-visible:opacity-100 hover:bg-primary/10 hover:text-foreground pointer-coarse:opacity-100"
      :title="t('archive.updateCurrent')"
      :aria-label="t('archive.updateCurrent')"
      @click="emit('update')"
    >
      <RefreshCw class="size-3.5" />
    </Button>
    <Button
      variant="ghost"
      size="icon"
      class="size-7 text-muted-foreground hover:bg-primary/10 hover:text-foreground"
      :aria-label="t('archive.more')"
      aria-haspopup="menu"
      :aria-expanded="menuOpen"
      @click="emit('menu', $event)"
    >
      <MoreHorizontal class="size-4" />
    </Button>
  </div>
</template>
