import { computed, markRaw, onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue'
import {
  Box3,
  InstancedMesh,
  Mesh,
  MeshStandardMaterial,
  NoColorSpace,
  SRGBColorSpace,
  Texture,
  type BufferGeometry,
  type Material,
  type Object3D,
} from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js'
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js'
import {
  applyFoliageNormals,
  applyFoliageTransmission,
  applyEnvironmentLighting,
  applyShadingQuality,
  type ShadingQuality,
} from '@nuan5-pro/render'
import { invalidateScene } from '@/composables/viewport/useSceneInvalidate'
import { prepareSceneObject } from '@/composables/renderer/useFurnitureRender'
import {
  HOME_DOCK_ZONES,
  useSettingsStore,
  type HomeDockGroupName,
  type HomeDockSelection,
  type HomeDockTheme,
  type MaterialAssetProfile,
} from '@/stores/settingsStore'
import { fetchTerrainTierArrayBuffer, TERRAIN_ASSET_BASE } from '@/lib/environment/terrainAssetUrl'
import { installHomeTerrainWater } from './homeTerrainWater'

const TERRAIN_ASSET_QUERY = '?v=7'

// Protected static assets under stable paths; Cloudflare Functions gates them.
export const BASE_TERRAIN_URL = `${TERRAIN_ASSET_BASE}home-terrain.glb${TERRAIN_ASSET_QUERY}`
export const DOCK_DEFAULT_URL = `${TERRAIN_ASSET_BASE}home-dock-default.glb${TERRAIN_ASSET_QUERY}`
export const DOCK_GLOWUP_URL = `${TERRAIN_ASSET_BASE}home-dock-glowup.glb${TERRAIN_ASSET_QUERY}`

type DockRootName = 'dock-1' | 'dock-2' | 'dock-3'

interface DockThemeEntry {
  root: Object3D | null
  groups: Map<HomeDockGroupName, Object3D>
  bounds: Map<HomeDockGroupName, Box3>
}

interface AssetSlot {
  object: Ref<Object3D | null>
  error: Ref<string | null>
  sync: (needed: boolean, profile: MaterialAssetProfile) => void
  dispose: () => void
}

function createEmptyDockThemeEntry(): DockThemeEntry {
  return {
    root: null,
    groups: new Map(),
    bounds: new Map(),
  }
}

export function disposeTerrain(root: Object3D) {
  const geometries = new Set<BufferGeometry>()
  const instancedMeshes = new Set<InstancedMesh>()
  const materials = new Set<Material>()
  const textures = new Set<Texture>()

  root.traverse((object) => {
    if (object instanceof InstancedMesh) instancedMeshes.add(object)
    if (!(object instanceof Mesh)) return
    geometries.add(object.geometry)
    for (const material of Array.isArray(object.material) ? object.material : [object.material]) {
      materials.add(material)
      for (const value of Object.values(material)) {
        if (value instanceof Texture) textures.add(value)
      }
      if ('uniforms' in material && material.uniforms && typeof material.uniforms === 'object') {
        for (const uniform of Object.values(
          material.uniforms as Record<string, { value?: unknown } | null | undefined>
        )) {
          if (uniform?.value instanceof Texture) textures.add(uniform.value)
        }
      }
      const transmissionMask = material.userData.foliageTransmissionMask
      if (transmissionMask instanceof Texture) textures.add(transmissionMask)
    }
  })

  const images = new Set<unknown>()
  for (const texture of textures) {
    images.add(texture.source.data)
    texture.dispose()
  }
  for (const image of images) {
    if (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) image.close()
  }

  materials.forEach((material) => material.dispose())
  geometries.forEach((geometry) => geometry.dispose())
  instancedMeshes.forEach((mesh) => mesh.dispose())
}

function indexDockTheme(scene: Object3D, dockName: DockRootName): DockThemeEntry {
  const entry = createEmptyDockThemeEntry()
  const dockRoot = scene.getObjectByName(dockName) ?? null
  entry.root = dockRoot
  if (!dockRoot) return entry

  for (const { groupName } of HOME_DOCK_ZONES) {
    // Three.js GLTFLoader deduplicates sibling node names in multi-dock GLBs (e.g. dock-3's group-1 -> group-1_1).
    const dedupPrefix = `${groupName}_`
    const groupNode =
      dockRoot.children.find(
        (child) => child.name === groupName || child.name.startsWith(dedupPrefix)
      ) ?? null
    if (!groupNode) continue
    groupNode.name = groupName
    entry.groups.set(groupName, groupNode)
    const box = new Box3().setFromObject(groupNode)
    if (!box.isEmpty()) entry.bounds.set(groupName, markRaw(box))
  }

  return entry
}

function prepareTerrainScene(
  scene: Object3D,
  name: string,
  shadingQuality: ShadingQuality,
  waterLighting?: () => { mode: 'home' | 'studio'; minute: number }
) {
  scene.name = name
  if (waterLighting) installHomeTerrainWater(scene, waterLighting)

  const loadedMaterials = new Set<Material>()
  scene.traverse((node) => {
    if (!(node instanceof Mesh)) return
    const materials = Array.isArray(node.material) ? node.material : [node.material]
    node.receiveShadow = true
    node.castShadow = materials.some((material) => !material.transparent)

    for (const material of materials) {
      const transmission = material.userData.render?.foliageTransmission
      if (transmission?.model === 'face-mask' && transmission.vertex) {
        const red = node.geometry.getAttribute('_foliage_red')
        if (
          !red ||
          red.itemSize !== 1 ||
          red.count !== node.geometry.getAttribute('position').count
        ) {
          throw new Error('Home terrain ST9 requires its source vertex R stream')
        }
        if (node.geometry.getAttribute('foliageRed') !== red) {
          node.geometry.setAttribute('foliageRed', red)
        }
      }

      if (Array.isArray(material.userData.render?.foliageAO)) {
        const ao = node.geometry.getAttribute('_foliage_ao')
        if (ao && ao.itemSize === 1 && ao.count === node.geometry.getAttribute('position').count) {
          if (node.geometry.getAttribute('foliageAO') !== ao) {
            node.geometry.setAttribute('foliageAO', ao)
          }
        } else {
          delete material.userData.render.foliageAO
        }
      }

      if (loadedMaterials.has(material)) continue
      loadedMaterials.add(material)
      applyFoliageNormals(material)

      let transmissionMask: Texture | undefined
      if (material.userData.render?.foliageTransmission?.mask) {
        if (
          !(material instanceof MeshStandardMaterial) ||
          !material.aoMap ||
          material.aoMapIntensity !== 0
        ) {
          throw new Error('Home terrain SSS requires its zero-strength mask carrier')
        }
        const srgb = material.userData.render.foliageTransmissionMaskSRGB
        if (typeof srgb !== 'boolean') {
          throw new Error('Home terrain SSS mask lacks source color space')
        }
        transmissionMask = material.aoMap.clone()
        transmissionMask.colorSpace = srgb ? SRGBColorSpace : NoColorSpace
        material.userData.foliageTransmissionMask = transmissionMask
      }

      applyFoliageTransmission(material, transmissionMask)
      applyEnvironmentLighting(material)
      applyShadingQuality(material, shadingQuality, 'standard')
    }
  })

  scene.updateMatrixWorld(true)
}

/** Independent, immutable home terrain & dock decoration assets. They never enter
 * furniture registries, item selection, save files, or editable item transforms. */
export function useHomeTerrain(
  baseEnabled: Ref<boolean>,
  dockSelection: Ref<HomeDockSelection>,
  shadingQuality: ShadingQuality = 'original'
) {
  const settings = useSettingsStore()
  const baseBounds = shallowRef<Box3 | null>(null)
  const combinedBounds = shallowRef<Box3 | null>(null)
  const decorObjects = shallowRef<Object3D[]>([])
  const decorRevision = ref(0)

  const draco = new DRACOLoader().setDecoderPath(import.meta.env.BASE_URL + 'draco/')
  const loader = new GLTFLoader().setDRACOLoader(draco).setMeshoptDecoder(MeshoptDecoder)

  const dockIndex: Record<HomeDockTheme, DockThemeEntry> = {
    default: createEmptyDockThemeEntry(),
    journey: createEmptyDockThemeEntry(),
    prismatic: createEmptyDockThemeEntry(),
  }

  let disposed = false

  function recomputeCombinedBounds() {
    if (!baseEnabled.value) {
      combinedBounds.value = null
      return
    }
    const union = new Box3()
    if (baseBounds.value && !baseBounds.value.isEmpty()) {
      union.union(baseBounds.value)
    }

    const selection = dockSelection.value
    for (const { id, groupName } of HOME_DOCK_ZONES) {
      const theme = selection[id]
      const box = dockIndex[theme].bounds.get(groupName)
      if (box && !box.isEmpty()) union.union(box)
    }

    combinedBounds.value = union.isEmpty() ? null : markRaw(union)
  }

  function applyThemeGroupVisibility(theme: HomeDockTheme, selection: HomeDockSelection) {
    const entry = dockIndex[theme]
    let anyVisible = false
    let changed = false

    for (const { id, groupName } of HOME_DOCK_ZONES) {
      const visible = selection[id] === theme
      const groupNode = entry.groups.get(groupName)
      if (!groupNode) continue
      if (groupNode.visible !== visible) {
        groupNode.visible = visible
        changed = true
      }
      if (visible) anyVisible = true
    }

    if (entry.root && entry.root.visible !== anyVisible) {
      entry.root.visible = anyVisible
      changed = true
    }
    return { anyVisible, changed }
  }

  function syncDockVisibility() {
    if (!baseEnabled.value) {
      const hadObjects = decorObjects.value.length > 0
      if (hadObjects) decorObjects.value = []
      recomputeCombinedBounds()
      decorRevision.value++
      if (hadObjects) invalidateScene({ shadows: true })
      return
    }

    const selection = dockSelection.value
    const nextObjects: Object3D[] = []
    let visibilityChanged = false

    const defaultScene = dockDefaultSlot.object.value
    if (defaultScene) {
      const result = applyThemeGroupVisibility('default', selection)
      if (defaultScene.visible !== result.anyVisible) {
        defaultScene.visible = result.anyVisible
        visibilityChanged = true
      }
      if (result.changed) visibilityChanged = true
      if (result.anyVisible) nextObjects.push(defaultScene)
    }

    const glowupScene = dockGlowupSlot.object.value
    if (glowupScene) {
      const journey = applyThemeGroupVisibility('journey', selection)
      const prismatic = applyThemeGroupVisibility('prismatic', selection)
      const visible = journey.anyVisible || prismatic.anyVisible
      if (glowupScene.visible !== visible) {
        glowupScene.visible = visible
        visibilityChanged = true
      }
      if (journey.changed || prismatic.changed) visibilityChanged = true
      if (visible) nextObjects.push(glowupScene)
    }

    const prevObjects = decorObjects.value
    const listChanged =
      nextObjects.length !== prevObjects.length ||
      nextObjects.some((obj, index) => obj !== prevObjects[index])
    if (listChanged) decorObjects.value = nextObjects

    recomputeCombinedBounds()
    decorRevision.value++
    if (visibilityChanged || listChanged) {
      invalidateScene({ shadows: true })
    }
  }

  function createAssetSlot(config: {
    name: string
    stem: string
    errorPrefix: string
    waterLighting?: () => { mode: 'home' | 'studio'; minute: number }
    onLoaded: (scene: Object3D) => void
    onDisposed?: () => void
  }): AssetSlot {
    const object = shallowRef<Object3D | null>(null)
    const error = shallowRef<string | null>(null)
    let controller: AbortController | null = null
    let generation = 0
    let loadedProfile: MaterialAssetProfile | null = null
    let loadingProfile: MaterialAssetProfile | null = null

    function teardownCurrent() {
      if (controller) {
        generation++
        controller.abort()
        controller = null
        loadingProfile = null
      }
      if (object.value) {
        disposeTerrain(object.value)
        object.value = null
        loadedProfile = null
        config.onDisposed?.()
        invalidateScene({ shadows: true })
      }
    }

    function sync(needed: boolean, profile: MaterialAssetProfile) {
      if (disposed) return

      if (!needed) {
        teardownCurrent()
        error.value = null
        return
      }

      if (object.value && loadedProfile === profile) {
        error.value = null
        return
      }
      if (controller && loadingProfile === profile) return

      // Tear down any previous tier before fetching the new tier so peak VRAM never overlaps.
      teardownCurrent()

      const request = ++generation
      const activeController = new AbortController()
      controller = activeController
      loadingProfile = profile
      const { signal } = activeController
      error.value = null

      void (async () => {
        let pendingScene: Object3D | null = null
        try {
          const { bytes } = await fetchTerrainTierArrayBuffer(
            config.stem,
            profile,
            TERRAIN_ASSET_QUERY,
            config.errorPrefix,
            signal
          )
          if (disposed || request !== generation) return

          const gltf = await loader.parseAsync(bytes, '')
          pendingScene = gltf.scene
          if (disposed || request !== generation) {
            disposeTerrain(gltf.scene)
            pendingScene = null
            return
          }

          prepareTerrainScene(gltf.scene, config.name, shadingQuality, config.waterLighting)
          const stale = () => disposed || request !== generation || signal.aborted
          await prepareSceneObject(gltf.scene, stale, { shadows: true })
          if (stale()) {
            disposeTerrain(gltf.scene)
            pendingScene = null
            return
          }
          const rawScene = markRaw(gltf.scene)
          object.value = rawScene
          loadedProfile = profile
          pendingScene = null
          config.onLoaded(rawScene)
          invalidateScene({ shadows: true })
        } catch (cause) {
          if (pendingScene) disposeTerrain(pendingScene)
          if (disposed || request !== generation || signal.aborted) return
          error.value = cause instanceof Error ? cause.message : String(cause)
          console.error('[HomeTerrain]', config.name, cause)
          invalidateScene()
        } finally {
          if (request === generation && controller === activeController) {
            controller = null
            loadingProfile = null
          }
        }
      })()
    }

    function dispose() {
      generation++
      controller?.abort()
      controller = null
      loadingProfile = null
      if (object.value) disposeTerrain(object.value)
      object.value = null
      loadedProfile = null
      error.value = null
    }

    return { object, error, sync, dispose }
  }

  const baseSlot = createAssetSlot({
    name: 'home-terrain',
    stem: 'home-terrain',
    errorPrefix: 'Terrain GLB',
    waterLighting: () => ({
      mode: settings.settings.lightingMode,
      minute: settings.settings.todMinute,
    }),
    onLoaded: (scene) => {
      const box = new Box3().setFromObject(scene)
      baseBounds.value = box.isEmpty() ? null : markRaw(box)
      recomputeCombinedBounds()
    },
    onDisposed: () => {
      baseBounds.value = null
      recomputeCombinedBounds()
    },
  })

  const dockDefaultSlot = createAssetSlot({
    name: 'home-dock-default',
    stem: 'home-dock-default',
    errorPrefix: 'Dock Default GLB',
    onLoaded: (scene) => {
      dockIndex.default = indexDockTheme(scene, 'dock-1')
      syncDockVisibility()
    },
    onDisposed: () => {
      dockIndex.default = createEmptyDockThemeEntry()
      syncDockVisibility()
    },
  })

  const dockGlowupSlot = createAssetSlot({
    name: 'home-dock-glowup',
    stem: 'home-dock-glowup',
    errorPrefix: 'Dock Glow-Up GLB',
    onLoaded: (scene) => {
      dockIndex.journey = indexDockTheme(scene, 'dock-2')
      dockIndex.prismatic = indexDockTheme(scene, 'dock-3')
      syncDockVisibility()
    },
    onDisposed: () => {
      dockIndex.journey = createEmptyDockThemeEntry()
      dockIndex.prismatic = createEmptyDockThemeEntry()
      syncDockVisibility()
    },
  })

  const materialProfile = computed<MaterialAssetProfile>(
    () => settings.settings.materialAssetProfile
  )
  const needsDockDefault = computed(
    () =>
      baseEnabled.value && HOME_DOCK_ZONES.some(({ id }) => dockSelection.value[id] === 'default')
  )
  const needsDockGlowup = computed(
    () =>
      baseEnabled.value &&
      HOME_DOCK_ZONES.some(({ id }) => {
        const theme = dockSelection.value[id]
        return theme === 'journey' || theme === 'prismatic'
      })
  )
  const decorError = computed(() =>
    baseEnabled.value ? (dockDefaultSlot.error.value ?? dockGlowupSlot.error.value) : null
  )

  watch(
    [baseEnabled, materialProfile],
    ([active, profile]) => {
      baseSlot.sync(active, profile)
      syncDockVisibility()
    },
    { immediate: true }
  )

  watch(
    [needsDockDefault, materialProfile],
    ([needed, profile]) => dockDefaultSlot.sync(needed, profile),
    { immediate: true }
  )
  watch(
    [needsDockGlowup, materialProfile],
    ([needed, profile]) => dockGlowupSlot.sync(needed, profile),
    { immediate: true }
  )

  watch(
    () => HOME_DOCK_ZONES.map(({ id }) => dockSelection.value[id]),
    () => syncDockVisibility(),
    { immediate: true }
  )

  onScopeDispose(() => {
    disposed = true
    baseSlot.dispose()
    dockDefaultSlot.dispose()
    dockGlowupSlot.dispose()
    draco.dispose()
    dockIndex.default = createEmptyDockThemeEntry()
    dockIndex.journey = createEmptyDockThemeEntry()
    dockIndex.prismatic = createEmptyDockThemeEntry()
    decorObjects.value = []
    baseBounds.value = null
    combinedBounds.value = null
  })

  return {
    baseObject: baseSlot.object,
    baseBounds,
    baseError: baseSlot.error,
    decorObjects,
    decorError,
    decorRevision,
    combinedBounds,
  }
}
