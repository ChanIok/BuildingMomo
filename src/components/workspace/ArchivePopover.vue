<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { Archive, ArchiveRestore, Plus, Search, X } from 'lucide-vue-next'
import PinyinMatch from 'pinyin-match'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ScrollArea } from '@/components/ui/scroll-area'
import { useI18n } from '@/composables/app/useI18n'
import { useNotification } from '@/composables/app/useNotification'
import { useArchiveDrag } from '@/composables/panels/useArchiveDrag'
import { useCommandStore } from '@/stores/commandStore'
import { useEditorStore } from '@/stores/editorStore'
import { useTabStore } from '@/stores/tabStore'
import { ARCHIVE_DEFAULT_GROUP_ID, type ArchiveEntry, type ArchiveGroup } from '@/types/archive'
import ArchiveEntryRow from './ArchiveEntryRow.vue'
import ArchiveGroupRow from './ArchiveGroupRow.vue'
import ArchiveNameInput from './ArchiveNameInput.vue'
import ArchiveRowMenu from './ArchiveRowMenu.vue'

const open = defineModel<boolean>('open', { default: false })
const { fileOps } = useCommandStore()
const editorStore = useEditorStore()
const tabStore = useTabStore()
const notification = useNotification()
const { t } = useI18n()
const state = computed(() => fileOps.archiveState)
const groups = computed(() => state.value.index.groups)
const ready = computed(() => !state.value.isLoading && !state.value.loadError)
const canSave = computed(
  () => ready.value && tabStore.activeTab?.type === 'scheme' && !!editorStore.activeScheme
)
const panel = ref<HTMLElement>()
const ghost = ref<HTMLElement>()
const search = ref('')
const query = computed(() => search.value.trim().toLowerCase())
const searching = computed(() => !!query.value)
const drag = useArchiveDrag(panel, ghost, searching)
const { dragging } = drag
const timeFormat = new Intl.DateTimeFormat(undefined, {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

type Row = ArchiveGroup | ArchiveEntry
const editing = shallowRef<Row | 'new' | null>(null)
const menu = shallowRef<{
  item: Row
  reference: { getBoundingClientRect: () => DOMRect }
  context: boolean
} | null>(null)

// 索引已按组内 order 排序；按分组遍历，避免不同组的同序号条目穿插。
const byGroup = computed(() => {
  const buckets = new Map<string, { name: string; entries: ArchiveEntry[] }>()
  for (const group of groups.value) buckets.set(group.id, { name: group.name, entries: [] })
  for (const entry of state.value.index.entries) buckets.get(entry.groupId)?.entries.push(entry)
  return buckets
})
const selectedGroup = computed(() => byGroup.value.get(state.value.selectedGroupId))
const saveTarget = computed(() =>
  t('archive.saveTarget', { group: selectedGroup.value?.name ?? '' })
)
const entries = computed(() => {
  const text = query.value
  if (!text) return selectedGroup.value?.entries ?? []
  const matches: ArchiveEntry[] = []
  for (const bucket of byGroup.value.values()) {
    for (const entry of bucket.entries) {
      if (entry.name.toLowerCase().includes(text) || PinyinMatch.match(entry.name, text)) {
        matches.push(entry)
      }
    }
  }
  return matches
})

function resetInteraction() {
  menu.value = null
  editing.value = null
  drag.cancel()
}

watch(
  open,
  (visible) => {
    if (visible) {
      if (!state.value.hasLoaded && !state.value.loadError) fileOps.loadArchiveIndex()
    } else {
      resetInteraction()
      search.value = ''
    }
  },
  { immediate: true }
)

watch([query, () => state.value.selectedGroupId], () => {
  resetInteraction()
  panel.value
    ?.querySelector('[data-archive-list="entry"] [data-slot="scroll-area-viewport"]')
    ?.scrollTo(0, 0)
})

function handleEscape(event: KeyboardEvent) {
  if (event.isComposing) {
    event.preventDefault()
    return
  }
  if (dragging.value) drag.cancel()
  else if (editing.value) editing.value = null
  else if (search.value) search.value = ''
  else return
  event.preventDefault()
}
defineExpose({ handleEscape })

function selectGroup(groupId: string) {
  search.value = ''
  fileOps.setArchiveGroup(groupId)
}

function showMenu(event: MouseEvent, item: Row) {
  if (dragging.value || !ready.value) return
  const context = event.type === 'contextmenu'
  const button = event.currentTarget as HTMLElement
  const point = new DOMRect(event.clientX, event.clientY, 0, 0)
  menu.value = {
    item,
    context,
    reference: context ? { getBoundingClientRect: () => point } : button,
  }
}

async function submitName(name: string) {
  const item = editing.value
  if (!item) return
  let saved: boolean
  if (item === 'new') {
    saved = await fileOps.createArchiveGroup(name)
    if (saved) search.value = ''
  } else if ('groupId' in item) {
    saved = await fileOps.renameArchiveEntry(item.id, name)
  } else {
    saved = await fileOps.renameArchiveGroup(item.id, name)
  }
  if (saved && editing.value === item) editing.value = null
}

async function remove(item: Row) {
  if ('groupId' in item) return fileOps.deleteArchiveEntry(item.id)
  if (item.id === ARCHIVE_DEFAULT_GROUP_ID) return
  if (byGroup.value.get(item.id)?.entries.length) {
    const confirmed = await notification.confirm({
      title: t('archive.deleteGroupConfirm.title', { name: item.name }),
      description: t('archive.deleteGroupConfirm.description'),
      confirmText: t('common.delete'),
      cancelText: t('common.cancel'),
    })
    if (!confirmed) return
  }
  await fileOps.deleteArchiveGroup(item.id)
}

async function save() {
  if (!canSave.value || !editorStore.activeScheme) return
  await fileOps.archiveScheme(editorStore.activeScheme.id, state.value.selectedGroupId)
}

async function openEntry(id: string) {
  if (await fileOps.openArchiveEntry(id)) open.value = false
}

async function updateEntry(id: string) {
  const scheme = editorStore.activeScheme
  if (!canSave.value || !scheme) return
  const confirmed = await notification.confirm({
    title: t('archive.updateConfirm.title', { name: scheme.name.value }),
    description: t('archive.updateConfirm.description'),
    confirmText: t('archive.updateCurrent'),
    cancelText: t('common.cancel'),
  })
  if (confirmed) await fileOps.updateArchiveEntryFromScheme(id, scheme.id)
}
</script>

<template>
  <div
    ref="panel"
    class="archive grid h-[460px] max-h-[calc(var(--reka-popover-content-available-height)-2px)] grid-cols-[min(176px,30%)_minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] gap-2.5 p-2.5 select-none max-sm:gap-1.5 max-sm:p-1.5"
    :class="{ 'is-dragging': dragging }"
    v-on="drag.listeners"
  >
    <div class="col-start-2 row-start-1 flex min-w-0 items-center gap-2">
      <div class="relative min-w-0 flex-1">
        <Search
          class="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          v-model="search"
          size="xs"
          class="h-[34px] border-none bg-background pr-8 pl-8 shadow-none focus-visible:ring-1 dark:bg-background"
          :placeholder="t('archive.searchPlaceholder')"
          :aria-label="t('archive.searchPlaceholder')"
        />
        <button
          v-if="search"
          type="button"
          class="absolute top-1/2 right-1 grid size-6 -translate-y-1/2 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          :aria-label="t('archive.clearSearch')"
          @click="search = ''"
        >
          <X class="size-3.5" />
        </button>
      </div>
      <Button
        size="sm"
        class="h-[34px] text-xs"
        :disabled="!canSave"
        :title="saveTarget"
        :aria-label="saveTarget"
        @click="save"
      >
        <ArchiveRestore class="size-4 rotate-180" />
        <span class="max-[520px]:hidden">{{ t('archive.archiveToGroup') }}</span>
      </Button>
    </div>

    <div
      class="col-start-1 row-start-1 flex min-w-0 items-center gap-2 pr-1 pl-2.5 max-[480px]:gap-0 max-[480px]:px-0"
    >
      <Archive class="size-4 shrink-0 max-[480px]:hidden" />
      <span class="flex-1 truncate text-sm font-semibold">{{ t('archive.title') }}</span>
      <Button
        variant="ghost"
        size="icon"
        class="size-7 text-foreground/70 hover:bg-primary/10"
        :disabled="!ready"
        :aria-label="t('archive.newGroup')"
        :title="t('archive.newGroup')"
        @click="editing = 'new'"
      >
        <Plus class="size-4" />
      </Button>
    </div>

    <div class="flex min-h-0 min-w-0 flex-col">
      <ArchiveNameInput v-if="editing === 'new'" @confirm="submitName" @cancel="editing = null" />
      <ScrollArea
        data-archive-list="group"
        class="min-h-0 flex-1"
        :aria-label="t('archive.groupsTitle')"
        :inert="!ready"
      >
        <template v-for="group in groups" :key="group.id">
          <ArchiveNameInput
            v-if="editing === group"
            :name="group.name"
            @confirm="submitName"
            @cancel="editing = null"
          />
          <ArchiveGroupRow
            v-else
            v-bind="drag.rowAttrs(group)"
            :group="group"
            :count="byGroup.get(group.id)?.entries.length ?? 0"
            :selected="group.id === state.selectedGroupId"
            :menu-open="menu?.item === group"
            @activate="selectGroup(group.id)"
            @press="drag.start($event, group)"
            @menu="showMenu($event, group)"
          />
        </template>
      </ScrollArea>
    </div>

    <ScrollArea
      data-archive-list="entry"
      class="min-h-0 min-w-0 rounded-md bg-background p-1"
      :aria-label="t('archive.entriesTitle')"
    >
      <div
        v-if="!ready || !entries.length"
        class="flex h-full flex-col items-center justify-center gap-3 px-4 text-center text-sm text-muted-foreground"
      >
        <template v-if="state.isLoading">{{ t('archive.loading') }}</template>
        <template v-else-if="state.loadError">
          <span class="text-destructive">{{ t('archive.loadError') }}</span>
          <Button variant="outline" size="sm" @click="fileOps.loadArchiveIndex()">
            {{ t('archive.retryLoad') }}
          </Button>
        </template>
        <template v-else>
          <component :is="searching ? Search : Archive" class="size-7 opacity-60" />
          {{ t(searching ? 'archive.noResults' : 'archive.emptyGroup') }}
        </template>
      </div>
      <template v-else>
        <template v-for="entry in entries" :key="entry.id">
          <ArchiveNameInput
            v-if="editing === entry"
            :name="entry.name"
            class="h-[52px] px-2"
            @confirm="submitName"
            @cancel="editing = null"
          />
          <ArchiveEntryRow
            v-else
            v-bind="drag.rowAttrs(entry)"
            :entry="entry"
            :time="timeFormat.format(entry.updatedAt)"
            :group-name="searching ? byGroup.get(entry.groupId)?.name : undefined"
            :can-update="canSave"
            :menu-open="menu?.item === entry"
            @activate="openEntry(entry.id)"
            @press="drag.start($event, entry)"
            @menu="showMenu($event, entry)"
            @update="updateEntry(entry.id)"
          />
        </template>
      </template>
    </ScrollArea>

    <ArchiveRowMenu
      v-if="menu"
      v-bind="menu"
      :searching="searching"
      @close="menu = null"
      @open="openEntry"
      @rename="editing = $event"
      @remove="remove"
    />
    <Teleport to="body">
      <div
        v-show="dragging"
        ref="ghost"
        class="pointer-events-none fixed top-0 left-0 z-[100] max-w-64 truncate rounded-md border bg-popover px-3 py-2 text-sm font-medium text-popover-foreground shadow-md"
      >
        {{ dragging?.name }}
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.archive.is-dragging,
.archive.is-dragging :deep(button) {
  cursor: grabbing;
}

[data-dragging] {
  opacity: 0.35;
}

[data-drop='inside'] {
  color: var(--foreground);
}

[data-drop='inside'] :deep(button:first-child) {
  background: var(--background);
  box-shadow: inset 0 0 0 1.5px var(--primary);
}

[data-drop='before']::before,
[data-drop='after']::after {
  position: absolute;
  z-index: 1;
  inset-inline: 3px;
  height: 2px;
  content: '';
  background: var(--primary);
  border-radius: 2px;
  box-shadow: 0 0 0 1px var(--background);
}

[data-drop='before']::before {
  top: 0;
}

[data-drop='after']::after {
  bottom: 0;
}
</style>
