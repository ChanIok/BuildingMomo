import { computed, nextTick, ref, shallowRef, watch, watchEffect, type Ref } from 'vue'
import {
  Box3,
  Group,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  DoubleSide,
  type Object3D,
} from 'three'
import type { ShadingQuality } from '@nuan5-pro/render'
import backgroundUrl from '@/assets/home.webp'
import {
  useSettingsStore,
  type HomeDockSelection,
  type HomeGrassDistancePreference,
  type AntiAliasingPreference,
  type ShadowDistancePreference,
} from '@/stores/settingsStore'
import type { LampStateOverrideMode, LocalLightingTier } from '@/lib/scheme/lampState'
import {
  assertImageTask,
  waitForCaptureReady,
  type AnalysisImageTask,
} from '@/lib/sceneAnalysis/images'
import { collectEnvironmentRoots } from '@/composables/renderer/dualCanvasRoots'
import { useHomeTerrain } from './useHomeTerrain'
import type { createSceneEnvironment } from './useThreeEnvironment'
import { SceneAnalysisError } from '@/lib/sceneAnalysis/types'
import { createMapMaterial, useThreeBackground } from './useThreeBackground'

type Environment = ReturnType<typeof createSceneEnvironment>
export interface SceneEnvironmentLease {
  lightingMode: 'home' | 'studio'
  todMinute: number | null
  override?: Awaited<ReturnType<Environment['prepareCapture']>>
  roots: Object3D[]
  bounds: Box3 | null
  clearColor: string
  antiAliasing: AntiAliasingPreference
  localLightingTier: LocalLightingTier
  lampMode: LampStateOverrideMode
  shadows: boolean
  shadowDistance: ShadowDistancePreference
  ao: boolean
  grassEnabled: boolean
  grassDistance: HomeGrassDistancePreference
  release(): void
}

