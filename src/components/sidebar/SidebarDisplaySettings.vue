<script setup lang="ts">
import { computed, ref, shallowRef, watch, onMounted, onUnmounted } from 'vue'
import {
  AI_OFFSCREEN_POOL_LIMIT_MAX,
  AI_OFFSCREEN_POOL_LIMIT_MIN,
  ANTI_ALIASING_MODES,
  HOME_DOCK_THEMES,
  HOME_DOCK_ZONES,
  HOME_GRASS_DISTANCES,
  MATERIAL_ASSET_PROFILES,
  LOCAL_LIGHTING_TIERS,
  RENDER_BACKENDS,
  SHADOW_DISTANCE_TIERS,
  isHomeDockTheme,
  isWebGpuSupported,
  useSettingsStore,
  type HomeDockSettingKey,
  type HomeDockTheme,
} from '@/stores/settingsStore'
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
import { ChevronDown, CircleAlert } from 'lucide-vue-next'

const settingsStore = useSettingsStore()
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

watch(furnitureRender, refreshResourceStats, { immediate: true })
let resourceStatsTimer: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  resourceStatsTimer = setInterval(refreshResourceStats, 1000)
})
onUnmounted(() => clearInterval(resourceStatsTimer))

const resourceDetailRows = computed(() => [
  { labelKey: 'settings.resources.materials', value: resourceStats.value.materials },
  { labelKey: 'settings.resources.models', value: resourceStats.value.models },
  { labelKey: 'settings.resources.shaders', value: resourceStats.value.shaders },
])

const qualityOptions = ['lite', 'full'] as const
const renderQualityOptions = ['economy', 'performance', 'original'] as const
const webGpuSupported = isWebGpuSupported()
const activeRenderBackend = computed(() => settingsStore.activeRenderBackend)
const renderBackendHint = computed(() => {
  if (!webGpuSupported) return t('settings.renderBackend.hint.unsupported')
  if (settingsStore.settings.renderBackend === 'webgpu' && activeRenderBackend.value === 'webgl2') {
    return t('settings.renderBackend.hint.fallback')
  }
  if (settingsStore.settings.renderBackend === 'auto') {
    return t('settings.renderBackend.hint.auto')
  }
  return ''
})
const renderResolutionLabel = computed(() => {
  const percent = settingsStore.settings.renderResolution
  if (percent >= 100) return 'fine'
  if (percent >= 90) return 'standard'
  if (percent >= 80) return 'slightlyBlurry'
  if (percent >= 66) return 'blurry'
  return 'veryBlurry'
})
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

function updateThreeSymbolScale(value: number[] | undefined) {
  if (value) settingsStore.settings.threeSymbolScale = value[0]!
}
</script>

