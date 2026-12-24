import { effectScope, shallowRef, watch, type Ref } from 'vue'
import {
  Box3,
  BoxGeometry,
  Color,
  Euler,
  Group,
  Matrix3,
  Matrix4,
  MeshBasicMaterial,
  Quaternion,
  Vector3,
  type Camera,
} from 'three'
import {
  createFurnitureLayer,
  type FurnitureAssetSelection,
  type FurnitureInstance,
  type FurnitureLayer,
  type FurnitureLayerOptions,
  type HomeGrassPayload,
  type RenderContext,
  type ShadingQuality,
  type WebGpuOffscreenRenderRequest,
  type WebGpuOffscreenRenderResult,
} from '@nuan5-pro/render'
import {
  resolveCustomData,
  type FurnitureModelConfig,
  type PaperCustomData,
} from '@nuan5-pro/render/furniture'
import {
  acquireSharedHomeGrassAsset,
  buildOffscreenGrassPayload,
  releaseSharedHomeGrassAsset,
  type GrassFlattenItemInfo,
  type SharedHomeGrassAsset,
} from '@/composables/environment/useHomeGrass'
import {
  offscreenRenderPoolCount,
  registerOffscreenRenderReleaser,
} from '@/composables/renderer/furnitureRenderState'
import { computeHomeBounceEnvironment } from '@/lib/environment/homeEnvironmentData'
import { computeHomeExposure } from '@/composables/environment/homeOutput'
import type { SceneEnvironmentLease } from '@/composables/environment/useRenderEnvironment'
import {
  SLIDE_PATH_GAME_ID,
  getSlidePathPoints,
  isSlidePathItem,
  resolveFurnitureSize,
  sameSlidePathPoints,
} from '@/lib/geometry/slidePath'
import { decodeColorMapToGroupMap } from '@/lib/scheme/colorMap'
import { resolveItemLampState } from '@/lib/scheme/lampState'
import { resolvePositiveScaleAxis } from '@/lib/transform/matrixTransform'
import {
  applyScaleRenderCompensationToPositionInPlace,
  resolveDisplayGeometryInfo,
} from '@/lib/transform/scaleRenderCompensation'
import {
  assertImageTask,
  canvasImage,
  sceneSampleSize,
  resolveScenePixels,
  type AnalysisCamera,
  type AnalysisImageOutput,
  type AnalysisImageTask,
  type AnalysisRenderSnapshot,
  type AnalysisViewRequest,
} from '@/lib/sceneAnalysis/images'
import { SceneAnalysisError } from '@/lib/sceneAnalysis/types'
import type { AppItem } from '@/types/editor'
import { appendSlidePathSegments, captureBoxCorners, drawSnapshotLabels } from './sceneCapture'

const DEFAULT_OFFSCREEN_POOL_LIMIT = 2

function captureLighting(
  environment: SceneEnvironmentLease
): Pick<WebGpuOffscreenRenderRequest, 'env' | 'postProcess' | 'outputUniforms'> {
  if (!environment.override) return { postProcess: { fxaaEnabled: false } }
  const { sample, output, texture } = environment.override
  const bounce = computeHomeBounceEnvironment(sample)
  const e = output.editorHomeColorToAP1.value.elements
  return {
    env: {
      environmentMap: texture,
      environmentRotation: new Matrix3().setFromMatrix4(
        new Matrix4().makeRotationFromEuler(new Euler(-Math.PI / 2, 0, -Math.PI / 2))
      ),
      backgroundColor: null,
      sunDirection: sample.sunDirectionWorld,
      sunColor: sample.directSunColor,
      sunIntensity: bounce.sunIntensity,
      skyColor: sample.skyColor,
      skyIntensity: 1,
      groundColor: bounce.groundColor,
      specularTint: sample.generalReflectionTint,
      waterTint: sample.waterReflectionTint,
      diffuseWeight: 0,
      envIntensity: bounce.envIntensity,
      dayWeight: bounce.dayWeight,
      todHour: sample.minute / 60,
      shCoefficients: bounce.shCoefficients,
      distanceMidColor: sample.distanceMidColor,
      distanceMidParams: [sample.distanceMidOffset, sample.distanceMidHardness, 1, 0],
      distanceFarColor: sample.distanceFarColor,
      distanceFarParams: [sample.distanceFarOffset, sample.distanceFarHardness, 1, 0],
    },
    outputUniforms: output,
    postProcess: {
      fxaaEnabled: false,
      toneMode: 3,
      exposure: computeHomeExposure(sample),
      filmSlope: sample.filmSlope,
      filmToe: sample.filmToe,
      filmShoulder: sample.filmShoulder,
      filmBlackClip: sample.filmBlackClip,
      homeGamma: sample.colorGamma,
      homeGrading: [sample.colorSaturation, sample.colorContrast, sample.colorSaturationMidtones],
      homeShadowOffset: sample.colorOffsetShadows,
      homeColorToAp1: [e[0], e[1], e[2], e[3], e[4], e[5], e[6], e[7], e[8]],
    },
  }
}

