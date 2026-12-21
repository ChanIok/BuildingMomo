<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { Info, LocateFixed, X } from 'lucide-vue-next'
import { useCommandStore } from '@/stores/commandStore'
import { useEditorStore } from '@/stores/editorStore'
import { useGameDataStore } from '@/stores/gameDataStore'
import { useLoadingStore } from '@/stores/loadingStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useUIStore } from '@/stores/uiStore'
import { useEditorHistory } from '@/composables/editor/useEditorHistory'
import { useI18n } from '@/composables/app/useI18n'
import { furnitureRender } from '@/composables/renderer/furnitureRenderState'
import { selectRenderItems } from '@/composables/renderer/shared/renderItems'
import {
  LAMP_STATE_OVERRIDE_MODES,
  summarizeLampSelection,
  type LampCapableFurnitureLayer,
  type LampSelectionEntry,
} from '@/lib/scheme/lampState'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupButton } from '@/components/ui/radio-group'
import { ScrollArea, ScrollBar } from '@/components/ui/scroll-area'
import { Slider } from '@/components/ui/slider'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'

const isVisible = defineModel<boolean>('open', { default: false })

const commandStore = useCommandStore()
const editorStore = useEditorStore()
const gameDataStore = useGameDataStore()
const loadingStore = useLoadingStore()
const settingsStore = useSettingsStore()
const uiStore = useUIStore()
const { recordTransaction } = useEditorHistory()
const { t, locale } = useI18n()

const preparingRender = computed(
  () => loadingStore.isLoading && loadingStore.loadingType !== 'icon'
)

// ========== Section 1: 时间 (Time of Day) ==========

const todTime = computed(() => {
  const minute = settingsStore.settings.todMinute
  return `${Math.floor(minute / 60)
    .toString()
    .padStart(2, '0')}:${(minute % 60).toString().padStart(2, '0')}`
})

let todStepDirection = 0

function handleTodKeydown(event: KeyboardEvent) {
  todStepDirection = event.key === 'ArrowUp' ? 1 : event.key === 'ArrowDown' ? -1 : 0
}

function updateTodTime(event: Event) {
  const input = event.target as HTMLInputElement
  const direction = todStepDirection
  todStepDirection = 0
  const match = /^(\d{2}):(\d{2})$/.exec(input.value)
  if (!match) return
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour >= 24 || minute >= 60) return

  const previous = settingsStore.settings.todMinute
  const previousMinute = previous % 60
  const wrappedMinute =
    (direction === 1 && previousMinute === 59 && minute === 0) ||
    (direction === -1 && previousMinute === 0 && minute === 59)
  settingsStore.settings.todMinute =
    wrappedMinute && hour === Math.floor(previous / 60)
      ? (previous + direction + 1440) % 1440
      : hour * 60 + minute
  input.value = todTime.value
}

function updateTodMinuteFromSlider(value: number[] | undefined) {
  if (value?.[0] !== undefined) {
    settingsStore.settings.todMinute = value[0]
  }
}

const timePresets = [
  { label: 'sidebar.environment.presetSunrise', minute: 6 * 60 },
  { label: 'sidebar.environment.presetNoon', minute: 12 * 60 },
  { label: 'sidebar.environment.presetSunset', minute: 20 * 60 + 30 },
  { label: 'sidebar.environment.presetMidnight', minute: 0 },
] as const

function isPresetActive(presetMinute: number) {
  const current = settingsStore.settings.todMinute
  const diff = Math.abs(current - presetMinute)
  const circularDiff = Math.min(diff, 1440 - diff)
  return circularDiff < 30
}

// ========== Section 3: 灯具控制 ==========

const forceSceneScope = ref(false)

watch(
  () => [editorStore.activeSchemeId, editorStore.activeScheme?.selectedItemIds.value] as const,
  () => {
    forceSceneScope.value = false
  }
)

const selectedItems = computed(() => (isVisible.value ? editorStore.selectedItems : []))

const visibleSceneItems = computed(() => {
  if (!isVisible.value) return []
  const scheme = editorStore.activeScheme
  if (!scheme) return []
  return selectRenderItems(scheme.items.value, editorStore.renderItemIds ?? null)
})

function resolveLampSpec(assetId: number) {
  const layer = furnitureRender.value as LampCapableFurnitureLayer | null
  if (!layer || typeof layer.getLampSpec !== 'function') return null
  return layer.getLampSpec(assetId)
}

const selectedSummary = computed(() =>
  isVisible.value ? summarizeLampSelection(selectedItems.value, resolveLampSpec) : null
)