export function useRenderEnvironment(options: {
  isWorldBuildScheme: Ref<boolean>
  isWebGpuActive: Ref<boolean>
  shadingQuality: ShadingQuality
  mapColor: Ref<number>
  clearColor: Ref<string>
  grassEnabled: Ref<boolean>
  environment(): Pick<Environment, 'skyRoot' | 'prepareCapture' | 'currentLighting'> | null
  ready(): boolean
  invalidateCapture(): void
}) {
  const settingsStore = useSettingsStore()
  const homeLeases = ref(0)
  const homeVisible = computed(
    () => !options.isWorldBuildScheme.value && settingsStore.settings.showBackground
  )
  const homeNeeded = computed(
    () =>
      settingsStore.settings.showBackground &&
      (!options.isWorldBuildScheme.value || homeLeases.value > 0)
  )
  const loadTerrain = computed(() => homeNeeded.value && settingsStore.settings.homeTerrainEnabled)
  const terrainEnabled = computed(() => homeVisible.value && loadTerrain.value)
  const dockSelection = computed<HomeDockSelection>(() => {
    const s = settingsStore.settings
    return {
      arch: s.homeDockArch,
      gift: s.homeDockGift,
      deck: s.homeDockDeck,
      signpost: s.homeDockSignpost,
      like: s.homeDockLike,
      ground: s.homeDockGround,
    }
  })
  const {
    ready: terrainReady,
    decorRevision,
    baseObject: terrainObject,
    baseBounds: terrainBounds,
    baseError: terrainError,
    decorObjects: terrainDecorObjects,
    decorError: terrainDecorError,
    combinedBounds: terrainCombinedBounds,
  } = useHomeTerrain(loadTerrain, dockSelection, options.shadingQuality, terrainEnabled)

  // Loading an island for an offscreen camera must not dirty a world-build viewport.
  const viewportTerrain = computed(() =>
    terrainEnabled.value && !terrainError.value
      ? { base: terrainObject.value, decorRevision: decorRevision.value }
      : null
  )
  const backgroundImageEnabled = computed(
    () => homeNeeded.value && (!loadTerrain.value || Boolean(terrainError.value))
  )
  const {
    backgroundTexture,
    backgroundFailed,
    backgroundTodMaterial,
    backgroundSize,
    backgroundPosition,
    backgroundRotation,
    mapCenter,
    shouldShowBackground: showMap,
    isMapDepthDisabled,
  } = useThreeBackground(backgroundUrl, {
    // Similarity fit to the overview's money-tree terrace, pavilion and like-button centers.
    scale: 11.12,
    offset: [-19752.35, -27276.3],
    rotationZ: (0.25 * Math.PI) / 180,
    defaultImageSize: { width: 4096, height: 4096 },
    enabled: backgroundImageEnabled,
  })

  const isHomeLightingActive = computed(() => settingsStore.settings.lightingMode === 'home')
  const effectiveFurnitureLighting = computed<LocalLightingTier>(() =>
    isHomeLightingActive.value ? settingsStore.settings.furnitureLighting : 'off'
  )
  const effectiveLampPreviewMode = computed<LampStateOverrideMode>(() =>
    isHomeLightingActive.value ? 'saved' : 'all-off'
  )

  const backgroundRoot = shallowRef<Group | null>(null)
  const viewportBackground = computed(() =>
    homeVisible.value && showMap.value ? backgroundRoot.value : null
  )
  watchEffect((cleanup) => {
    if (!backgroundTexture.value || !backgroundImageEnabled.value) return
    const { width, height } = backgroundSize.value
    const geometry = new PlaneGeometry(width, height)
    const material = isHomeLightingActive.value
      ? backgroundTodMaterial
      : new MeshBasicMaterial({
          map: backgroundTexture.value,
          color: options.mapColor.value,
          toneMapped: false,
          side: DoubleSide,
          depthWrite: !isMapDepthDisabled.value,
        })
    // The WebGPU opaque pass drops this unlit, non-tone-mapped plane. Route it through
    // the forward pass at full opacity, with the same depth policy in both views.
    if (material.transparent !== options.isWebGpuActive.value) {
      material.transparent = options.isWebGpuActive.value
      material.needsUpdate = true
    }
    // Preserve the map's two Y reflections, including when the viewport has no map mounted.
    const root = new Group()
    root.scale.y = -1
    const plane = new Mesh(geometry, material)
    plane.position.set(...backgroundPosition.value)
    plane.rotation.set(...backgroundRotation.value)
    plane.scale.y = -1
    plane.renderOrder = isMapDepthDisabled.value ? -1 : 0
    root.add(plane)
    root.updateMatrixWorld(true)
    backgroundRoot.value = root
    cleanup(() => {
      backgroundRoot.value = null
      geometry.dispose()
      if (material !== backgroundTodMaterial) material.dispose()
    })
  })

  watch(
    () => {
      const s = settingsStore.settings
      return [
        s.threeDisplayMode,
        s.renderBackend,
        s.renderQuality,
        s.modelAssetProfile,
        s.materialAssetProfile,
        s.showBackground,
        s.homeTerrainEnabled,
        dockSelection.value,
        s.homeGrassDistance,
        s.lightingMode,
        s.todMinute,
        s.shadowsEnabled,
        s.shadowDistance,
        s.antiAliasing,
        s.furnitureLighting,
        options.grassEnabled.value,
        options.clearColor.value,
      ]
    },
    options.invalidateCapture,
    { flush: 'sync' }
  )

  async function acquireEnvironment(
    worldBuild: boolean,
    task: AnalysisImageTask,
    todMinute?: number
  ): Promise<SceneEnvironmentLease> {
    const home = !worldBuild && settingsStore.settings.showBackground
    if (home) homeLeases.value++
    let mapMaterial: MeshBasicMaterial | undefined
    const release = () => {
      mapMaterial?.dispose()
      if (home) homeLeases.value--
    }
    try {
      await nextTick()
      await waitForCaptureReady(
        task.signal,
        () => {
          task.assertCurrent()
          if (!options.ready()) return false
          if (!home) return true
          return (
            terrainReady.value &&
            (!backgroundImageEnabled.value || !!backgroundRoot.value || backgroundFailed.value)
          )
        },
        'Scene environment did not finish loading',
        task.waitBudget
      )
      assertImageTask(task)
      const s = settingsStore.settings
      const owner = options.environment()
      if (!owner) throw new SceneAnalysisError('unavailable', 'Scene environment unavailable')
      const current = owner.currentLighting()
      const override =
        todMinute !== undefined && todMinute % 1440 !== current.todMinute
          ? await owner.prepareCapture(todMinute, s.materialAssetProfile, task)
          : undefined
      assertImageTask(task)
      const useHome = Boolean(override) || current.lightingMode === 'home'
      const terrain = home && loadTerrain.value && !terrainError.value
      let backgroundMesh = home && !terrain ? backgroundRoot.value : null
      if (override && backgroundMesh) {
        // Share the texture and geometry, not the viewport's TOD uniform bindings.
        backgroundMesh = backgroundMesh.clone()
        mapMaterial = createMapMaterial(override.curve)
        mapMaterial.map = backgroundTexture.value
        mapMaterial.depthWrite = !isMapDepthDisabled.value
        mapMaterial.transparent = options.isWebGpuActive.value
        const plane = backgroundMesh.children[0] as Mesh
        plane.material = mapMaterial
      }
      const roots = collectEnvironmentRoots({
        terrainEnabled: terrain,
        terrainObject: terrainObject.value,
        terrainError: terrainError.value,
        terrainDecorObjects: terrainDecorObjects.value,
        grassObject: null,
        skyRoot: override?.sky ?? owner.skyRoot,
        backgroundMesh,
      })
      return {
        roots,
        override,
        lightingMode: useHome ? 'home' : 'studio',
        todMinute: override?.sample.minute ?? current.todMinute,
        bounds: terrain
          ? terrainCombinedBounds.value
          : backgroundMesh
            ? new Box3().setFromObject(backgroundMesh)
            : null,
        clearColor: options.clearColor.value,
        antiAliasing: options.isWebGpuActive.value ? s.antiAliasing : 'off',
        localLightingTier: useHome && options.isWebGpuActive.value ? s.furnitureLighting : 'off',
        lampMode: useHome ? 'saved' : 'all-off',
        shadows: s.shadowsEnabled,
        shadowDistance: s.shadowDistance,
        ao: useHome && options.shadingQuality !== 'economy',
        // Distance controls ground cover only; placed flower mounds are furniture.
        grassEnabled: options.grassEnabled.value,
        grassDistance: terrain ? s.homeGrassDistance : 'off',
        release,
      }
    } catch (error) {
      release()
      throw error
    }
  }

  return {
    terrainEnabled,
    terrainObject,
    terrainBounds,
    terrainError,
    terrainDecorObjects,
    terrainDecorError,
    viewportTerrain,
    terrainCombinedBounds,
    backgroundSize,
    backgroundPosition,
    mapCenter,
    viewportBackground,
    isHomeLightingActive,
    effectiveFurnitureLighting,
    effectiveLampPreviewMode,
    acquireEnvironment,
  }
}