export interface OffscreenWebGpuBridge {
  isActive(): boolean
  renderOffscreenFrame?(
    request: WebGpuOffscreenRenderRequest
  ): Promise<WebGpuOffscreenRenderResult | null>
  releaseOffscreenResources?(): void
}

interface PooledOffscreenScheme {
  readonly schemeId: string
  readonly layer: FurnitureLayer
  readonly syncedItems: Map<string, AppItem>
  initialized: boolean
  tiersSynced: boolean
  needsFullReplace: boolean
  activeRefs: number
  pendingDispose: boolean
  tiersKey: string
  quality: ShadingQuality
}

export interface OffscreenSchemePoolOptions {
  getForegroundLayer: () => FurnitureLayer | null
  getRenderContext?: () => RenderContext | null
  getWebGpuBridge?: () => OffscreenWebGpuBridge | null
  getPoolLimit?: () => number
  getOpenSchemeIds?: () => readonly string[]
  getTiers?: () => FurnitureAssetSelection
  getShadingQuality?: () => ShadingQuality
  getFurnitureSize?: (gameId: number) => readonly [number, number, number] | null | undefined
  getFurnitureModelConfig?: (gameId: number) => FurnitureModelConfig | null | undefined
  getGrassItemInfo?: (gameId: number) => GrassFlattenItemInfo | null
  decoderPath?: string
  furnitureUrl?: string
  createLayer?: (context: RenderContext, options: FurnitureLayerOptions) => FurnitureLayer
  acquireGrassAsset?: (signal?: AbortSignal) => Promise<SharedHomeGrassAsset | null>
  releaseGrassAsset?: () => void
  buildGrassPayload?: typeof buildOffscreenGrassPayload
  frameCamera: (
    corners: readonly Vector3[],
    settings: AnalysisCamera | undefined,
    aspect: number,
    visibleBounds: Box3
  ) => Camera
}

function sameItemTransform(prev: AppItem, next: AppItem): boolean {
  return (
    prev.x === next.x &&
    prev.y === next.y &&
    prev.z === next.z &&
    prev.rotation.x === next.rotation.x &&
    prev.rotation.y === next.rotation.y &&
    prev.rotation.z === next.rotation.z &&
    prev.extra.Scale.X === next.extra.Scale.X &&
    prev.extra.Scale.Y === next.extra.Scale.Y &&
    prev.extra.Scale.Z === next.extra.Scale.Z
  )
}

function sameColorMap(
  prev: AppItem['extra']['ColorMap'],
  next: AppItem['extra']['ColorMap']
): boolean {
  if (prev === next) return true
  if (!prev || !next || Array.isArray(prev) || Array.isArray(next)) return false
  const prevKeys = Object.keys(prev)
  const nextKeys = Object.keys(next)
  if (prevKeys.length !== nextKeys.length) return false
  for (const key of prevKeys) {
    if (prev[key] !== next[key]) return false
  }
  return true
}

function buildSlidePathRoots(
  snapshot: AnalysisRenderSnapshot,
  wanted: ReadonlySet<string>,
  color?: string
) {
  const group = new Group()
  const owned: { dispose(): void }[] = []
  const bounds = new Box3()
  const framingPoints = new Map<string, Vector3[]>()
  const renderedItemIds: string[] = []
  let pathGeometry: BoxGeometry | undefined
  let pathMaterial: MeshBasicMaterial | undefined

  for (const item of snapshot.items) {
    if (!wanted.has(item.itemId) || !item.points || item.points.length <= 1) continue
    if (!pathGeometry) {
      pathGeometry = new BoxGeometry(1, 1, 1)
      owned.push(pathGeometry)
    }
    if (!pathMaterial) {
      pathMaterial = new MeshBasicMaterial({ color: color ?? '#a7b9cf' })
      owned.push(pathMaterial)
    }
    const rendered = appendSlidePathSegments(group, item.points, pathGeometry, pathMaterial)
    if (!rendered || !item.bounds) continue
    renderedItemIds.push(item.itemId)
    const box = new Box3(
      new Vector3(item.bounds.min.x, item.bounds.min.y, item.bounds.min.z),
      new Vector3(item.bounds.max.x, item.bounds.max.y, item.bounds.max.z)
    )
    bounds.union(box)
    framingPoints.set(item.itemId, captureBoxCorners(box))
  }

  return {
    group,
    hasSegments: group.children.length > 0,
    bounds,
    framingPoints,
    renderedItemIds,
    dispose() {
      for (const resource of owned) resource.dispose()
    },
  }
}