const usingSelectionScope = computed(() => Boolean(selectedSummary.value) && !forceSceneScope.value)

const sceneSummary = computed(() => {
  if (!isVisible.value || usingSelectionScope.value) return null
  const layer = furnitureRender.value as LampCapableFurnitureLayer | null
  if (!layer || typeof layer.getLampSpec !== 'function') return null
  return summarizeLampSelection(visibleSceneItems.value, resolveLampSpec)
})

const activeSummary = computed(() => {
  if (!isVisible.value) return null
  if (usingSelectionScope.value) return selectedSummary.value
  if (selectedItems.value.length === 0 || forceSceneScope.value) return sceneSummary.value
  return null
})

const showNoLampsInSelection = computed(
  () => selectedItems.value.length > 0 && !selectedSummary.value && !forceSceneScope.value
)

const editableEntries = computed(() => {
  const summary = activeSummary.value
  if (!summary) return []
  return summary.entries.filter((entry) => editorStore.isItemEditable(entry.item.internalId))
})

const isAllOn = computed(() => {
  const entries = editableEntries.value
  return entries.length > 0 && entries.every((entry) => entry.effectiveState > 0)
})

const hasEditableLamp = computed(() => editableEntries.value.length > 0)

function toggleAllLamps(nextOn: boolean) {
  const summary = activeSummary.value
  if (!summary) return
  const updates = new Map<string, number>()
  for (const entry of summary.entries) {
    if (!editorStore.isItemEditable(entry.item.internalId)) continue
    if (nextOn) {
      if (entry.effectiveState === 0) {
        updates.set(entry.item.internalId, 1)
      }
    } else {
      updates.set(entry.item.internalId, 0)
    }
  }
  if (updates.size === 0) return
  recordTransaction('item.lamp_state.set', () => {
    editorStore.setItemsLampState(updates)
  })
}

function toggleSingleLamp(entry: LampSelectionEntry, nextOn: boolean) {
  if (!editorStore.isItemEditable(entry.item.internalId)) return
  const nextState = nextOn ? 1 : 0
  recordTransaction('item.lamp_state.set', () => {
    editorStore.setItemsLampState(new Map([[entry.item.internalId, nextState]]))
  })
}

function toggleLampEffect(entry: LampSelectionEntry) {
  if (!editorStore.isItemEditable(entry.item.internalId)) return
  if (entry.spec.maxState < 2 || entry.effectiveState <= 0) return
  const nextState = entry.effectiveState === 2 ? 1 : 2
  recordTransaction('item.lamp_state.set', () => {
    editorStore.setItemsLampState(new Map([[entry.item.internalId, nextState]]))
  })
}

function focusLamp(internalId: string) {
  commandStore.focusItem(internalId)
}

function getLampDisplayName(gameId: number) {
  const furniture = gameDataStore.getFurniture(gameId)
  if (!furniture) return t('sidebar.itemDefaultName', { id: gameId })
  if (locale.value === 'zh') return furniture.name_cn
  return furniture.name_en || furniture.name_cn
}

function getLampIconUrl(gameId: number) {
  const furniture = gameDataStore.getFurniture(gameId)
  if (!furniture) return null
  return gameDataStore.getIconUrl(gameId)
}

function setHoveredLamp(gameId: number) {
  uiStore.setSidebarHoveredGameId(gameId)
}

function clearHoveredLamp() {
  if (uiStore.sidebarHoveredGameId !== null) {
    uiStore.setSidebarHoveredGameId(null)
  }
}

function handleIconError(event: Event) {
  ;(event.target as HTMLImageElement).style.display = 'none'
}

function close() {
  clearHoveredLamp()
  isVisible.value = false
}

watch(isVisible, (visible) => {
  if (!visible) clearHoveredLamp()
})

onBeforeUnmount(() => {
  clearHoveredLamp()
})
</script>

