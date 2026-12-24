<script setup lang="ts">
import { computed, ref, shallowRef, watch, onMounted, onUnmounted } from 'vue'
import type { ModelAssetProfile } from '@nuan5-pro/render/furniture'
import {
  AI_OFFSCREEN_POOL_LIMIT_MAX,
  AI_OFFSCREEN_POOL_LIMIT_MIN,
  ANTI_ALIASING_MODES,
  HOME_DOCK_THEMES,
  HOME_DOCK_ZONES,
  HOME_GRASS_DISTANCES,
  LOCAL_LIGHTING_TIERS,
  MATERIAL_ASSET_PROFILES,
  RENDER_BACKENDS,
  RENDER_QUALITY_OPTIONS,
  SHADOW_QUALITY_MODES,
  isHomeDockTheme,
  isLocalLightingTier,
  isRenderQuality,
  isShadowQualityMode,
  isWebGpuSupported,
  useSettingsStore,
  type HomeDockSettingKey,
  type HomeDockTheme,
  type MaterialAssetProfile,
  type RenderQuality,
  type ShadowQualityMode,
} from '@/stores/settingsStore'
import { useEditorStore } from '@/stores/editorStore'
import { useGameDataStore } from '@/stores/gameDataStore'
import { useLoadingStore } from '@/stores/loadingStore'
import { useI18n } from '@/composables/app/useI18n'
import { useNotification } from '@/composables/app/useNotification'
import {
  furnitureRender,
  offscreenRenderPoolCount,
  releaseOffscreenRenderCache,
} from '@/composables/renderer/furnitureRenderState'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Slider } from '@/components/ui/slider'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { RadioGroup, RadioGroupButton } from '@/components/ui/radio-group'
import { ScrollArea, ScrollBar } from '@/components/ui/scroll-area'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { ChevronDown, ChevronRight, CircleAlert } from 'lucide-vue-next'

const settingsStore = useSettingsStore()
const editorStore = useEditorStore()
const gameDataStore = useGameDataStore()
const loadingStore = useLoadingStore()
const preparingEnvironment = computed(
  () => loadingStore.isLoading && loadingStore.loadingType === 'environment'
)
const preparingRender = computed(
  () => loadingStore.isLoading && loadingStore.loadingType !== 'icon'
)
const { t } = useI18n()
const notification = useNotification()
const resourceStats = shallowRef({ materials: 0, models: 0, shaders: 0, canClearCache: false })

const webGpuSupported = isWebGpuSupported()
const activeRenderBackend = computed(() => settingsStore.activeRenderBackend)

// 4 个可折叠分区：高频场景与画质默认展开，低频引擎与缓存默认收起
const sceneExpanded = ref(true)
const graphicsExpanded = ref(true)
const helpersExpanded = ref(true)
const advancedExpanded = ref(false)

function refreshResourceStats() {
  resourceStats.value = furnitureRender.value?.getResourceStats() ?? {
    materials: 0,
    models: 0,
    shaders: 0,
    canClearCache: false,
  }
}

function clearRenderCache() {
  if (preparingRender.value || !furnitureRender.value) return
  furnitureRender.value.clearUnused()
  refreshResourceStats()
}

function updateOffscreenPoolLimit(value: number[] | undefined) {
  if (value?.[0] !== undefined) {
    settingsStore.settings.aiOffscreenPoolLimit = value[0]
  }
}

function handleReleaseOffscreenCache() {
  if (preparingRender.value) return
  releaseOffscreenRenderCache()
  refreshResourceStats()
  notification.success(t('settings.offscreenCache.released'))
}

watch(
  [
    furnitureRender,
    advancedExpanded,
    () => editorStore.activeSchemeId,
    () => editorStore.sceneVersion,
    () => loadingStore.isLoading,
  ],
  refreshResourceStats,
  { immediate: true }
)
let resourceStatsTimer: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  refreshResourceStats()
  resourceStatsTimer = setInterval(refreshResourceStats, 1000)
})
onUnmounted(() => clearInterval(resourceStatsTimer))

const resourceDetailRows = computed(() => [
  { labelKey: 'settings.resources.materials', value: resourceStats.value.materials },
  { labelKey: 'settings.resources.models', value: resourceStats.value.models },
  { labelKey: 'settings.resources.shaders', value: resourceStats.value.shaders },
])

const modelQualityOptions = ['lite', 'full'] as const

