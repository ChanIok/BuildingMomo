<script setup lang="ts">
import { Folder, FolderOpen, MoreHorizontal } from 'lucide-vue-next'
import { useI18n } from '@/composables/app/useI18n'
import type { ArchiveGroup } from '@/types/archive'

defineProps<{
  group: ArchiveGroup
  count: number
  selected: boolean
  menuOpen: boolean
}>()
const emit = defineEmits<{
  activate: []
  press: [event: PointerEvent]
  menu: [event: MouseEvent]
}>()
const { t } = useI18n()
</script>

<template>
  <div
    class="group relative flex h-11 items-start text-[13px]"
    :class="{ 'text-primary-foreground': selected }"
    @contextmenu.stop.prevent="emit('menu', $event)"
  >
    <button
      type="button"
      class="flex h-10 w-full min-w-0 touch-pan-y items-center gap-2.5 rounded-md px-2.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      :class="selected ? 'bg-primary shadow-sm' : menuOpen ? 'bg-primary/10' : 'hover:bg-primary/7'"
      :aria-pressed="selected"
      :title="group.name"
      @pointerdown="emit('press', $event)"
      @click="emit('activate')"
    >
      <component
        :is="selected ? FolderOpen : Folder"
        class="size-4 shrink-0 touch-none opacity-80 max-[480px]:hidden"
      />
      <span class="min-w-0 flex-1 truncate font-medium">{{ group.name }}</span>
      <span
        class="shrink-0 text-xs tabular-nums group-hover:opacity-0 group-has-focus-visible:opacity-0"
        :class="menuOpen ? 'opacity-0' : 'opacity-75'"
        >{{ count }}</span
      >
    </button>
    <button
      type="button"
      class="absolute top-1.5 right-1 grid size-7 place-items-center rounded-md transition-opacity group-hover:opacity-100 group-has-focus-visible:opacity-100 hover:bg-current/10 focus-visible:outline-1"
      :class="{ 'opacity-0': !menuOpen }"
      :aria-label="t('archive.more')"
      aria-haspopup="menu"
      :aria-expanded="menuOpen"
      @click="emit('menu', $event)"
    >
      <MoreHorizontal class="size-4" />
    </button>
  </div>
</template>