<template>
  <div
    v-if="isVisible"
    class="absolute top-4 left-4 z-50 flex max-h-[calc(100%-32px)] w-72 max-w-[calc(100%-2rem)] flex-col overflow-hidden rounded-md border border-border bg-background/90 shadow-2xl backdrop-blur-md"
    @pointerdown.stop
    @pointerup.stop
    @pointermove.stop
    @wheel.stop
    @dblclick.stop
    @contextmenu.stop
  >
    <!-- Header -->
    <div class="flex h-9 shrink-0 items-center justify-between border-b border-border/60 px-3">
      <h3 class="text-xs font-semibold text-foreground">{{ t('lightingPanel.title') }}</h3>
      <button
        type="button"
        class="-mr-1 flex size-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none"
        :aria-label="t('common.close')"
        @click="close"
      >
        <X class="size-3.5" />
      </button>
    </div>

    <!-- Section 1: 时间 -->
    <section class="flex shrink-0 flex-col gap-2 px-3 py-2.5">
      <div class="flex items-center justify-between gap-2">
        <Label for="lighting-panel-tod-time" class="text-xs text-foreground">
          {{ t('lightingPanel.time.label') }}
        </Label>
        <Input
          id="lighting-panel-tod-time"
          type="time"
          step="60"
          size="sm"
          class="h-6 w-15 justify-center bg-muted/35 px-1.5 text-center text-xs tabular-nums [&::-webkit-calendar-picker-indicator]:hidden [&::-webkit-datetime-edit]:mx-auto [&::-webkit-datetime-edit]:flex-none"
          :disabled="preparingRender"
          :model-value="todTime"
          @input="updateTodTime"
          @keydown="handleTodKeydown"
          @keyup="todStepDirection = 0"
          @blur="todStepDirection = 0"
        />
      </div>

      <Slider
        :model-value="[settingsStore.settings.todMinute]"
        :min="0"
        :max="1439"
        :step="1"
        variant="thin"
        class="w-full py-0.5"
        :aria-label="t('lightingPanel.time.label')"
        @update:model-value="updateTodMinuteFromSlider"
      />

      <div class="grid grid-cols-4 gap-0 rounded-md border border-input bg-muted/40 p-[1px]">
        <button
          v-for="preset in timePresets"
          :key="preset.minute"
          type="button"
          class="inline-flex h-6 items-center justify-center rounded-sm px-1 text-[11px] transition-colors"
          :class="
            isPresetActive(preset.minute)
              ? 'bg-background font-medium text-foreground shadow-sm'
              : 'text-muted-foreground hover:text-foreground'
          "
          @click="settingsStore.settings.todMinute = preset.minute"
        >
          {{ t(preset.label) }}
        </button>
      </div>
    </section>

    <!-- Section 2: 预览覆盖 -->
    <section
      class="flex shrink-0 items-center justify-between gap-2 border-y border-border/60 bg-muted/25 px-3 py-2"
    >
      <div class="flex items-center gap-1.5">
        <TooltipProvider>
          <Tooltip :delay-duration="200">
            <TooltipTrigger as-child>
              <button
                type="button"
                data-preview-override-help
                class="group -mx-1 inline-flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-xs font-medium text-foreground transition-colors hover:text-foreground/80 focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
              >
                <span>{{ t('lightingPanel.preview.label') }}</span>
                <Info
                  class="size-3.5 shrink-0 text-muted-foreground/75 transition-colors group-hover:text-foreground"
                />
              </button>
            </TooltipTrigger>
            <TooltipContent side="top" align="start" class="text-xs">
              {{ t('lightingPanel.preview.hint') }}
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
        <span
          v-if="uiStore.lampPreviewMode !== 'saved'"
          class="size-1.5 shrink-0 rounded-full bg-primary"
          :title="t('lightingPanel.preview.active')"
        />
      </div>
      <RadioGroup
        v-model="uiStore.lampPreviewMode"
        :aria-label="t('lightingPanel.preview.label')"
        orientation="horizontal"
        class="inline-flex shrink-0 gap-0 rounded-md border border-input bg-muted/40 p-[1px]"
      >
        <RadioGroupButton
          v-for="mode in LAMP_STATE_OVERRIDE_MODES"
          :key="mode"
          :value="mode"
          :disabled="preparingRender"
          :title="t(`lightingPanel.preview.options.${mode}`)"
        >
          {{ t(`lightingPanel.preview.short.${mode}`) }}
        </RadioGroupButton>
      </RadioGroup>
    </section>

    <!-- Section 3: 灯具列表 -->
    <section class="flex min-h-0 flex-1 flex-col pt-2 pb-1.5">
      <!-- 选区不含灯具 -->
      <div v-if="showNoLampsInSelection" class="px-3 py-1">
        <div
          class="flex flex-col items-center gap-1.5 rounded-md bg-muted/25 px-3 py-3 text-center"
        >
          <p class="text-xs text-muted-foreground">
            {{ t('lightingPanel.lamps.noneInSelection') }}
          </p>
          <Button
            v-if="sceneSummary && sceneSummary.lampCount > 0"
            type="button"
            variant="ghost"
            size="sm"
            class="h-6 px-2 text-xs"
            @click="forceSceneScope = true"
          >
            {{ t('lightingPanel.lamps.viewAllInScene', { count: sceneSummary.lampCount }) }}
          </Button>
        </div>
      </div>

      <!-- 场景无灯具 -->
      <div v-else-if="!activeSummary" class="px-3 py-1">
        <div
          class="flex items-center justify-center rounded-md bg-muted/25 px-3 py-3 text-center text-xs text-muted-foreground"
        >
          {{ t('lightingPanel.lamps.emptyScene') }}
        </div>
      </div>

      <!-- 灯具总控与逐灯列表 -->
      <template v-else>
        <div class="flex h-7 shrink-0 items-center justify-between gap-2 px-3">
          <div class="flex min-w-0 items-center gap-1.5">
            <span class="truncate text-xs font-medium text-foreground">
              {{
                t(
                  usingSelectionScope
                    ? 'lightingPanel.lamps.selectedScope'
                    : 'lightingPanel.lamps.sceneScope'
                )
              }}
            </span>
            <span class="text-xs text-muted-foreground tabular-nums">
              {{ activeSummary.lampCount }}
            </span>
            <span
              v-if="activeSummary.currentState === 'mixed'"
              class="rounded bg-muted px-1 py-0.5 text-[10px] leading-none text-muted-foreground"
            >
              {{ t('lightingPanel.lamps.mixed') }}
            </span>
          </div>

          <Switch
            :model-value="isAllOn"
            :disabled="!hasEditableLamp"
            :aria-label="t('lightingPanel.lamps.toggleAll')"
            @update:model-value="toggleAllLamps"
          />
        </div>

        <ScrollArea class="max-h-56">
          <div class="flex flex-col gap-0.5 px-3 pt-1 pb-1">
            <div
              v-for="entry in activeSummary.entries"
              :key="entry.item.internalId"
              class="-mx-1.5 flex h-8 items-center justify-between gap-2 rounded-md px-1.5 transition-colors hover:bg-muted/60"
              @mouseenter="setHoveredLamp(entry.item.gameId)"
              @mouseleave="clearHoveredLamp"
            >
              <div class="flex min-w-0 flex-1 items-center gap-2">
                <div
                  class="flex size-6 shrink-0 items-center justify-center overflow-hidden rounded bg-muted/50 p-0.5"
                >
                  <img
                    v-if="getLampIconUrl(entry.item.gameId)"
                    :src="getLampIconUrl(entry.item.gameId)!"
                    :alt="getLampDisplayName(entry.item.gameId)"
                    class="h-full w-full object-contain"
                    @error="handleIconError"
                  />
                  <span v-else class="text-[10px] text-muted-foreground">?</span>
                </div>
                <div class="flex min-w-0 flex-1 items-baseline gap-1">
                  <span class="truncate text-xs text-foreground">
                    {{ getLampDisplayName(entry.item.gameId) }}
                  </span>
                  <span class="shrink-0 text-[10px] text-muted-foreground/75 tabular-nums">
                    #{{ entry.item.instanceId }}
                  </span>
                </div>
              </div>

              <div class="flex shrink-0 items-center gap-1">
                <button
                  v-if="entry.spec.maxState >= 2 && entry.effectiveState > 0"
                  type="button"
                  class="h-5 rounded border px-1.5 text-[10px] leading-none font-medium transition-colors disabled:pointer-events-none disabled:opacity-40"
                  :class="
                    entry.effectiveState === 2
                      ? 'border-primary bg-primary/15 text-primary'
                      : 'border-border bg-background/60 text-muted-foreground hover:bg-accent hover:text-foreground'
                  "
                  :disabled="!editorStore.isItemEditable(entry.item.internalId)"
                  :aria-pressed="entry.effectiveState === 2"
                  @click="toggleLampEffect(entry)"
                >
                  {{ t('lightingPanel.lamps.effect') }}
                </button>

                <button
                  type="button"
                  class="flex size-6 items-center justify-center rounded text-muted-foreground/70 transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none"
                  :title="t('lightingPanel.lamps.focus')"
                  :aria-label="t('lightingPanel.lamps.focus')"
                  @click="focusLamp(entry.item.internalId)"
                >
                  <LocateFixed class="size-3.5" />
                </button>

                <Switch
                  :model-value="entry.effectiveState > 0"
                  :disabled="!editorStore.isItemEditable(entry.item.internalId)"
                  :aria-label="getLampDisplayName(entry.item.gameId)"
                  @update:model-value="(val) => toggleSingleLamp(entry, Boolean(val))"
                />
              </div>
            </div>
          </div>
          <ScrollBar orientation="vertical" class="!w-1.5" />
        </ScrollArea>
      </template>
    </section>
  </div>
</template>