function handleSelectRenderQuality(value: unknown) {
  if (!isRenderQuality(value)) return
  settingsStore.applyRenderQualityPreset(value)
}

function formatRenderQualityLabel(quality: RenderQuality): string {
  const base = t(`settings.renderQuality.${quality}`)
  if (settingsStore.settings.renderQuality === quality && settingsStore.isRenderQualityCustomized) {
    return `${base} *`
  }
  return base
}

function assetQualityKey(
  quality: MaterialAssetProfile | ModelAssetProfile
): 'lowVram' | 'low' | 'medium' {
  if (quality === 'low') return 'lowVram'
  return quality === 'lite' ? 'low' : 'medium'
}

const renderBackendFallbackHint = computed(() => {
  if (!webGpuSupported && settingsStore.settings.renderBackend === 'webgpu') {
    return t('settings.renderBackend.hint.unsupported')
  }
  if (settingsStore.settings.renderBackend === 'webgpu' && activeRenderBackend.value === 'webgl2') {
    return t('settings.renderBackend.hint.fallback')
  }
  return ''
})

const shadowMode = computed<ShadowQualityMode>({
  get: () => {
    if (!settingsStore.settings.shadowsEnabled) return 'off'
    if (activeRenderBackend.value !== 'webgpu') return 'standard'
    return settingsStore.settings.shadowDistance
  },
  set: (value: ShadowQualityMode) => {
    if (!isShadowQualityMode(value)) return
    if (value === 'off') {
      settingsStore.settings.shadowsEnabled = false
      return
    }
    settingsStore.settings.shadowsEnabled = true
    if (activeRenderBackend.value === 'webgpu') {
      settingsStore.settings.shadowDistance = value
    }
  },
})

function isShadowOptionDisabled(mode: ShadowQualityMode): boolean {
  if (preparingRender.value) return true
  if (activeRenderBackend.value === 'webgpu') return false
  return mode === 'far' || mode === 'ultra'
}

function getShadowOptionTitle(mode: ShadowQualityMode): string {
  if (activeRenderBackend.value !== 'webgpu' && (mode === 'far' || mode === 'ultra')) {
    return t('settings.shadowDistance.webglHint')
  }
  return t(`settings.shadowDistance.options.${mode}`)
}

function updateRenderResolution(value: number[] | undefined) {
  if (value?.[0] !== undefined) settingsStore.settings.renderResolution = value[0]
}

const fpsOptions = [30, 60, 120, 240, 0] as const
const backgroundOptions = computed<readonly string[]>(() =>
  settingsStore.canUseExperimentalFeatures ? ['off', 'simple', 'real'] : ['off', 'simple']
)
const backgroundMode = computed({
  get: () => {
    if (!settingsStore.settings.showBackground) return 'off'
    return settingsStore.settings.homeTerrainEnabled ? 'real' : 'simple'
  },
  set: (value: string) => {
    if (value !== 'off' && value !== 'simple' && value !== 'real') return
    settingsStore.settings.showBackground = value !== 'off'
    settingsStore.settings.homeTerrainEnabled = value === 'real'
  },
})

const dockPresetMode = computed<HomeDockTheme | ''>(() => {
  const first = settingsStore.settings[HOME_DOCK_ZONES[0]!.settingKey]
  const allSame = HOME_DOCK_ZONES.every(
    ({ settingKey }) => settingsStore.settings[settingKey] === first
  )
  return allSame ? first : ''
})
const isHomeDecorMixed = computed(() => dockPresetMode.value === '')
const dockPartsExpanded = ref(isHomeDecorMixed.value)

function applyDockPreset(value: unknown) {
  if (!isHomeDockTheme(value)) return
  for (const { settingKey } of HOME_DOCK_ZONES) {
    settingsStore.settings[settingKey] = value
  }
}

function applyDockZone(settingKey: HomeDockSettingKey, value: unknown) {
  if (!isHomeDockTheme(value)) return
  settingsStore.settings[settingKey] = value
}

const useHomeLighting = computed({
  get: () => settingsStore.settings.lightingMode === 'home',
  set: (value: boolean) => {
    settingsStore.settings.lightingMode = value ? 'home' : 'studio'
  },
})

function applyFurnitureLighting(value: unknown) {
  if (!useHomeLighting.value || !isLocalLightingTier(value)) return
  settingsStore.settings.furnitureLighting = value
}