export interface OffscreenSchemePool {
  readonly poolCount: Ref<number>
  getModelBounds(gameId: number): Box3 | null
  ensureModelBounds(
    assetIds: readonly number[],
    signal: AbortSignal,
    schemeId?: string
  ): Promise<void>
  acquireSyncedLayer(
    schemeId: string,
    items: readonly AppItem[],
    signal: AbortSignal
  ): Promise<{ layer: FurnitureLayer; release(): void }>
  renderWebGpuOffscreen(
    snapshot: AnalysisRenderSnapshot,
    request: AnalysisViewRequest,
    task: AnalysisImageTask,
    environment: SceneEnvironmentLease
  ): Promise<AnalysisImageOutput | null>
  clearAll(): void
  dispose(): void
}

export function createOffscreenSchemePool(
  options: OffscreenSchemePoolOptions
): OffscreenSchemePool {
  const entries = new Map<string, PooledOffscreenScheme>()
  const boundsCache = new Map<number, Box3>()
  const poolCount = shallowRef(0)
  const scope = effectScope(true)
  let disposed = false
  let clearGeneration = 0
  let totalActiveRefs = 0
  let acquiredGrassLease = false

  const position = new Vector3()
  const scale = new Vector3()
  const rotation = new Euler()
  const quaternion = new Quaternion()

  function syncPoolCount() {
    poolCount.value = entries.size
    offscreenRenderPoolCount.value = entries.size
  }

  function resolvePoolLimit(): number {
    const raw = options.getPoolLimit?.()
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_OFFSCREEN_POOL_LIMIT
    return Math.max(0, Math.floor(raw))
  }

  function resolveTiers(): FurnitureAssetSelection {
    return options.getTiers?.() ?? { model: 'full', material: 'full' }
  }

  function resolveQuality(): ShadingQuality {
    return options.getShadingQuality?.() ?? 'original'
  }

  // Prune only unreferenced entries from the shared assetCache so offscreen eviction
  // never wipes warm idle batches or loaded models retained by the foreground layer.
  function pruneSharedAssetCache() {
    try {
      options.getForegroundLayer()?.getSharedAssets?.()?.assetCache?.clearUnused?.()
    } catch {
      // Ignore if foreground layer is already disposed.
    }
  }

  function releaseGrassLease() {
    if (!acquiredGrassLease) return
    acquiredGrassLease = false
    try {
      ;(options.releaseGrassAsset ?? releaseSharedHomeGrassAsset)()
    } catch {
      // Ignore release failures during teardown.
    }
  }

  function disposeEntry(entry: PooledOffscreenScheme) {
    entry.syncedItems.clear()
    try {
      entry.layer.dispose()
    } catch {
      // Layer may already be torn down on context disposal.
    }
  }

  function retireEntry(entry: PooledOffscreenScheme): boolean {
    if (entry.activeRefs > 0) {
      entry.pendingDispose = true
      return false
    }
    disposeEntry(entry)
    return true
  }

  function pinEntry(entry: PooledOffscreenScheme) {
    entry.activeRefs += 1
    totalActiveRefs += 1
  }

  function unpinEntry(entry: PooledOffscreenScheme, transient: boolean, startedClearGen: number) {
    entry.activeRefs = Math.max(0, entry.activeRefs - 1)
    totalActiveRefs = Math.max(0, totalActiveRefs - 1)

    if (entry.activeRefs === 0 && (transient || entry.pendingDispose)) {
      disposeEntry(entry)
      pruneSharedAssetCache()
    }

    if (
      totalActiveRefs === 0 &&
      entries.size === 0 &&
      (transient || startedClearGen !== clearGeneration || resolvePoolLimit() <= 0)
    ) {
      releaseGrassLease()
      options.getWebGpuBridge?.()?.releaseOffscreenResources?.()
    }
  }

  function evictToLimit(limit: number) {
    const safeLimit = Math.max(0, Math.floor(limit))
    let disposedAny = false
    while (entries.size > safeLimit) {
      const oldestKey = entries.keys().next().value
      if (oldestKey === undefined) break
      const oldest = entries.get(oldestKey)!
      entries.delete(oldestKey)
      if (retireEntry(oldest)) disposedAny = true
    }
    syncPoolCount()
    if (disposedAny) {
      pruneSharedAssetCache()
    }
    if (safeLimit === 0 && totalActiveRefs === 0 && entries.size === 0) {
      releaseGrassLease()
      options.getWebGpuBridge?.()?.releaseOffscreenResources?.()
    }
  }

  function clearAll() {
    clearGeneration += 1
    let disposedAny = false
    for (const entry of entries.values()) {
      if (retireEntry(entry)) disposedAny = true
    }
    entries.clear()
    boundsCache.clear()
    syncPoolCount()
    if (disposedAny) {
      pruneSharedAssetCache()
    }
    if (totalActiveRefs === 0) {
      releaseGrassLease()
      options.getWebGpuBridge?.()?.releaseOffscreenResources?.()
    }
  }

  function createLayerInstance(schemeId: string): PooledOffscreenScheme {
    const foreground = options.getForegroundLayer()
    const context = options.getRenderContext?.() ?? null
    if (!context) {
      throw new SceneAnalysisError('unavailable', 'Offscreen render context is unavailable')
    }
    const tiers = resolveTiers()
    const shadingQuality = resolveQuality()
    const sharedAssets = foreground?.getSharedAssets?.() ?? undefined
    const createOpts: FurnitureLayerOptions = {
      decoderPath: options.decoderPath ?? `${import.meta.env.BASE_URL}draco/`,
      tiers,
      shadingQuality,
      offscreen: true,
      ...(sharedAssets ? { sharedAssets } : {}),
    }
    const layer = options.createLayer
      ? options.createLayer(context, createOpts)
      : createFurnitureLayer(context, createOpts)

    return {
      schemeId,
      layer,
      syncedItems: new Map(),
      initialized: Boolean(sharedAssets),
      tiersSynced: false,
      needsFullReplace: true,
      activeRefs: 0,
      pendingDispose: false,
      tiersKey: `${tiers.model}:${tiers.material}`,
      quality: shadingQuality,
    }
  }

  async function ensureLayerInitialized(entry: PooledOffscreenScheme, signal?: AbortSignal) {
    if (!entry.initialized) {
      if (typeof entry.layer.setup === 'function') {
        await entry.layer.setup(
          options.furnitureUrl ?? `${import.meta.env.BASE_URL}assets/furniture-v3/`
        )
      }
      entry.initialized = true
    }

    if (!entry.tiersSynced) {
      if (typeof entry.layer.setTiers === 'function') {
        await entry.layer.setTiers(resolveTiers(), signal ? { signal } : undefined)
      }
      entry.tiersSynced = true
    }
  }

  function acquireEntry(
    schemeId: string,
    forceTransient = false
  ): { entry: PooledOffscreenScheme; transient: boolean; clearGen: number } {
    if (disposed) throw new SceneAnalysisError('cancelled', 'Offscreen scheme pool was disposed')

    const clearGen = clearGeneration
    const limit = resolvePoolLimit()
    const tiers = resolveTiers()
    const tiersKey = `${tiers.model}:${tiers.material}`
    const quality = resolveQuality()

    if (forceTransient || limit <= 0) {
      const transientEntry = createLayerInstance(schemeId)
      pinEntry(transientEntry)
      return { entry: transientEntry, transient: true, clearGen }
    }

    const existing = entries.get(schemeId)
    if (existing) {
      // Refresh LRU recency by moving to map tail.
      entries.delete(schemeId)
      if (existing.tiersKey !== tiersKey || existing.quality !== quality) {
        if (retireEntry(existing)) pruneSharedAssetCache()
      } else {
        entries.set(schemeId, existing)
        pinEntry(existing)
        return { entry: existing, transient: false, clearGen }
      }
    }

    const created = createLayerInstance(schemeId)
    pinEntry(created)
    entries.set(schemeId, created)
    evictToLimit(limit)
    return { entry: created, transient: false, clearGen }
  }

  function getModelBounds(gameId: number): Box3 | null {
    const fgBounds = options.getForegroundLayer()?.getModelBounds?.(gameId)
    if (fgBounds) return fgBounds.clone()
    for (const entry of entries.values()) {
      const pooledBounds = entry.layer.getModelBounds?.(gameId)
      if (pooledBounds) return pooledBounds.clone()
    }
    const cached = boundsCache.get(gameId)
    return cached ? cached.clone() : null
  }

  function cacheBoundsFromLayer(layer: FurnitureLayer, assetIds: readonly number[]) {
    for (const assetId of assetIds) {
      const box = layer.getModelBounds?.(assetId)
      if (box) boundsCache.set(assetId, box.clone())
    }
  }

  function matrixForItem(item: AppItem, layer: FurnitureLayer): Matrix4 {
    position.set(item.x, item.y, item.z)
    rotation.set(
      (-item.rotation.x * Math.PI) / 180,
      (-item.rotation.y * Math.PI) / 180,
      (item.rotation.z * Math.PI) / 180,
      'ZYX'
    )
    quaternion.setFromEuler(rotation)

    const rawSize = options.getFurnitureSize?.(item.gameId)
    const size = resolveFurnitureSize(
      item.gameId,
      rawSize ? [rawSize[0], rawSize[1], rawSize[2]] : [100, 100, 150]
    )
    const display = resolveDisplayGeometryInfo(item, {
      currentMode: 'model',
      getFurnitureSize: () => size,
      getModelConfig: (id) => options.getFurnitureModelConfig?.(id) ?? null,
      getModelBoundingBox: (id) => layer.getModelBounds?.(id) ?? getModelBounds(id),
    })
    applyScaleRenderCompensationToPositionInPlace(position, item, quaternion, display)
    scale.set(
      resolvePositiveScaleAxis(item.extra.Scale.Y),
      resolvePositiveScaleAxis(item.extra.Scale.X),
      resolvePositiveScaleAxis(item.extra.Scale.Z)
    )
    return new Matrix4().compose(position, quaternion, scale)
  }

  function buildFurnitureInstance(layer: FurnitureLayer, item: AppItem): FurnitureInstance | null {
    const config = layer.getConfig?.(item.gameId)
    if (!config) return null
    const instance: FurnitureInstance = {
      id: item.internalId,
      assetId: item.gameId,
      matrix: matrixForItem(item, layer),
      customData: resolveCustomData(config, decodeColorMapToGroupMap(item.extra.ColorMap)),
      state: resolveItemLampState(item.extra),
    }
    if (isSlidePathItem(item)) {
      instance.splinePoints = getSlidePathPoints(item)
    }
    return instance
  }

  async function syncLayerItems(
    entry: PooledOffscreenScheme,
    items: readonly AppItem[],
    signal: AbortSignal
  ): Promise<void> {
    await ensureLayerInitialized(entry, signal)

    // 过滤未收录的 gameId，避免未知家具导致整批预加载失败；缺失项将自然记入 missingItemIds。
    const targetMap = new Map<string, AppItem>()
    const uniqueAssetIds = new Set<number>()
    for (const item of items) {
      if (!entry.layer.getConfig?.(item.gameId)) continue
      targetMap.set(item.internalId, item)
      uniqueAssetIds.add(item.gameId)
    }

    const missingAssets: number[] = []
    for (const assetId of uniqueAssetIds) {
      if (
        !entry.layer.getModelBounds?.(assetId) &&
        !options.getForegroundLayer()?.getModelBounds?.(assetId)
      ) {
        missingAssets.push(assetId)
      }
    }
    if (missingAssets.length > 0 && typeof entry.layer.load === 'function') {
      try {
        await entry.layer.load(missingAssets, { signal })
        cacheBoundsFromLayer(entry.layer, missingAssets)
      } catch (error) {
        if (signal.aborted || !missingAssets.includes(SLIDE_PATH_GAME_ID)) {
          throw error
        }
        console.warn(
          '[OffscreenSchemePool] Slide path asset preload failed; falling back to schematic segments',
          error
        )
        uniqueAssetIds.delete(SLIDE_PATH_GAME_ID)
        for (const [id, item] of targetMap) {
          if (item.gameId === SLIDE_PATH_GAME_ID) targetMap.delete(id)
        }
        const retryAssets = missingAssets.filter((id) => id !== SLIDE_PATH_GAME_ID)
        if (retryAssets.length > 0) {
          await entry.layer.load(retryAssets, { signal })
          cacheBoundsFromLayer(entry.layer, retryAssets)
        }
      }
    }

    const prevMap = entry.syncedItems
    const removedIds: string[] = []
    const addedItems: AppItem[] = []
    const movedItems: AppItem[] = []
    const splineChangedItems: AppItem[] = []
    const dyedItems: AppItem[] = []
    const lampChangedItems: AppItem[] = []

    for (const prevId of prevMap.keys()) {
      if (!targetMap.has(prevId)) removedIds.push(prevId)
    }

    for (const [id, nextItem] of targetMap) {
      const prevItem = prevMap.get(id)
      if (!prevItem || prevItem.gameId !== nextItem.gameId) {
        if (prevItem) removedIds.push(id)
        addedItems.push(nextItem)
        continue
      }
      if (isSlidePathItem(nextItem) && !sameSlidePathPoints(prevItem, nextItem)) {
        splineChangedItems.push(nextItem)
      } else if (!sameItemTransform(prevItem, nextItem)) {
        movedItems.push(nextItem)
      }
      if (!sameColorMap(prevItem.extra.ColorMap, nextItem.extra.ColorMap)) dyedItems.push(nextItem)
      if (resolveItemLampState(prevItem.extra) !== resolveItemLampState(nextItem.extra)) {
        lampChangedItems.push(nextItem)
      }
    }

    const totalChanges =
      removedIds.length +
      addedItems.length +
      movedItems.length +
      splineChangedItems.length +
      dyedItems.length +
      lampChangedItems.length
    const useFullReplace =
      entry.needsFullReplace ||
      prevMap.size === 0 ||
      totalChanges > Math.max(64, prevMap.size >> 1) ||
      (lampChangedItems.length > 0 && typeof entry.layer.setInstanceState !== 'function')

    try {
      if (useFullReplace) {
        const instances: FurnitureInstance[] = []
        for (const item of targetMap.values()) {
          const instance = buildFurnitureInstance(entry.layer, item)
          if (instance) instances.push(instance)
        }
        await entry.layer.replaceAll(instances, { signal })
      } else if (totalChanges > 0) {
        if (removedIds.length > 0) {
          entry.layer.remove(removedIds)
        }
        const hasUpdateSplinePoints = typeof entry.layer.updateSplinePoints === 'function'
        const upsertItems = hasUpdateSplinePoints
          ? addedItems
          : [...addedItems, ...splineChangedItems]
        if (upsertItems.length > 0) {
          const upserts: FurnitureInstance[] = []
          for (const item of upsertItems) {
            const instance = buildFurnitureInstance(entry.layer, item)
            if (instance) upserts.push(instance)
          }
          if (upserts.length > 0) {
            await entry.layer.upsert(upserts, { signal })
          }
        }
        if (splineChangedItems.length > 0 && hasUpdateSplinePoints) {
          for (const item of splineChangedItems) {
            entry.layer.updateSplinePoints(
              item.internalId,
              getSlidePathPoints(item),
              matrixForItem(item, entry.layer)
            )
          }
        }
        if (movedItems.length > 0) {
          const matrixUpdates: { id: string; matrix: Matrix4 }[] = []
          for (const item of movedItems) {
            matrixUpdates.push({ id: item.internalId, matrix: matrixForItem(item, entry.layer) })
          }
          entry.layer.updateMatrices(matrixUpdates)
        }
        if (dyedItems.length > 0) {
          const dyeUpdates: { id: string; values: PaperCustomData }[] = []
          for (const item of dyedItems) {
            const config = entry.layer.getConfig?.(item.gameId)
            if (!config) continue
            dyeUpdates.push({
              id: item.internalId,
              values: resolveCustomData(config, decodeColorMapToGroupMap(item.extra.ColorMap)),
            })
          }
          if (dyeUpdates.length > 0) entry.layer.updateDyes(dyeUpdates)
        }
        if (lampChangedItems.length > 0 && typeof entry.layer.setInstanceState === 'function') {
          for (const item of lampChangedItems) {
            entry.layer.setInstanceState(item.internalId, resolveItemLampState(item.extra))
          }
        }
      }

      entry.needsFullReplace = false
    } catch (error) {
      // 增量同步若在中途（例如 remove 后 upsert 失败或取消）抛错，下一次强制走 replaceAll 重建完整实例。
      entry.syncedItems.clear()
      entry.needsFullReplace = true
      throw error
    }

    cacheBoundsFromLayer(entry.layer, [...uniqueAssetIds])
    prevMap.clear()
    for (const [id, item] of targetMap) prevMap.set(id, item)
  }

  async function ensureModelBounds(
    assetIds: readonly number[],
    signal: AbortSignal,
    schemeId?: string
  ): Promise<void> {
    if (disposed || assetIds.length === 0) return
    const missing = [...new Set(assetIds)].filter((id) => !getModelBounds(id))
    if (missing.length === 0) return

    const { entry, transient, clearGen } = acquireEntry(schemeId ?? '__bounds__', !schemeId)
    try {
      await ensureLayerInitialized(entry, signal)
      const supportedMissing = missing.filter((id) => Boolean(entry.layer.getConfig?.(id)))
      if (supportedMissing.length > 0 && typeof entry.layer.load === 'function') {
        await entry.layer.load(supportedMissing, { signal })
        cacheBoundsFromLayer(entry.layer, supportedMissing)
      }
    } finally {
      unpinEntry(entry, transient, clearGen)
    }
  }

  async function acquireSyncedLayer(
    schemeId: string,
    items: readonly AppItem[],
    signal: AbortSignal
  ): Promise<{ layer: FurnitureLayer; release(): void }> {
    const { entry, transient, clearGen } = acquireEntry(schemeId)
    let released = false
    const release = () => {
      if (released) return
      released = true
      unpinEntry(entry, transient, clearGen)
    }

    try {
      await syncLayerItems(entry, items, signal)
      return {
        layer: entry.layer,
        release,
      }
    } catch (error) {
      release()
      throw error
    }
  }

  async function renderWebGpuOffscreen(
    snapshot: AnalysisRenderSnapshot,
    request: AnalysisViewRequest,
    task: AnalysisImageTask,
    environment: SceneEnvironmentLease
  ): Promise<AnalysisImageOutput | null> {
    const webgpu = options.getWebGpuBridge?.()
    if (!webgpu?.isActive() || typeof webgpu.renderOffscreenFrame !== 'function') {
      return null
    }

    assertImageTask(task)
    if (disposed) throw new SceneAnalysisError('cancelled', 'Offscreen scheme pool was disposed')

    const width = request.width ?? 1024
    const height = request.height ?? 1024
    const wantedIds = new Set(request.itemIds)
    const schemeId = request.schemeId ?? '__offscreen__'
    const sourceSchemeItems = request.schemeItems ?? []
    const panelItems = sourceSchemeItems.filter((item) => wantedIds.has(item.internalId))

    const { entry, transient, clearGen } = acquireEntry(schemeId)
    let slidePaths: ReturnType<typeof buildSlidePathRoots> | null = null
    const restoredColors: Array<{
      mesh: {
        setColorAt(index: number, color: Color): void
        instanceColor?: { needsUpdate: boolean } | null
      }
      index: number
    }> = []

    try {
      await syncLayerItems(entry, panelItems, task.signal)
      entry.layer.setLampStateOverride?.(environment.lampMode)
      assertImageTask(task)

      const splineMeshes = entry.layer.getSplineMeshes?.()
      const resolveLayerInstance = (itemId: string, isSlide: boolean) => {
        if (isSlide) {
          const splineMesh = splineMeshes?.get(itemId)
          return splineMesh && splineMesh.count > 0 ? { mesh: splineMesh, index: 0 } : undefined
        }
        return entry.layer.getInstance(itemId)
      }

      const schematicSlidePathIds = new Set<string>()
      let hasNativeSlidePaths = false
      for (const item of snapshot.items) {
        if (!wantedIds.has(item.itemId) || !item.points || item.points.length <= 1) continue
        if (resolveLayerInstance(item.itemId, item.gameId === SLIDE_PATH_GAME_ID)) {
          hasNativeSlidePaths = true
        } else {
          schematicSlidePathIds.add(item.itemId)
        }
      }

      slidePaths = buildSlidePathRoots(snapshot, schematicSlidePathIds, request.color)
      const bounds = slidePaths.bounds.clone()
      const framingPoints = new Map<string, Vector3[]>(slidePaths.framingPoints)
      const renderedItemIds = [...slidePaths.renderedItemIds]
      const renderedSchematicIds = new Set(slidePaths.renderedItemIds)
      const missingItemIds: string[] = []
      const overrideColor = request.color ? new Color(request.color) : null

      for (const item of snapshot.items) {
        if (!wantedIds.has(item.itemId)) continue
        if (renderedSchematicIds.has(item.itemId)) continue
        if (schematicSlidePathIds.has(item.itemId)) {
          missingItemIds.push(item.itemId)
          continue
        }

        const instance = resolveLayerInstance(item.itemId, item.gameId === SLIDE_PATH_GAME_ID)
        if (!instance || !item.bounds) {
          missingItemIds.push(item.itemId)
          continue
        }

        if (overrideColor) {
          instance.mesh.setColorAt(instance.index, overrideColor)
          if (instance.mesh.instanceColor) instance.mesh.instanceColor.needsUpdate = true
          restoredColors.push({ mesh: instance.mesh, index: instance.index })
        }

        renderedItemIds.push(item.itemId)
        const box = new Box3(
          new Vector3(item.bounds.min.x, item.bounds.min.y, item.bounds.min.z),
          new Vector3(item.bounds.max.x, item.bounds.max.y, item.bounds.max.z)
        )
        bounds.union(box)
        const localBox = instance.mesh.geometry.boundingBox
        const isSplinePath = Boolean(item.points && item.points.length > 1)
        const corners =
          !isSplinePath && localBox && item.worldMatrix
            ? captureBoxCorners(localBox, new Matrix4().fromArray(item.worldMatrix))
            : captureBoxCorners(box)
        framingPoints.set(item.itemId, corners)
      }

      if (bounds.isEmpty()) {
        throw new SceneAnalysisError(
          'unavailable',
          'No captured models available; wait for model loading then retry'
        )
      }

      const focus = request.focusItemIds ? new Set(request.focusItemIds) : null
      const focusPoints = [...framingPoints].flatMap(([id, points]) =>
        !focus || focus.has(id) ? points : []
      )
      if (!focusPoints.length) {
        throw new SceneAnalysisError('invalid_input', 'Focus has no available bounds')
      }

      const clipBounds = environment.bounds ? bounds.clone().union(environment.bounds) : bounds
      const camera = options.frameCamera(focusPoints, request.camera, width / height, clipBounds)
      const size = sceneSampleSize(width, height, environment.antiAliasing)
      let grassPayload: HomeGrassPayload | null = null
      if (environment.grassEnabled) {
        const acquireGrass = options.acquireGrassAsset ?? acquireSharedHomeGrassAsset
        const asset = await acquireGrass(task.signal)
        if (asset) acquiredGrassLease = true
        assertImageTask(task)
        if (asset) {
          const build = options.buildGrassPayload ?? buildOffscreenGrassPayload
          grassPayload = build(
            asset,
            panelItems,
            options.getGrassItemInfo,
            environment.grassDistance
          )
        }
      }

      const quality = resolveQuality()
      const lights = environment.localLightingTier !== 'off'
      const roots = [...environment.roots]
      if (panelItems.length > 0) {
        if (entry.layer.root) roots.push(entry.layer.root)
        else {
          for (const mesh of entry.layer.batches.values()) roots.push(mesh)
        }
      }
      if (slidePaths?.hasSegments) roots.push(slidePaths.group)

      entry.layer.flush?.()
      entry.layer.beginRender?.(camera)
      let frame: WebGpuOffscreenRenderResult | null
      try {
        frame = await webgpu.renderOffscreenFrame({
          ...size,
          camera,
          roots,
          quality,
          ...captureLighting(environment),
          lights,
          localLights: lights ? (entry.layer.getLocalLights?.() ?? []) : [],
          localLightingTier: environment.localLightingTier,
          grassPayload,
          shadows: environment.shadows,
          shadowDistance: environment.shadowDistance,
          ao: environment.ao,
          antiAliasing: 'off',
          signal: task.signal,
        })
      } finally {
        entry.layer.endRender?.()
      }

      if (!frame) return null
      assertImageTask(task)

      if (
        frame.width !== size.width ||
        frame.height !== size.height ||
        frame.data.length !== size.width * size.height * 4
      )
        throw new SceneAnalysisError('unavailable', 'Unexpected offscreen frame dimensions')
      const { canvas, context } = resolveScenePixels(frame.data, size, width, height)

      if (request.labels) {
        drawSnapshotLabels(
          context,
          snapshot,
          request.labels,
          new Set(renderedItemIds),
          camera,
          width,
          height
        )
      }

      const blob = await canvasImage(canvas)
      assertImageTask(task)

      return {
        blob,
        width,
        height,
        details: {
          camera: {
            ...(camera.userData.analysis ?? {}),
            projection: 'perspective',
            position: camera.position.toArray(),
            near: 'near' in camera ? camera.near : 0.1,
            far: 'far' in camera ? camera.far : 10000,
          },
          itemIds: request.itemIds,
          renderedItemIds,
          missingItemIds,
          slidePaths: hasNativeSlidePaths && !slidePaths?.hasSegments ? 'native' : 'schematic',
          backend: 'webgpu-offscreen',
        },
      }
    } finally {
      if (restoredColors.length > 0) {
        const white = new Color(1, 1, 1)
        for (const item of restoredColors) {
          item.mesh.setColorAt(item.index, white)
          if (item.mesh.instanceColor) item.mesh.instanceColor.needsUpdate = true
        }
      }
      slidePaths?.dispose()
      unpinEntry(entry, transient, clearGen)
    }
  }

  scope.run(() => {
    if (options.getPoolLimit) {
      watch(
        () => resolvePoolLimit(),
        (nextLimit) => {
          if (!disposed) evictToLimit(nextLimit)
        }
      )
    }

    if (options.getOpenSchemeIds) {
      watch(
        () => options.getOpenSchemeIds!(),
        (openIds) => {
          if (disposed || entries.size === 0) return
          const openSet = new Set(openIds)
          let changed = false
          let disposedAny = false
          for (const schemeId of [...entries.keys()]) {
            if (!openSet.has(schemeId)) {
              const entry = entries.get(schemeId)!
              entries.delete(schemeId)
              if (retireEntry(entry)) disposedAny = true
              changed = true
            }
          }
          if (changed) syncPoolCount()
          if (disposedAny) pruneSharedAssetCache()
        }
      )
    }
  })

  registerOffscreenRenderReleaser(() => clearAll())
  syncPoolCount()

  return {
    poolCount,
    getModelBounds,
    ensureModelBounds,
    acquireSyncedLayer,
    renderWebGpuOffscreen,
    clearAll,
    dispose() {
      if (disposed) return
      disposed = true
      registerOffscreenRenderReleaser(null)
      scope.stop()
      clearAll()
    },
  }
}