<template>
  <div class="flex h-full flex-col overflow-hidden p-4 pr-0">
    <ScrollArea class="h-full">
      <div class="flex flex-col gap-4 pr-4">
        <section v-if="settingsStore.canUseExperimentalFeatures" class="flex flex-col gap-4">
          <h3 class="text-xs font-semibold">{{ t('sidebar.display.graphics') }}</h3>

          <div class="flex items-center justify-between gap-2">
            <Label class="shrink-0 text-xs">{{ t('settings.renderQuality.label') }}</Label>
            <RadioGroup
              v-model="settingsStore.settings.renderQuality"
              :aria-label="t('settings.renderQuality.label')"
              orientation="horizontal"
              class="inline-flex gap-0 rounded-md border border-input bg-muted/40 p-[1px]"
            >
              <RadioGroupButton
                v-for="quality in renderQualityOptions"
                :key="quality"
                :value="quality"
                :disabled="preparingRender"
              >
                {{ t(`settings.renderQuality.${quality}`) }}
              </RadioGroupButton>
            </RadioGroup>
          </div>

          <div class="flex flex-col gap-1.5">
            <div class="flex items-center justify-between gap-2">
              <Label class="shrink-0 text-xs">{{ t('settings.renderBackend.label') }}</Label>
              <span
                class="rounded px-1.5 py-0.5 text-[10px] leading-none font-medium"
                :class="
                  activeRenderBackend === 'webgpu'
                    ? 'bg-primary/10 text-primary'
                    : 'bg-muted text-muted-foreground'
                "
              >
                {{ t(`settings.renderBackend.active.${activeRenderBackend}`) }}
              </span>
            </div>
            <RadioGroup
              v-model="settingsStore.settings.renderBackend"
              :aria-label="t('settings.renderBackend.label')"
              orientation="horizontal"
              class="grid grid-cols-3 gap-0 rounded-md border border-input bg-muted/40 p-[1px]"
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
                class="w-full min-w-0 px-1"
              >
                {{ t(`settings.renderBackend.short.${backend}`) }}
              </RadioGroupButton>
            </RadioGroup>
            <p v-if="renderBackendHint" class="text-[11px] text-muted-foreground">
              {{ renderBackendHint }}
            </p>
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
                v-for="quality in qualityOptions"
                :key="quality"
                :value="quality"
                :disabled="
                  preparingEnvironment || !gameDataStore.availableModelProfiles.includes(quality)
                "
              >
                {{ t(quality === 'lite' ? 'settings.quality.low' : 'settings.quality.medium') }}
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
                  preparingEnvironment || !gameDataStore.availableMaterialProfiles.includes(quality)
                "
              >
                {{
                  t(
                    quality === 'low'
                      ? 'settings.quality.lowVram'
                      : quality === 'lite'
                        ? 'settings.quality.low'
                        : 'settings.quality.medium'
                  )
                }}
              </RadioGroupButton>
            </RadioGroup>
          </div>

          <div class="flex flex-col gap-1.5">
            <Label class="shrink-0 text-xs">{{ t('settings.antiAliasing.label') }}</Label>
            <RadioGroup
              v-model="settingsStore.settings.antiAliasing"
              :aria-label="t('settings.antiAliasing.label')"
              orientation="horizontal"
              class="grid grid-cols-4 gap-0 rounded-md border border-input bg-muted/40 p-[1px]"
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
                class="w-full min-w-0 px-1"
              >
                {{ t(`settings.antiAliasing.short.${mode}`) }}
              </RadioGroupButton>
            </RadioGroup>
            <p v-if="activeRenderBackend !== 'webgpu'" class="text-[11px] text-muted-foreground">
              {{ t('settings.antiAliasing.webglHint') }}
            </p>
          </div>

          <div class="flex items-center justify-between gap-2">
            <Label for="scene-shadows" class="text-xs">{{ t('settings.shadows') }}</Label>
            <Switch
              id="scene-shadows"
              v-model="settingsStore.settings.shadowsEnabled"
              :disabled="preparingRender"
            />
          </div>

          <div
            v-if="settingsStore.settings.shadowsEnabled"
            class="flex items-center justify-between gap-2"
          >
            <Label class="shrink-0 text-xs">{{ t('settings.shadowDistance.label') }}</Label>
            <RadioGroup
              v-model="settingsStore.settings.shadowDistance"
              :aria-label="t('settings.shadowDistance.label')"
              orientation="horizontal"
              class="inline-flex shrink-0 gap-0 rounded-md border border-input bg-muted/40 p-[1px]"
            >
              <RadioGroupButton
                v-for="tier in SHADOW_DISTANCE_TIERS"
                :key="tier"
                :value="tier"
                :disabled="preparingRender || activeRenderBackend !== 'webgpu'"
                :title="
                  activeRenderBackend !== 'webgpu'
                    ? t('settings.shadowDistance.webglHint')
                    : t(`settings.shadowDistance.options.${tier}`)
                "
              >
                {{ t(`settings.shadowDistance.short.${tier}`) }}
              </RadioGroupButton>
            </RadioGroup>
          </div>

          <div class="flex items-center justify-between gap-2">
            <Label class="shrink-0 text-xs">{{ t('settings.furnitureLighting.label') }}</Label>
            <RadioGroup
              v-model="settingsStore.settings.furnitureLighting"
              :aria-label="t('settings.furnitureLighting.label')"
              orientation="horizontal"
              class="inline-flex shrink-0 gap-0 rounded-md border border-input bg-muted/40 p-[1px]"
            >
              <RadioGroupButton
                v-for="tier in LOCAL_LIGHTING_TIERS"
                :key="tier"
                :value="tier"
                :disabled="preparingRender || activeRenderBackend !== 'webgpu'"
                :title="
                  activeRenderBackend !== 'webgpu'
                    ? t('settings.furnitureLighting.webglHint')
                    : t(`settings.furnitureLighting.options.${tier}`)
                "
              >
                {{ t(`settings.furnitureLighting.short.${tier}`) }}
              </RadioGroupButton>
            </RadioGroup>
          </div>

          <div class="space-y-2">
            <div class="flex items-center justify-between gap-2">
              <Label for="render-resolution" class="text-xs">
                {{ t('settings.renderResolution.label') }}
              </Label>
              <span
                id="render-resolution-value"
                class="flex shrink-0 items-baseline gap-1 text-xs text-muted-foreground tabular-nums"
              >
                <span>{{ t(`settings.renderResolution.${renderResolutionLabel}`) }}</span>
                <span>{{ settingsStore.settings.renderResolution }}%</span>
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

          <div class="flex items-center justify-between gap-2">
            <Tooltip :delay-duration="200">
              <TooltipTrigger as-child>
                <button
                  type="button"
                  class="group -mx-1 flex items-center gap-1 rounded px-1 py-0.5 text-xs text-primary transition-colors hover:text-primary/80 focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
                >
                  <span>{{ t('settings.resources.label') }}</span>
                  <CircleAlert
                    class="size-3 shrink-0 text-muted-foreground transition-colors group-hover:text-primary/70"
                  />
                </button>
              </TooltipTrigger>
              <TooltipContent side="bottom" align="start" class="min-w-32">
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
              class="h-7 px-2 text-xs"
              :disabled="preparingRender || !resourceStats.canClearCache"
              @click="clearRenderCache"
            >
              {{ t('settings.resources.clear') }}
            </Button>
          </div>

          <div class="space-y-2">
            <div class="flex items-center justify-between gap-2">
              <Label for="ai-offscreen-pool-limit" class="text-xs">
                {{ t('settings.offscreenCache.limitLabel') }}
              </Label>
              <span class="shrink-0 text-xs text-muted-foreground tabular-nums">
                {{
                  settingsStore.settings.aiOffscreenPoolLimit === 0
                    ? t('settings.offscreenCache.limitOff')
                    : t('settings.offscreenCache.limitCount', {
                        count: settingsStore.settings.aiOffscreenPoolLimit,
                      })
                }}
              </span>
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
              :aria-label="t('settings.offscreenCache.limitLabel')"
            />
          </div>

          <div class="flex items-center justify-between gap-2">
            <div class="flex min-w-0 items-center gap-1.5">
              <Label class="truncate text-xs">{{
                t('settings.offscreenCache.releaseLabel')
              }}</Label>
              <span
                class="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] leading-none whitespace-nowrap text-muted-foreground tabular-nums"
              >
                {{ t('settings.offscreenCache.cachedCount', { count: offscreenRenderPoolCount }) }}
              </span>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              class="h-7 shrink-0 px-2 text-xs whitespace-nowrap"
              :disabled="preparingRender || offscreenRenderPoolCount === 0"
              @click="handleReleaseOffscreenCache"
            >
              {{ t('settings.offscreenCache.release') }}
            </Button>
          </div>
        </section>

        <div
          v-if="settingsStore.canUseExperimentalFeatures"
          class="border-t border-sidebar-border"
        ></div>

        <section class="flex flex-col gap-4">
          <h3 class="text-xs font-semibold">
            {{
              t(
                settingsStore.canUseExperimentalFeatures
                  ? 'sidebar.environment.label'
                  : 'sidebar.environment.scene'
              )
            }}
          </h3>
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
            <Label class="shrink-0 text-xs">{{ t('settings.homeGrassDistance.label') }}</Label>
            <RadioGroup
              v-model="settingsStore.settings.homeGrassDistance"
              :aria-label="t('settings.homeGrassDistance.label')"
              orientation="horizontal"
              class="grid grid-cols-4 gap-0 rounded-md border border-input bg-muted/40 p-[1px]"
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
                class="w-full min-w-0 px-1"
              >
                {{ t(`settings.homeGrassDistance.short.${tier}`) }}
              </RadioGroupButton>
            </RadioGroup>
          </div>

          <div
            v-if="settingsStore.canUseExperimentalFeatures && backgroundMode === 'real'"
            class="flex flex-col gap-2"
          >
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-1.5">
                <Label class="shrink-0 text-xs">{{ t('settings.homeDecor.label') }}</Label>
                <span
                  v-if="isHomeDecorMixed"
                  class="rounded bg-muted px-1 py-0.5 text-[10px] leading-none text-muted-foreground"
                >
                  {{ t('settings.homeDecor.mixed') }}
                </span>
              </div>
              <button
                type="button"
                class="flex items-center gap-0.5 rounded px-1 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                :aria-expanded="dockPartsExpanded"
                @click="dockPartsExpanded = !dockPartsExpanded"
              >
                <span>{{ t('settings.homeDecor.customize') }}</span>
                <ChevronDown
                  class="size-3 transition-transform"
                  :class="dockPartsExpanded ? 'rotate-180' : ''"
                />
              </button>
            </div>

            <RadioGroup
              :model-value="dockPresetMode"
              :aria-label="t('settings.homeDecor.label')"
              orientation="horizontal"
              class="grid grid-cols-3 gap-0 rounded-md border border-input bg-muted/40 p-[1px]"
              @update:model-value="applyDockPreset"
            >
              <RadioGroupButton
                v-for="theme in HOME_DOCK_THEMES"
                :key="theme"
                :value="theme"
                :disabled="preparingEnvironment"
                :title="t(`settings.homeDecor.themes.${theme}`)"
                class="w-full min-w-0 px-1"
              >
                {{ t(`settings.homeDecor.themesPreset.${theme}`) }}
              </RadioGroupButton>
            </RadioGroup>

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

          <div class="flex items-center justify-between gap-2">
            <Label for="scene-grid" class="text-xs">{{ t('sidebar.environment.grid') }}</Label>
            <Switch id="scene-grid" v-model="settingsStore.settings.showGrid" />
          </div>

          <div
            v-if="settingsStore.canUseExperimentalFeatures"
            class="flex items-center justify-between"
          >
            <div class="mr-2 space-y-0.5">
              <Label for="home-lighting" class="text-xs">{{ t('sidebar.environment.home') }}</Label>
              <p class="text-[11px] text-muted-foreground">
                {{ t('sidebar.environment.homeHint') }}
              </p>
            </div>
            <Switch id="home-lighting" v-model="useHomeLighting" :disabled="preparingRender" />
          </div>
        </section>

        <div class="border-t border-sidebar-border"></div>

        <section class="flex flex-col gap-4">
          <h3 class="text-xs font-semibold">{{ t('sidebar.display.helpers') }}</h3>
          <div class="flex items-center justify-between">
            <div class="mr-2 space-y-0.5">
              <Label for="furniture-tooltip" class="text-xs">{{
                t('settings.furnitureTooltip.label')
              }}</Label>
              <p class="text-[11px] text-muted-foreground">
                {{ t('settings.furnitureTooltip.hint') }}
              </p>
            </div>
            <Switch id="furniture-tooltip" v-model="settingsStore.settings.showFurnitureTooltip" />
          </div>
          <div
            v-if="settingsStore.canUseExperimentalFeatures"
            class="flex items-center justify-between"
          >
            <div class="mr-2 space-y-0.5">
              <Label for="model-group-color" class="text-xs">{{
                t('settings.modelGroupColor.label')
              }}</Label>
              <p class="text-[11px] text-muted-foreground">
                {{ t('settings.modelGroupColor.hint') }}
              </p>
            </div>
            <Switch id="model-group-color" v-model="settingsStore.settings.modelGroupColorTint" />
          </div>
          <div class="flex flex-col gap-2">
            <div class="flex items-center justify-between gap-2">
              <Label class="text-xs">{{ t('sidebar.display.iconSize') }}</Label>
              <span class="text-xs"
                >{{ Math.round(settingsStore.settings.threeSymbolScale * 100) }}%</span
              >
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
            <p class="text-[10px] text-muted-foreground">{{ t('editor.sizeControl.shortcut') }}</p>
          </div>
          <div class="flex items-center justify-between gap-2">
            <Label for="fps-monitor" class="text-xs">{{ t('settings.fpsMonitor') }}</Label>
            <Switch id="fps-monitor" v-model="settingsStore.settings.showFpsMonitor" />
          </div>
          <div class="flex items-center justify-between">
            <div class="mr-2 space-y-0.5">
              <Label for="on-demand-rendering" class="text-xs">{{
                t('settings.onDemandRendering.label')
              }}</Label>
              <p class="text-[11px] text-muted-foreground">
                {{ t('settings.onDemandRendering.hint') }}
              </p>
            </div>
            <Switch id="on-demand-rendering" v-model="settingsStore.settings.onDemandRendering" />
          </div>
          <div class="flex items-center justify-between gap-2">
            <Label for="fps-limit" class="text-xs">{{ t('settings.fpsLimit.label') }}</Label>
            <Select v-model="settingsStore.settings.fpsLimit">
              <SelectTrigger id="fps-limit" size="sm" class="w-24 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem v-for="fps in fpsOptions" :key="fps" :value="fps">
                  {{ fps || t('settings.fpsLimit.unlimited') }}
                </SelectItem>
              </SelectContent>
            </Select>
          </div>
        </section>
      </div>
      <ScrollBar orientation="vertical" class="!w-1.5" />
    </ScrollArea>
  </div>
</template>