function updateThreeSymbolScale(value: number[] | undefined) {
  if (value) settingsStore.settings.threeSymbolScale = value[0]!
}
</script>

<template>
  <div class="flex h-full flex-col overflow-hidden p-3 pr-0">
    <ScrollArea class="h-full">
      <div class="flex flex-col gap-2.5 pr-3">
        <!-- 1. 场景与光照（高频优先，默认展开） -->
        <section class="flex flex-col">
          <button
            type="button"
            class="flex w-full items-center justify-between gap-2 rounded-md py-1 text-left transition-colors hover:text-foreground/80 focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
            :aria-expanded="sceneExpanded"
            aria-controls="display-section-scene"
            @click="sceneExpanded = !sceneExpanded"
          >
            <span class="flex items-center gap-1 text-xs font-semibold">
              <ChevronRight
                class="size-3.5 shrink-0 text-muted-foreground transition-transform"
                :class="sceneExpanded ? 'rotate-90' : ''"
              />
              {{
                t(
                  settingsStore.canUseExperimentalFeatures
                    ? 'sidebar.environment.label'
                    : 'sidebar.environment.scene'
                )
              }}
            </span>
            <span
              v-if="!sceneExpanded"
              class="rounded bg-muted px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground"
            >
              {{ t(`settings.background.${backgroundMode}`) }}
            </span>
          </button>

          <div
            id="display-section-scene"
            v-show="sceneExpanded"
            class="flex flex-col gap-2.5 pt-2 pb-1"
          >
            <div class="flex items-center justify-between gap-2">
              <Label class="shrink-0 text-xs">{{ t('settings.background.label') }}</Label>
              <RadioGroup
                v-model="backgroundMode"
                :aria-label="t('settings.background.label')"
                orientation="horizontal"
                class="inline-flex shrink-0 gap-0 rounded-md border border-input bg-muted/40 p-[1px]"
              >
                <RadioGroupButton
                  v-for="option in backgroundOptions"
                  :key="option"
                  :value="option"
                  :disabled="preparingEnvironment"
                >
                  {{ t(`settings.background.${option}`) }}
                </RadioGroupButton>
              </RadioGroup>
            </div>

            <div
              v-if="settingsStore.canUseExperimentalFeatures && backgroundMode === 'real'"
              class="flex flex-col gap-1.5"
            >
              <div class="flex items-center justify-between gap-1.5">
                <Label class="shrink-0 text-xs">{{ t('settings.homeDecor.label') }}</Label>
                <div class="flex shrink-0 items-center gap-1">
                  <RadioGroup
                    :model-value="dockPresetMode"
                    :aria-label="t('settings.homeDecor.label')"
                    orientation="horizontal"
                    class="inline-flex shrink-0 gap-0 rounded-md border border-input bg-muted/40 p-[1px]"
                    @update:model-value="applyDockPreset"
                  >
                    <RadioGroupButton
                      v-for="theme in HOME_DOCK_THEMES"
                      :key="theme"
                      :value="theme"
                      :disabled="preparingEnvironment"
                      :title="t(`settings.homeDecor.themes.${theme}`)"
                    >
                      {{ t(`settings.homeDecor.themesShort.${theme}`) }}
                    </RadioGroupButton>
                  </RadioGroup>
                  <button
                    type="button"
                    class="inline-flex h-[26px] w-6 shrink-0 items-center justify-center rounded-md border transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
                    :class="
                      isHomeDecorMixed
                        ? 'border-primary/50 bg-primary/15 text-primary hover:bg-primary/20 hover:text-primary'
                        : dockPartsExpanded
                          ? 'border-input bg-background text-foreground shadow-xs'
                          : 'border-input bg-muted/40 text-muted-foreground'
                    "
                    :title="
                      isHomeDecorMixed
                        ? `${t('settings.homeDecor.mixed')} · ${t('settings.homeDecor.customize')}`
                        : t('settings.homeDecor.customize')
                    "
                    :aria-label="t('settings.homeDecor.customize')"
                    :aria-expanded="dockPartsExpanded"
                    @click="dockPartsExpanded = !dockPartsExpanded"
                  >
                    <ChevronDown
                      class="size-3 transition-transform"
                      :class="dockPartsExpanded ? 'rotate-180' : ''"
                    />
                  </button>
                </div>
              </div>

              <div
                v-if="dockPartsExpanded"
                class="flex flex-col gap-1.5 rounded-md border border-sidebar-border/70 bg-muted/20 p-2"
              >
                <div
                  v-for="zone in HOME_DOCK_ZONES"
                  :key="zone.id"
                  class="flex items-center justify-between gap-2"
                >
                  <Label class="shrink-0 text-[11px] text-muted-foreground">
                    {{ t(`settings.homeDecor.zones.${zone.id}`) }}
                  </Label>
                  <RadioGroup
                    :model-value="settingsStore.settings[zone.settingKey]"
                    :aria-label="t(`settings.homeDecor.zones.${zone.id}`)"
                    orientation="horizontal"
                    class="inline-flex shrink-0 gap-0 rounded-md border border-input bg-muted/40 p-[1px]"
                    @update:model-value="applyDockZone(zone.settingKey, $event)"
                  >
                    <RadioGroupButton
                      v-for="theme in HOME_DOCK_THEMES"
                      :key="theme"
                      :value="theme"
                      :disabled="preparingEnvironment"
                      :title="t(`settings.homeDecor.themes.${theme}`)"
                      class="h-5 min-w-6 px-1 text-[10px]"
                    >
                      {{ t(`settings.homeDecor.themesShort.${theme}`) }}
                    </RadioGroupButton>
                  </RadioGroup>
                </div>
              </div>
            </div>

            <div
              v-if="settingsStore.canUseExperimentalFeatures && backgroundMode === 'real'"
              class="flex items-center justify-between gap-2"
            >
              <Label class="shrink-0 text-xs">{{ t('settings.homeGrassDistance.label') }}</Label>
              <RadioGroup
                v-model="settingsStore.settings.homeGrassDistance"
                :aria-label="t('settings.homeGrassDistance.label')"
                orientation="horizontal"
                class="inline-flex shrink-0 gap-0 rounded-md border border-input bg-muted/40 p-[1px]"
              >
                <RadioGroupButton
                  v-for="tier in HOME_GRASS_DISTANCES"
                  :key="tier"
                  :value="tier"
                  :disabled="preparingEnvironment || activeRenderBackend !== 'webgpu'"
                  :title="
                    activeRenderBackend !== 'webgpu'
                      ? t('settings.homeGrassDistance.webglHint')
                      : t(`settings.homeGrassDistance.options.${tier}`)
                  "
                >
                  {{ t(`settings.homeGrassDistance.short.${tier}`) }}
                </RadioGroupButton>
              </RadioGroup>
            </div>

            <div
              v-if="settingsStore.canUseExperimentalFeatures"
              class="flex items-center justify-between gap-2"
            >
              <Tooltip :delay-duration="300">
                <TooltipTrigger as-child>
                  <Label for="home-lighting" class="cursor-default text-xs">
                    {{ t('sidebar.environment.home') }}
                  </Label>
                </TooltipTrigger>
                <TooltipContent side="left" variant="light" class="max-w-56 text-xs">
                  {{ t('sidebar.environment.homeHint') }}
                </TooltipContent>
              </Tooltip>
              <Switch id="home-lighting" v-model="useHomeLighting" :disabled="preparingRender" />
            </div>

            <div class="flex items-center justify-between gap-2">
              <Label for="scene-grid" class="text-xs">{{ t('sidebar.environment.grid') }}</Label>
              <Switch id="scene-grid" v-model="settingsStore.settings.showGrid" />
            </div>
          </div>
        </section>

        <!-- 2. 画面质量（画质预设 + 核心图形项，默认展开） -->
        <template v-if="settingsStore.canUseExperimentalFeatures">
          <div class="border-t border-sidebar-border/80"></div>

          <section class="flex flex-col">
            <button
              type="button"
              class="flex w-full items-center justify-between gap-2 rounded-md py-1 text-left transition-colors hover:text-foreground/80 focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
              :aria-expanded="graphicsExpanded"
              aria-controls="display-section-graphics"
              @click="graphicsExpanded = !graphicsExpanded"
            >
              <span class="flex items-center gap-1 text-xs font-semibold">
                <ChevronRight
                  class="size-3.5 shrink-0 text-muted-foreground transition-transform"
                  :class="graphicsExpanded ? 'rotate-90' : ''"
                />
                {{ t('sidebar.display.graphics') }}
              </span>
              <span
                v-if="!graphicsExpanded"
                class="rounded bg-muted px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground"
              >
                {{ formatRenderQualityLabel(settingsStore.settings.renderQuality) }}
              </span>
            </button>

            <div
              id="display-section-graphics"
              v-show="graphicsExpanded"
              class="flex flex-col gap-2.5 pt-2 pb-1"
            >
              <div class="flex items-center justify-between gap-2">
                <Label class="shrink-0 text-xs">{{ t('settings.renderQuality.label') }}</Label>
                <RadioGroup
                  :model-value="settingsStore.settings.renderQuality"
                  :aria-label="t('settings.renderQuality.label')"
                  orientation="horizontal"
                  class="inline-flex shrink-0 gap-0 rounded-md border border-input bg-muted/40 p-[1px]"
                  @update:model-value="handleSelectRenderQuality"
                >
                  <RadioGroupButton
                    v-for="quality in RENDER_QUALITY_OPTIONS"
                    :key="quality"
                    :value="quality"
                    :disabled="preparingRender"
                    @click="handleSelectRenderQuality(quality)"
                  >
                    {{ formatRenderQualityLabel(quality) }}
                  </RadioGroupButton>
                </RadioGroup>
              </div>

              <div class="flex items-center justify-between gap-2">
                <Label class="shrink-0 text-xs">{{ t('settings.modelAssets.label') }}</Label>
                <RadioGroup
                  v-model="settingsStore.settings.materialAssetProfile"
                  :aria-label="t('settings.modelAssets.label')"
                  orientation="horizontal"
                  class="inline-flex shrink-0 gap-0 rounded-md border border-input bg-muted/40 p-[1px]"
                >
                  <RadioGroupButton
                    v-for="quality in MATERIAL_ASSET_PROFILES"
                    :key="quality"
                    :value="quality"
                    :disabled="
                      preparingEnvironment ||
                      !gameDataStore.availableMaterialProfiles.includes(quality)
                    "
                    :title="t(`settings.quality.${assetQualityKey(quality)}`)"
                  >
                    {{ t(`settings.quality.short.${assetQualityKey(quality)}`) }}
                  </RadioGroupButton>
                </RadioGroup>
              </div>

              <div class="flex items-center justify-between gap-2">
                <Label class="shrink-0 text-xs">{{ t('settings.modelGeometry.label') }}</Label>
                <RadioGroup
                  v-model="settingsStore.settings.modelAssetProfile"
                  :aria-label="t('settings.modelGeometry.label')"
                  orientation="horizontal"
                  class="inline-flex shrink-0 gap-0 rounded-md border border-input bg-muted/40 p-[1px]"
                >
                  <RadioGroupButton
                    v-for="quality in modelQualityOptions"
                    :key="quality"
                    :value="quality"
                    :disabled="
                      preparingEnvironment ||
                      !gameDataStore.availableModelProfiles.includes(quality)
                    "
                    :title="t(`settings.quality.${assetQualityKey(quality)}`)"
                  >
                    {{ t(`settings.quality.short.${assetQualityKey(quality)}`) }}
                  </RadioGroupButton>
                </RadioGroup>
              </div>

              <div class="flex items-center justify-between gap-2">
                <Label class="shrink-0 text-xs">{{ t('settings.shadows') }}</Label>
                <RadioGroup
                  v-model="shadowMode"
                  :aria-label="t('settings.shadows')"
                  orientation="horizontal"
                  class="inline-flex shrink-0 gap-0 rounded-md border border-input bg-muted/40 p-[1px]"
                >
                  <RadioGroupButton
                    v-for="mode in SHADOW_QUALITY_MODES"
                    :key="mode"
                    :value="mode"
                    :disabled="isShadowOptionDisabled(mode)"
                    :title="getShadowOptionTitle(mode)"
                  >
                    {{ t(`settings.shadowDistance.short.${mode}`) }}
                  </RadioGroupButton>
                </RadioGroup>
              </div>

              <div class="flex items-center justify-between gap-2">
                <Label class="shrink-0 text-xs">{{ t('settings.furnitureLighting.label') }}</Label>
                <RadioGroup
                  :model-value="useHomeLighting ? settingsStore.settings.furnitureLighting : 'off'"
                  :aria-label="t('settings.furnitureLighting.label')"
                  orientation="horizontal"
                  class="inline-flex shrink-0 gap-0 rounded-md border border-input bg-muted/40 p-[1px]"
                  @update:model-value="applyFurnitureLighting"
                >
                  <RadioGroupButton
                    v-for="tier in LOCAL_LIGHTING_TIERS"
                    :key="tier"
                    :value="tier"
                    :disabled="
                      preparingRender || activeRenderBackend !== 'webgpu' || !useHomeLighting
                    "
                    :title="
                      !useHomeLighting
                        ? t('settings.furnitureLighting.homeLightingHint')
                        : activeRenderBackend !== 'webgpu'
                          ? t('settings.furnitureLighting.webglHint')
                          : t(`settings.furnitureLighting.options.${tier}`)
                    "
                  >
                    {{ t(`settings.furnitureLighting.short.${tier}`) }}
                  </RadioGroupButton>
                </RadioGroup>
              </div>

              <div class="flex items-center justify-between gap-2">
                <Label class="shrink-0 text-xs">{{ t('settings.antiAliasing.label') }}</Label>
                <RadioGroup
                  v-model="settingsStore.settings.antiAliasing"
                  :aria-label="t('settings.antiAliasing.label')"
                  orientation="horizontal"
                  class="inline-flex shrink-0 gap-0 rounded-md border border-input bg-muted/40 p-[1px]"
                >
                  <RadioGroupButton
                    v-for="mode in ANTI_ALIASING_MODES"
                    :key="mode"
                    :value="mode"
                    :disabled="preparingRender || activeRenderBackend !== 'webgpu'"
                    :title="
                      activeRenderBackend !== 'webgpu'
                        ? t('settings.antiAliasing.webglHint')
                        : t(`settings.antiAliasing.options.${mode}`)
                    "
                  >
                    {{ t(`settings.antiAliasing.short.${mode}`) }}
                  </RadioGroupButton>
                </RadioGroup>
              </div>

              <div class="flex flex-col gap-1.5">
                <div class="flex items-center justify-between gap-2">
                  <Label for="render-resolution" class="text-xs">
                    {{ t('settings.renderResolution.label') }}
                  </Label>
                  <span
                    id="render-resolution-value"
                    class="shrink-0 text-xs text-muted-foreground tabular-nums"
                  >
                    {{ settingsStore.settings.renderResolution }}%
                  </span>
                </div>
                <Slider
                  id="render-resolution"
                  :model-value="[settingsStore.settings.renderResolution]"
                  @update:model-value="updateRenderResolution"
                  :min="50"
                  :max="100"
                  :step="1"
                  variant="thin"
                  class="w-full"
                  :aria-label="t('settings.renderResolution.label')"
                />
              </div>
            </div>
          </section>
        </template>

        <div class="border-t border-sidebar-border/80"></div>

        <!-- 3. 显示辅助（编辑辅助叠加层，默认展开） -->
        <section class="flex flex-col">
          <button
            type="button"
            class="flex w-full items-center justify-between gap-2 rounded-md py-1 text-left transition-colors hover:text-foreground/80 focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
            :aria-expanded="helpersExpanded"
            aria-controls="display-section-helpers"
            @click="helpersExpanded = !helpersExpanded"
          >
            <span class="flex items-center gap-1 text-xs font-semibold">
              <ChevronRight
                class="size-3.5 shrink-0 text-muted-foreground transition-transform"
                :class="helpersExpanded ? 'rotate-90' : ''"
              />
              {{ t('sidebar.display.helpers') }}
            </span>
          </button>

          <div
            id="display-section-helpers"
            v-show="helpersExpanded"
            class="flex flex-col gap-2.5 pt-2 pb-1"
          >
            <div class="flex items-center justify-between gap-2">
              <Tooltip :delay-duration="300">
                <TooltipTrigger as-child>
                  <Label for="furniture-tooltip" class="cursor-default text-xs">
                    {{ t('settings.furnitureTooltip.label') }}
                  </Label>
                </TooltipTrigger>
                <TooltipContent side="left" variant="light" class="max-w-56 text-xs">
                  {{ t('settings.furnitureTooltip.hint') }}
                </TooltipContent>
              </Tooltip>
              <Switch
                id="furniture-tooltip"
                v-model="settingsStore.settings.showFurnitureTooltip"
              />
            </div>

            <div
              v-if="settingsStore.canUseExperimentalFeatures"
              class="flex items-center justify-between gap-2"
            >
              <Tooltip :delay-duration="300">
                <TooltipTrigger as-child>
                  <Label for="model-group-color" class="cursor-default text-xs">
                    {{ t('settings.modelGroupColor.label') }}
                  </Label>
                </TooltipTrigger>
                <TooltipContent side="left" variant="light" class="max-w-56 text-xs">
                  {{ t('settings.modelGroupColor.hint') }}
                </TooltipContent>
              </Tooltip>
              <Switch id="model-group-color" v-model="settingsStore.settings.modelGroupColorTint" />
            </div>

            <div class="flex flex-col gap-1.5">
              <div class="flex items-center justify-between gap-2">
                <Tooltip :delay-duration="300">
                  <TooltipTrigger as-child>
                    <Label class="cursor-default text-xs">{{
                      t('sidebar.display.iconSize')
                    }}</Label>
                  </TooltipTrigger>
                  <TooltipContent side="left" variant="light" class="max-w-56 text-xs">
                    {{ t('editor.sizeControl.shortcut') }}
                  </TooltipContent>
                </Tooltip>
                <span class="text-xs text-muted-foreground tabular-nums">
                  {{ Math.round(settingsStore.settings.threeSymbolScale * 100) }}%
                </span>
              </div>
              <Slider
                :model-value="[settingsStore.settings.threeSymbolScale]"
                @update:model-value="updateThreeSymbolScale"
                :min="0.1"
                :max="3"
                :step="0.1"
                variant="thin"
                :aria-label="t('sidebar.display.iconSize')"
              />
            </div>
          </div>
        </section>

        <div class="border-t border-sidebar-border/80"></div>

        <!-- 4. 性能与缓存（渲染后端、帧率调度、资源与离屏缓存，默认收起） -->
        <section class="flex flex-col">
          <button
            type="button"
            class="flex w-full items-center justify-between gap-2 rounded-md py-1 text-left transition-colors hover:text-foreground/80 focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
            :aria-expanded="advancedExpanded"
            aria-controls="display-section-advanced"
            @click="advancedExpanded = !advancedExpanded"
          >
            <span class="flex items-center gap-1 text-xs font-semibold">
              <ChevronRight
                class="size-3.5 shrink-0 text-muted-foreground transition-transform"
                :class="advancedExpanded ? 'rotate-90' : ''"
              />
              {{ t('sidebar.display.advanced') }}
            </span>
            <span
              v-if="settingsStore.canUseExperimentalFeatures"
              class="rounded px-1.5 py-0.5 text-[10px] leading-none font-medium"
              :class="
                activeRenderBackend === 'webgpu'
                  ? 'bg-primary/10 text-primary'
                  : 'bg-muted text-muted-foreground'
              "
            >
              {{ t(`settings.renderBackend.active.${activeRenderBackend}`) }}
            </span>
          </button>

          <div
            id="display-section-advanced"
            v-show="advancedExpanded"
            class="flex flex-col gap-2.5 pt-2 pb-1"
          >
            <div v-if="settingsStore.canUseExperimentalFeatures" class="flex flex-col gap-1">
              <div class="flex items-center justify-between gap-2">
                <Label class="shrink-0 text-xs">{{ t('settings.renderBackend.label') }}</Label>
                <RadioGroup
                  v-model="settingsStore.settings.renderBackend"
                  :aria-label="t('settings.renderBackend.label')"
                  orientation="horizontal"
                  class="inline-flex shrink-0 gap-0 rounded-md border border-input bg-muted/40 p-[1px]"
                >
                  <RadioGroupButton
                    v-for="backend in RENDER_BACKENDS"
                    :key="backend"
                    :value="backend"
                    :disabled="preparingRender || (backend === 'webgpu' && !webGpuSupported)"
                    :title="
                      backend === 'webgpu' && !webGpuSupported
                        ? t('settings.renderBackend.hint.unsupported')
                        : t(`settings.renderBackend.options.${backend}`)
                    "
                  >
                    {{ t(`settings.renderBackend.short.${backend}`) }}
                  </RadioGroupButton>
                </RadioGroup>
              </div>
              <p v-if="renderBackendFallbackHint" class="text-[11px] text-muted-foreground">
                {{ renderBackendFallbackHint }}
              </p>
            </div>

            <div class="flex items-center justify-between gap-2">
              <Label for="fps-limit" class="text-xs">{{ t('settings.fpsLimit.label') }}</Label>
              <Select v-model="settingsStore.settings.fpsLimit">
                <SelectTrigger id="fps-limit" size="sm" class="h-7 w-20 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem v-for="fps in fpsOptions" :key="fps" :value="fps">
                    {{ fps || t('settings.fpsLimit.unlimited') }}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div class="flex items-center justify-between gap-2">
              <Tooltip :delay-duration="300">
                <TooltipTrigger as-child>
                  <Label for="on-demand-rendering" class="cursor-default text-xs">
                    {{ t('settings.onDemandRendering.label') }}
                  </Label>
                </TooltipTrigger>
                <TooltipContent side="left" variant="light" class="max-w-56 text-xs">
                  {{ t('settings.onDemandRendering.hint') }}
                </TooltipContent>
              </Tooltip>
              <Switch id="on-demand-rendering" v-model="settingsStore.settings.onDemandRendering" />
            </div>

            <div class="flex items-center justify-between gap-2">
              <Label for="fps-monitor" class="text-xs">{{ t('settings.fpsMonitor') }}</Label>
              <Switch id="fps-monitor" v-model="settingsStore.settings.showFpsMonitor" />
            </div>

            <template v-if="settingsStore.canUseExperimentalFeatures">
              <div class="flex items-center justify-between gap-2">
                <Tooltip :delay-duration="200">
                  <TooltipTrigger as-child>
                    <button
                      type="button"
                      class="group -mx-1 flex items-center gap-1 rounded px-1 py-0.5 text-xs text-foreground transition-colors hover:text-primary focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
                    >
                      <span>{{ t('settings.resources.label') }}</span>
                      <CircleAlert
                        class="size-3 shrink-0 text-muted-foreground transition-colors group-hover:text-primary/70"
                      />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="left" align="center" class="min-w-32">
                    <div class="flex flex-col gap-0.5 tabular-nums">
                      <div
                        v-for="row in resourceDetailRows"
                        :key="row.labelKey"
                        class="flex items-center justify-between gap-4"
                      >
                        <span class="text-primary-foreground/70">{{ t(row.labelKey) }}</span>
                        <span>{{ row.value }}</span>
                      </div>
                    </div>
                  </TooltipContent>
                </Tooltip>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  class="h-6 px-2 text-xs"
                  :disabled="preparingRender || !resourceStats.canClearCache"
                  @click="clearRenderCache"
                >
                  {{ t('settings.resources.clear') }}
                </Button>
              </div>

              <div class="flex flex-col gap-1.5">
                <div class="flex items-center justify-between gap-2">
                  <Tooltip :delay-duration="300">
                    <TooltipTrigger as-child>
                      <Label for="ai-offscreen-pool-limit" class="cursor-default text-xs">
                        {{ t('settings.offscreenCache.label') }}
                      </Label>
                    </TooltipTrigger>
                    <TooltipContent side="left" variant="light" class="max-w-56 text-xs">
                      {{ t('settings.offscreenCache.hint') }}
                    </TooltipContent>
                  </Tooltip>
                  <div class="flex shrink-0 items-center gap-1.5">
                    <span class="text-xs text-muted-foreground tabular-nums">
                      {{
                        settingsStore.settings.aiOffscreenPoolLimit === 0
                          ? t('settings.offscreenCache.limitOff')
                          : t('settings.offscreenCache.limitCount', {
                              count: settingsStore.settings.aiOffscreenPoolLimit,
                            })
                      }}
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      class="h-6 shrink-0 px-2 text-xs whitespace-nowrap tabular-nums"
                      :disabled="preparingRender || offscreenRenderPoolCount === 0"
                      @click="handleReleaseOffscreenCache"
                    >
                      {{
                        offscreenRenderPoolCount > 0
                          ? t('settings.offscreenCache.releaseWithCount', {
                              count: offscreenRenderPoolCount,
                            })
                          : t('settings.offscreenCache.release')
                      }}
                    </Button>
                  </div>
                </div>
                <Slider
                  id="ai-offscreen-pool-limit"
                  :model-value="[settingsStore.settings.aiOffscreenPoolLimit]"
                  @update:model-value="updateOffscreenPoolLimit"
                  :min="AI_OFFSCREEN_POOL_LIMIT_MIN"
                  :max="AI_OFFSCREEN_POOL_LIMIT_MAX"
                  :step="1"
                  variant="thin"
                  class="w-full"
                  :aria-label="t('settings.offscreenCache.label')"
                />
              </div>
            </template>
          </div>
        </section>
      </div>
      <ScrollBar orientation="vertical" class="!w-1.5" />
    </ScrollArea>
  </div>
</template>
