<script setup lang="ts">
import { computed } from 'vue'
import { History } from 'lucide-vue-next'
import { useRecentFurnitureStore } from '@/stores/recentFurnitureStore'
import { useGameDataStore } from '@/stores/gameDataStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useEditorItemAdd } from '@/composables/editor/useEditorItemAdd'
import { useI18n } from '@/composables/app/useI18n'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'

const recentStore = useRecentFurnitureStore()
const gameDataStore = useGameDataStore()
const settingsStore = useSettingsStore()
const { addFurnitureItem } = useEditorItemAdd()
const { t, locale } = useI18n()

const items = computed(() =>
  recentStore.recentIds.flatMap((id) => {
    const furniture = gameDataStore.getFurniture(id)
    return furniture
      ? [{ id, name: locale.value === 'zh' ? furniture.name_cn : furniture.name_en }]
      : []
  })
)
</script>

<template>
  <section
    v-show="settingsStore.settings.showRecentFurniture"
    :aria-label="t('recentFurniture.title')"
    class="pointer-events-auto flex max-h-[360px] min-h-0 w-20 flex-col overflow-hidden rounded-md border bg-background/90 shadow-xs backdrop-blur-sm select-none"
    @pointerdown.stop
    @pointermove.stop
    @pointerup.stop
    @click.stop
    @dblclick.stop
    @contextmenu.stop.prevent
    @wheel.stop
  >
    <h3 class="shrink-0 px-1 py-2 text-center text-xs font-medium">
      {{ t('recentFurniture.title') }}
    </h3>
    <ScrollArea
      class="min-h-0 [&_[data-slot=scroll-area-scrollbar]]:w-1.5 [&_[data-slot=scroll-area-viewport]]:overscroll-contain"
    >
      <div class="p-1">
        <TooltipProvider :delay-duration="400">
          <Tooltip v-if="!items.length">
            <TooltipTrigger as-child>
              <div
                role="img"
                :aria-label="t('recentFurniture.empty')"
                class="flex items-center justify-center py-2.5 text-muted-foreground/45"
              >
                <History class="h-5 w-5" aria-hidden="true" />
              </div>
            </TooltipTrigger>
            <TooltipContent side="left" class="pointer-events-none max-w-48 text-xs">
              {{ t('recentFurniture.empty') }}
            </TooltipContent>
          </Tooltip>
          <div v-else class="flex flex-col gap-1">
            <Tooltip v-for="item in items" :key="item.id">
              <TooltipTrigger as-child>
                <button
                  type="button"
                  class="flex w-full flex-col items-center gap-1 rounded p-1 transition-[background-color,scale] duration-150 hover:bg-primary/20 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none active:scale-95 active:bg-primary/20"
                  :aria-label="t('recentFurniture.add', { name: item.name })"
                  @click="addFurnitureItem(item.id)"
                >
                  <img
                    :src="gameDataStore.getIconUrl(item.id)"
                    alt=""
                    class="h-12 w-12 rounded bg-muted object-contain"
                    draggable="false"
                  />
                  <span class="w-full truncate text-center text-xs">{{ item.name }}</span>
                </button>
              </TooltipTrigger>
              <TooltipContent side="left" class="pointer-events-none text-xs">
                {{ item.name }}
              </TooltipContent>
            </Tooltip>
          </div>
        </TooltipProvider>
      </div>
    </ScrollArea>
  </section>
</template>
