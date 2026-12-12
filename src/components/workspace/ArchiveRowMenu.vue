<script setup lang="ts">
import { computed } from 'vue'
import {
  ArrowUpToLine,
  ChevronDown,
  ChevronUp,
  FolderInput,
  FolderOpen,
  Pencil,
  Trash2,
} from 'lucide-vue-next'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu'
import { useCommandStore } from '@/stores/commandStore'
import { useI18n } from '@/composables/app/useI18n'
import { ARCHIVE_DEFAULT_GROUP_ID, type ArchiveEntry, type ArchiveGroup } from '@/types/archive'

const props = defineProps<{
  item: ArchiveGroup | ArchiveEntry
  reference: { getBoundingClientRect: () => DOMRect }
  context: boolean
  searching: boolean
}>()
const emit = defineEmits<{
  close: []
  open: [id: string]
  rename: [item: ArchiveGroup | ArchiveEntry]
  remove: [item: ArchiveGroup | ArchiveEntry]
}>()
const { t } = useI18n()
const { fileOps } = useCommandStore()
const groups = computed(() => fileOps.archiveState.index.groups)
const entry = computed(() => ('groupId' in props.item ? props.item : null))
const locked = computed(() => !entry.value && props.item.id === ARCHIVE_DEFAULT_GROUP_ID)
const siblings = computed(() =>
  entry.value ? fileOps.getArchiveEntries(entry.value.groupId) : groups.value
)
const index = computed(() => siblings.value.findIndex((item) => item.id === props.item.id))
const top = computed(() =>
  !entry.value && groups.value[0]?.id === ARCHIVE_DEFAULT_GROUP_ID ? 1 : 0
)
const targets = computed(() => groups.value.filter((group) => group.id !== entry.value?.groupId))

function move(direction: 'up' | 'down' | 'top') {
  if (entry.value) fileOps.moveArchiveEntry(props.item.id, direction)
  else fileOps.moveArchiveGroup(props.item.id, direction)
}
</script>

<template>
  <DropdownMenu :open="true" :modal="false" @update:open="!$event && emit('close')">
    <DropdownMenuContent
      :reference="reference"
      :align="context ? 'start' : 'end'"
      :side="context ? 'right' : 'bottom'"
      class="min-w-40"
    >
      <template v-if="entry">
        <DropdownMenuItem @select="emit('open', item.id)">
          <FolderOpen class="size-4" />{{ t('archive.open') }}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
      </template>
      <template v-if="!entry || !searching">
        <DropdownMenuItem :disabled="index <= top" @select="move('top')">
          <ArrowUpToLine class="size-4" />{{ t('archive.moveToTop') }}
        </DropdownMenuItem>
        <DropdownMenuItem :disabled="index === 0" @select="move('up')">
          <ChevronUp class="size-4" />{{ t('archive.moveUp') }}
        </DropdownMenuItem>
        <DropdownMenuItem :disabled="index === siblings.length - 1" @select="move('down')">
          <ChevronDown class="size-4" />{{ t('archive.moveDown') }}
        </DropdownMenuItem>
      </template>
      <DropdownMenuSub v-if="entry">
        <DropdownMenuSubTrigger :disabled="!targets.length">
          <FolderInput class="mr-2 size-4" />{{ t('archive.moveToGroup') }}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent class="max-h-72 w-44 overflow-y-auto">
          <DropdownMenuItem
            v-for="group in targets"
            :key="group.id"
            @select="fileOps.moveArchiveEntryToGroup(item.id, group.id)"
          >
            <span class="truncate">{{ group.name }}</span>
          </DropdownMenuItem>
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      <DropdownMenuSeparator />
      <DropdownMenuItem :disabled="locked" @select="emit('rename', item)">
        <Pencil class="size-4" />{{ t('common.rename') }}
      </DropdownMenuItem>
      <DropdownMenuItem :disabled="locked" variant="destructive" @select="emit('remove', item)">
        <Trash2 class="size-4" />{{ t('common.delete') }}
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
</template>
