import { markRaw, ref, shallowRef } from 'vue'
import {
  BoxGeometry,
  Color,
  DynamicDrawUsage,
  Euler,
  InstancedMesh,
  Matrix4,
  Quaternion,
  Vector3,
} from 'three'
import { resolveCustomData } from '@nuan5-pro/render/furniture'
import type { FurnitureInstance, FurnitureLayer } from '@nuan5-pro/render'
import type { AppItem } from '@/types/editor'
import { useEditorStore } from '@/stores/editorStore'
import { useGameDataStore } from '@/stores/gameDataStore'
import { useLoadingStore } from '@/stores/loadingStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { readyFurnitureRender } from '@/composables/renderer/useFurnitureRender'
import { furnitureRender } from '@/composables/renderer/furnitureRenderState'
import { decodeColorMapToGroupMap } from '@/lib/scheme/colorMap'
import { resolveItemLampState, type LampCapableFurnitureLayer } from '@/lib/scheme/lampState'
import { resolvePositiveScaleAxis } from '@/lib/transform/matrixTransform'
import {
  applyScaleRenderCompensationToPositionInPlace,
  resolveDisplayGeometryInfo,
} from '@/lib/transform/scaleRenderCompensation'
import {
  getSlidePathPoints,
  isSlidePathItem,
  resolveFurnitureSize,
  sameSlidePathPoints,
  shouldRenderAsSlidePath,
  SLIDE_PATH_GAME_ID,
  withSlidePathWorldPoint,
} from '@/lib/geometry/slidePath'
import { invalidateScene } from '@/composables/viewport/useSceneInvalidate'
import { beginPhase, endPhase, markPendingFirstFrame, recordEvent } from '@/lib/perf/renderProfiler'
import { createBoxMaterial } from '@nuan5-pro/render'
import { nextInstancedPoolCapacity } from '@/lib/viewport/renderInstanceBudget'
import { diffRenderItems, selectRenderItems } from '@/composables/renderer/shared/renderItems'
import { retainInstances } from '@/composables/renderer/shared/retainInstances'

export const MODEL_FALLBACK_MESH_KEY = '-1'
const SPLINE_MESH_KEY_PREFIX = 'spline:'

function splineMeshKey(id: string): string {
  return `${SPLINE_MESH_KEY_PREFIX}${id}`
}

function hasLayerInstance(layer: FurnitureLayer, id: string): boolean {
  if (layer.getInstance(id)) return true
  return Boolean(layer.getSplineMeshes?.().has(id))
}

function collectLayerInstanceIds(layer: FurnitureLayer): string[] {
  const ids: string[] = []
  for (const assetId of layer.batches.keys()) {
    const batch = layer.getBatchInstances(assetId)
    // Remove from the tail to avoid copying slots in a discarded batch.
    for (let i = batch.length - 1; i >= 0; i--) {
      ids.push(batch[i]!)
    }
  }
  const splineMeshes = layer.getSplineMeshes?.()
  if (splineMeshes) {
    for (const id of splineMeshes.keys()) {
      ids.push(id)
    }
  }
  return ids
}

/** Unique-asset threshold above which full scene loads stream progressively in camera-prioritized chunks. */
export const PROGRESSIVE_STREAM_ASSET_THRESHOLD = 16

const PROGRESSIVE_FIRST_FLUSH_COUNT = 16
const PROGRESSIVE_NEXT_FLUSH_COUNT = 48
const PROGRESSIVE_FLUSH_INTERVAL_MS = 350
const PROGRESSIVE_LOAD_CONCURRENCY = 12
const ATOMIC_LOAD_CONCURRENCY = 12
const PROGRESS_REPORT_THROTTLE_MS = 80
const BEHIND_CAMERA_PRIORITY_PENALTY = 100_000
const MAX_FOOTPRINT_PRIORITY_BONUS = 800

export interface ModelStreamCameraPose {
  readonly position: readonly [number, number, number]
  readonly target: readonly [number, number, number]
}

/**
 * Order unique furniture asset IDs so in-frustum, near-camera, and larger anchor landmarks
 * load and appear first while distant / behind-camera types stream in subsequent chunks.
 */
export function prioritizeAssetIdsForCamera(
  assetIds: readonly number[],
  items: readonly AppItem[],
  cameraPose: ModelStreamCameraPose | null | undefined,
  getFurnitureSize?: (gameId: number) => readonly [number, number, number] | null | undefined
): number[] {
  if (assetIds.length <= 1 || !cameraPose) return [...assetIds]

  const [camX, camY, camZ] = cameraPose.position
  const [tgtX, tgtY, tgtZ] = cameraPose.target
  const fx = tgtX - camX
  const fy = tgtY - camY
  const fz = tgtZ - camZ
  const fLen = Math.hypot(fx, fy, fz)
  const hasForward = fLen > 1e-4
  const fwdX = hasForward ? fx / fLen : 0
  const fwdY = hasForward ? fy / fLen : 0
  const fwdZ = hasForward ? fz / fLen : 0

  const wanted = new Set(assetIds)
  const bestScore = new Map<number, number>()
  const footprintBonus = new Map<number, number>()

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    if (!wanted.has(item.gameId)) continue

    // Item data Y is negated relative to Three.js world space (root group has scale=[1, -1, 1]).
    const dx = item.x - camX
    const dy = -item.y - camY
    const dz = item.z - camZ
    const dist = Math.hypot(dx, dy, dz)

    let bonus = footprintBonus.get(item.gameId)
    if (bonus === undefined) {
      const sz = getFurnitureSize?.(item.gameId)
      const maxDim = sz ? Math.max(sz[0], sz[1], sz[2]) : 100
      bonus = Math.min(maxDim * 0.5, MAX_FOOTPRINT_PRIORITY_BONUS)
      footprintBonus.set(item.gameId, bonus)
    }

    const inFront = !hasForward || dx * fwdX + dy * fwdY + dz * fwdZ >= -50
    const score = (inFront ? 0 : BEHIND_CAMERA_PRIORITY_PENALTY) + dist - bonus
    const prev = bestScore.get(item.gameId)
    if (prev === undefined || score < prev) bestScore.set(item.gameId, score)
  }

  return [...assetIds].sort(
    (a, b) => (bestScore.get(a) ?? Infinity) - (bestScore.get(b) ?? Infinity)
  )
}

function matricesApproxEqual(a: Matrix4, b: Matrix4, eps = 1e-5): boolean {
  const ea = a.elements
  const eb = b.elements
  for (let i = 0; i < 16; i++) {
    if (Math.abs(ea[i]! - eb[i]!) > eps) return false
  }
  return true
}

function yieldStreamFrame(): Promise<void> {
  if (typeof requestAnimationFrame === 'function') {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()))
  }
  return Promise.resolve()
}

function sameItemTransform(prev: AppItem | undefined, next: AppItem): boolean {
  if (!prev) return false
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

function sameCustomData(prev: ArrayLike<number>, next: ArrayLike<number>): boolean {
  if (prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i++) {
    if (prev[i] !== next[i]) return false
  }
  return true
}

export function useModelMode() {
  const editorStore = useEditorStore()
  const gameDataStore = useGameDataStore()
  const loadingStore = useLoadingStore()
  const settingsStore = useSettingsStore()
  const meshMap = shallowRef(new Map<string, InstancedMesh>())
  const indexToIdMap = shallowRef(new Map<number, string>())
  const idToIndexMap = shallowRef(new Map<string, number>())
  const meshToLocalIndexMap = shallowRef(new Map<InstancedMesh, Map<number, string>>())
  const internalIdToMeshInfo = shallowRef(
    new Map<string, { meshKey: string; localIndex: number }>()
  )
  const fallbackMesh = shallowRef<InstancedMesh | null>(null)
  const fallbackGeometry = new BoxGeometry(1, 1, 1).translate(0, 0, 0.5)
  const position = new Vector3()
  const scale = new Vector3()
  const rotation = new Euler()
  const quaternion = new Quaternion()
  const previewInverse = new Matrix4()
  let controller = new AbortController()
  let loadingSession: number | undefined
  let scheme: typeof editorStore.activeScheme = null
  let profile = ''
  let previous = new Map<string, AppItem>()
  let renderVersion = -1
  let renderScope: ReadonlySet<string> | null | undefined
  let renderWasCapped = false
  let structureChanged = true
  let matricesChanged = true
  let matricesApplied = true
  let splineChanged = false
  let projectionDirty = false
  let changedItems: AppItem[] = []
  const failedAssets = new Set<number>()
  const slidePathAssetFailed = ref(false)
  const lastPreviewMatrices = new Map<string, Matrix4>()
  let activeSlidePathPreviewId: string | null = null

  function markAssetFailed(assetId: number) {
    failedAssets.add(assetId)
    if (assetId === SLIDE_PATH_GAME_ID) slidePathAssetFailed.value = true
  }

  function clearAssetFailed(assetId: number) {
    failedAssets.delete(assetId)
    if (assetId === SLIDE_PATH_GAME_ID) slidePathAssetFailed.value = false
  }

  function clearAllFailedAssets() {
    failedAssets.clear()
    slidePathAssetFailed.value = false
  }

  function matrixFor(item: AppItem, model: boolean): Matrix4 {
    position.set(item.x, item.y, item.z)
    rotation.set(
      (-item.rotation.x * Math.PI) / 180,
      (-item.rotation.y * Math.PI) / 180,
      (item.rotation.z * Math.PI) / 180,
      'ZYX'
    )
    quaternion.setFromEuler(rotation)
    const size = resolveFurnitureSize(
      item.gameId,
      gameDataStore.getFurnitureSize(item.gameId) ?? [100, 100, 150]
    )
    const display = model
      ? resolveDisplayGeometryInfo(item, {
          currentMode: 'model',
          getFurnitureSize: () => size,
          getModelConfig: (id) => gameDataStore.getFurnitureModelConfig(id),
          getModelBoundingBox: (id) => furnitureRender.value?.getModelBounds(id) ?? null,
        })
      : { sizeX: size[0], sizeY: size[1] }
    applyScaleRenderCompensationToPositionInPlace(position, item, quaternion, display)
    scale.set(
      resolvePositiveScaleAxis(item.extra.Scale.Y),
      resolvePositiveScaleAxis(item.extra.Scale.X),
      resolvePositiveScaleAxis(item.extra.Scale.Z)
    )
    if (!model) scale.multiply(new Vector3(...size))
    return new Matrix4().compose(position, quaternion, scale)
  }

  function buildRenderInstance(layer: FurnitureLayer, item: AppItem): FurnitureInstance {
    const instance: FurnitureInstance = {
      id: item.internalId,
      assetId: item.gameId,
      matrix: matrixFor(item, true),
      customData: resolveCustomData(
        layer.getConfig(item.gameId)!,
        decodeColorMapToGroupMap(item.extra.ColorMap)
      ),
      state: resolveItemLampState(item.extra),
    }
    if (isSlidePathItem(item)) {
      instance.splinePoints = getSlidePathPoints(item)
    }
    return instance
  }

  function rebuildFallback(fallback: readonly AppItem[]) {
    const capacity = nextInstancedPoolCapacity(
      fallback.length,
      fallbackMesh.value?.instanceMatrix.count ?? 0
    )
    if (!fallbackMesh.value || capacity > fallbackMesh.value.instanceMatrix.count) {
      const old = fallbackMesh.value
      if (old) {
        old.dispose()
        ;(old.material as any).dispose()
      }
      const material = createBoxMaterial(0.9)
      // Expose uColor + opacity so WebGPU renders placeholder boxes natively via standard translucent pass.
      material.uniforms.uColor = { value: new Color(0xdce6f2) }
      material.opacity = 0.78
      const mesh = new InstancedMesh(fallbackGeometry, material, Math.max(32, capacity))
      mesh.instanceMatrix.setUsage(DynamicDrawUsage)
      mesh.matrixAutoUpdate = false
      mesh.matrixWorldNeedsUpdate = true
      mesh.visible = false
      fallbackMesh.value = markRaw(mesh)
    }
    fallbackMesh.value.count = fallback.length
    fallbackMesh.value.visible = fallback.length > 0
    fallback.forEach((item, index) => {
      fallbackMesh.value!.setMatrixAt(index, matrixFor(item, false))
      fallbackMesh.value!.setColorAt(index, new Color(1, 1, 1))
    })
    fallbackMesh.value.instanceMatrix.needsUpdate = true
    if (fallbackMesh.value.instanceColor) fallbackMesh.value.instanceColor.needsUpdate = true
    fallbackMesh.value.computeBoundingSphere()
    if (fallbackMesh.value.parent) {
      fallbackMesh.value.updateWorldMatrix(true, false)
    }
  }

  function syncSplineMeshMapping(layer: FurnitureLayer, id: string) {
    const splineMeshes = layer.getSplineMeshes?.()
    const key = splineMeshKey(id)
    const oldMesh = meshMap.value.get(key)
    const nextMesh = splineMeshes?.get(id)

    if (!nextMesh || nextMesh.count === 0) {
      if (oldMesh) {
        meshToLocalIndexMap.value.delete(oldMesh)
        meshMap.value.delete(key)
      }
      if (internalIdToMeshInfo.value.get(id)?.meshKey === key) {
        internalIdToMeshInfo.value.delete(id)
      }
      return
    }

    const rawMesh = markRaw(nextMesh)
    if (oldMesh && oldMesh !== rawMesh) {
      meshToLocalIndexMap.value.delete(oldMesh)
    }
    meshMap.value.set(key, rawMesh)
    meshToLocalIndexMap.value.set(rawMesh, new Map([[0, id]]))
    internalIdToMeshInfo.value.set(id, { meshKey: key, localIndex: 0 })
    if (!idToIndexMap.value.has(id)) {
      const nextIndex = indexToIdMap.value.size
      indexToIdMap.value.set(nextIndex, id)
      idToIndexMap.value.set(id, nextIndex)
    }
  }

  function applySplinePoints(layer: FurnitureLayer, id: string, item: AppItem): boolean {
    if (typeof layer.updateSplinePoints !== 'function') return false
    const updated = layer.updateSplinePoints(id, getSlidePathPoints(item), matrixFor(item, true))
    if (!updated) return false
    syncSplineMeshMapping(layer, id)
    return true
  }

  function syncMappings(items: readonly AppItem[], fallback: readonly AppItem[]) {
    const layer = furnitureRender.value!
    const nextMeshMap = new Map([...layer.batches].map(([id, mesh]) => [String(id), markRaw(mesh)]))
    const splineMeshes = layer.getSplineMeshes?.()
    const local = new Map<InstancedMesh, Map<number, string>>()
    const info = new Map<string, { meshKey: string; localIndex: number }>()
    const ids = new Map<number, string>(),
      indexes = new Map<string, number>()
    fallback.forEach((item, index) => {
      info.set(item.internalId, { meshKey: MODEL_FALLBACK_MESH_KEY, localIndex: index })
    })
    for (const item of items) {
      const splineMesh = splineMeshes?.get(item.internalId)
      if (splineMesh) {
        if (splineMesh.count > 0) {
          const key = splineMeshKey(item.internalId)
          const rawMesh = markRaw(splineMesh)
          nextMeshMap.set(key, rawMesh)
          info.set(item.internalId, { meshKey: key, localIndex: 0 })
          local.set(rawMesh, new Map([[0, item.internalId]]))
          indexes.set(item.internalId, ids.size)
          ids.set(ids.size, item.internalId)
        }
        continue
      }
      const instance = layer.getInstance(item.internalId)
      const fallbackInfo = info.get(item.internalId)
      const mesh = instance?.mesh ?? (fallbackInfo ? fallbackMesh.value : null)
      const index = instance?.index ?? fallbackInfo?.localIndex
      if (!mesh || index === undefined) continue
      if (instance) info.set(item.internalId, { meshKey: String(item.gameId), localIndex: index })
      let map = local.get(mesh)
      if (!map) {
        map = new Map()
        local.set(mesh, map)
      }
      map.set(index, item.internalId)
      indexes.set(item.internalId, ids.size)
      ids.set(ids.size, item.internalId)
    }
    meshMap.value = nextMeshMap
    indexToIdMap.value = ids
    idToIndexMap.value = indexes
    meshToLocalIndexMap.value = local
    internalIdToMeshInfo.value = info
  }

  function syncChangedModels(changes: ReadonlyMap<string, AppItem | null>) {
    const layer = furnitureRender.value!
    const splineMeshes = layer.getSplineMeshes?.()
    const affected = new Set<number>()
    const affectedSplines = new Set<string>()
    for (const [id, item] of changes) {
      const old = previous.get(id)
      if (old) affected.add(old.gameId)
      if (item) affected.add(item.gameId)
      if (
        (old && isSlidePathItem(old)) ||
        (item && isSlidePathItem(item)) ||
        meshMap.value.has(splineMeshKey(id)) ||
        splineMeshes?.has(id)
      ) {
        affectedSplines.add(id)
      }
      const index = idToIndexMap.value.get(id)
      if (!item && index !== undefined) {
        const last = indexToIdMap.value.size - 1
        const moved = indexToIdMap.value.get(last)!
        if (index !== last) {
          indexToIdMap.value.set(index, moved)
          idToIndexMap.value.set(moved, index)
        }
        indexToIdMap.value.delete(last)
        idToIndexMap.value.delete(id)
        internalIdToMeshInfo.value.delete(id)
      } else if (item && index === undefined) {
        const next = indexToIdMap.value.size
        indexToIdMap.value.set(next, id)
        idToIndexMap.value.set(id, next)
      }
      if (item) previous.set(id, item)
      else previous.delete(id)
    }
    for (const id of affected) {
      const key = String(id)
      const old = meshMap.value.get(key)
      if (old) {
        meshToLocalIndexMap.value.delete(old)
      }
      const ids = layer.getBatchInstances(id)
      if (!ids.length) {
        meshMap.value.delete(key)
        continue
      }
      const mesh = markRaw(layer.getInstance(ids[0]!)!.mesh)
      const local = new Map<number, string>()
      ids.forEach((instanceId, index) => {
        local.set(index, instanceId)
        internalIdToMeshInfo.value.set(instanceId, { meshKey: key, localIndex: index })
      })
      meshMap.value.set(key, mesh)
      meshToLocalIndexMap.value.set(mesh, local)
    }
    for (const id of affectedSplines) {
      syncSplineMeshMapping(layer, id)
    }
  }

  // Remove only obsolete instances before asynchronous preparation. Existing batches stay visible.
  function retainItems(items: readonly AppItem[]) {
    cancelPending()
    const layer = furnitureRender.value
    if (!layer || editorStore.activeScheme !== scheme) {
      hideInstances()
      return
    }
    const desired = new Set(items.map((item) => item.internalId))
    const removed = collectLayerInstanceIds(layer).filter((id) => !desired.has(id))
    projectionDirty = true
    const removesFallback = [...internalIdToMeshInfo.value].some(
      ([id, info]) =>
        info.meshKey === MODEL_FALLBACK_MESH_KEY &&
        (!desired.has(id) || hasLayerInstance(layer, id))
    )
    // Pure expansion needs no matrix rewrite or remapping of the retained projection.
    if (!removed.length && !removesFallback) return
    layer.remove(removed)
    const fallbackIndices = new Map<number, string>()
    const desiredFallback = new Set<string>()
    for (const [id, info] of internalIdToMeshInfo.value) {
      if (info.meshKey !== MODEL_FALLBACK_MESH_KEY) continue
      fallbackIndices.set(info.localIndex, id)
      if (desired.has(id) && !hasLayerInstance(layer, id)) desiredFallback.add(id)
    }
    const fallback = fallbackMesh.value
      ? [...retainInstances(fallbackMesh.value, fallbackIndices, desiredFallback).values()].map(
          (id) => previous.get(id)!
        )
      : []
    if (fallbackMesh.value) fallbackMesh.value.visible = fallbackMesh.value.count > 0
    const retained = items.filter(
      (item) => hasLayerInstance(layer, item.internalId) || desiredFallback.has(item.internalId)
    )
    syncMappings(retained, fallback)
    const visible = new Set(retained.map((item) => item.internalId))
    previous = new Map([...previous].filter(([id]) => visible.has(id)))
    invalidateScene({ shadows: true })
  }

  async function rebuild(options?: {
    items?: readonly AppItem[]
    isStale?: () => boolean
    getCameraPose?: () => ModelStreamCameraPose | null
    onProgressiveCommit?: () => void
  }): Promise<boolean> {
    const rebuildStart = beginPhase('model.rebuild.total')
    const current = editorStore.activeScheme
    const scope = editorStore.renderItemIds ?? null
    const items = options?.items ?? selectRenderItems(current?.items.value ?? [], scope)
    const isCapped = scope === null && (current?.items.value.length ?? 0) > items.length
    const scopeOrCapChanged = scope !== renderScope || isCapped !== renderWasCapped

    if (current !== scheme) {
      hideInstances()
    } else if (scopeOrCapChanged) {
      retainItems(items)
    } else {
      cancelPending()
    }

    controller = new AbortController()
    const signal = controller.signal
    const version = editorStore.sceneVersion
    const selection = {
      model: settingsStore.settings.modelAssetProfile,
      material: settingsStore.settings.materialAssetProfile,
    }
    const key = `${selection.model}:${selection.material}:${gameDataStore.furnitureDBRevision}`
    const stale = () =>
      signal.aborted ||
      options?.isStale?.() ||
      editorStore.activeScheme !== current ||
      (editorStore.renderItemIds ?? null) !== scope ||
      editorStore.sceneVersion !== version

    let session = furnitureRender.value
      ? undefined
      : loadingStore.startLoading('model', 2, 'parallel')
    loadingSession = session
    try {
      const layer = await readyFurnitureRender()
      if (stale()) return false
      const resuming = !layer.root.visible
      const scopeChanged = scope !== renderScope
      const needsVisibilityDiff = projectionDirty || scopeChanged || isCapped || renderWasCapped
      let changes: ReadonlyMap<string, AppItem | null> | null = null
      if (current === scheme && key === profile && current) {
        if (needsVisibilityDiff) {
          changes = diffRenderItems(previous, items)
        } else {
          const rawChanges = editorStore.getRenderChanges(current.id, renderVersion)
          if (rawChanges !== null) {
            if (scope === null) {
              changes = rawChanges
            } else {
              // Hidden groups exist, but the hidden set itself did not change: filter in O(|changed|).
              const filtered = new Map<string, AppItem | null>()
              for (const [id, item] of rawChanges) {
                if (item && scope.has(id)) {
                  filtered.set(id, item)
                } else if (previous.has(id)) {
                  filtered.set(id, null)
                }
              }
              changes = filtered
            }
          } else if (scope !== null) {
            changes = diffRenderItems(previous, items)
          }
        }
      }

      if (
        !resuming &&
        changes &&
        [...changes].every(
          ([id, item]) =>
            item &&
            previous.get(id)?.gameId === item.gameId &&
            (hasLayerInstance(layer, id) ||
              internalIdToMeshInfo.value.get(id)?.meshKey === MODEL_FALLBACK_MESH_KEY)
        )
      ) {
        const incStart = beginPhase('model.rebuild.incremental')
        const matrices = []
        const dyes = []
        const lampStates: Array<{ id: string; item: AppItem; state: number | undefined }> = []
        const splineUpdates: Array<{ id: string; item: AppItem }> = []
        let fallbackMatricesDirty = false
        let anyTransformChanged = false
        changedItems = []
        for (const [id, item] of changes) {
          if (!item) continue
          const prev = previous.get(id)
          changedItems.push(item)
          const hasInstance = hasLayerInstance(layer, id)
          if (hasInstance) {
            const splinePointsChanged = isSlidePathItem(item) && !sameSlidePathPoints(prev, item)
            if (splinePointsChanged) {
              anyTransformChanged = true
              splineUpdates.push({ id, item })
            } else if (!sameItemTransform(prev, item)) {
              anyTransformChanged = true
              const nextMatrix = matrixFor(item, true)
              const appliedPreview = lastPreviewMatrices.get(id)
              if (!appliedPreview || !matricesApproxEqual(appliedPreview, nextMatrix)) {
                matrices.push({ id, matrix: nextMatrix })
              }
            }
            if (!prev || prev.extra.ColorMap !== item.extra.ColorMap) {
              const config = layer.getConfig(item.gameId)!
              const nextValues = resolveCustomData(
                config,
                decodeColorMapToGroupMap(item.extra.ColorMap)
              )
              const prevValues = prev
                ? resolveCustomData(config, decodeColorMapToGroupMap(prev.extra.ColorMap))
                : null
              if (!prevValues || !sameCustomData(prevValues, nextValues)) {
                dyes.push({ id, values: nextValues })
              }
            }
            const nextLampState = resolveItemLampState(item.extra)
            const prevLampState = prev ? resolveItemLampState(prev.extra) : undefined
            if (!prev || prevLampState !== nextLampState) {
              lampStates.push({ id, item, state: nextLampState })
            }
          } else {
            const info = internalIdToMeshInfo.value.get(id)
            if (
              info?.meshKey === MODEL_FALLBACK_MESH_KEY &&
              fallbackMesh.value &&
              !sameItemTransform(prev, item)
            ) {
              anyTransformChanged = true
              fallbackMesh.value.setMatrixAt(info.localIndex, matrixFor(item, false))
              fallbackMatricesDirty = true
            }
          }
          previous.set(id, item)
        }
        lastPreviewMatrices.clear()
        if (matrices.length > 0) layer.updateMatrices(matrices)
        if (dyes.length > 0) layer.updateDyes(dyes)
        if (splineUpdates.length > 0) {
          if (typeof layer.updateSplinePoints === 'function') {
            for (const { id, item } of splineUpdates) {
              applySplinePoints(layer, id, item)
            }
          } else {
            await layer.upsert(
              splineUpdates.map(({ item }) => buildRenderInstance(layer, item)),
              { signal }
            )
            if (stale()) return false
            for (const { id } of splineUpdates) {
              syncSplineMeshMapping(layer, id)
            }
          }
        }
        if (lampStates.length > 0) {
          const lampLayer = layer as LampCapableFurnitureLayer
          if (typeof lampLayer.setInstanceState === 'function') {
            for (const { id, state } of lampStates) {
              lampLayer.setInstanceState(id, state)
            }
          } else {
            await layer.upsert(
              lampStates.map(({ item }) => buildRenderInstance(layer, item)),
              { signal }
            )
            if (stale()) return false
          }
        }
        if (fallbackMatricesDirty && fallbackMesh.value) {
          fallbackMesh.value.instanceMatrix.needsUpdate = true
          fallbackMesh.value.computeBoundingSphere()
        }
        renderVersion = version
        renderScope = scope
        renderWasCapped = isCapped
        structureChanged = projectionDirty
        matricesChanged = anyTransformChanged
        matricesApplied = matrices.length > 0 || fallbackMatricesDirty || splineUpdates.length > 0
        splineChanged = splineUpdates.length > 0
        projectionDirty = false
        endPhase('model.rebuild.incremental', incStart)
        endPhase('model.rebuild.total', rebuildStart)
        return true
      }
      // Structural model edits rebuild only the affected batches' slot maps. The
      // scene-wide snapshot path remains for imports, tier changes and fallbacks.
      if (
        !resuming &&
        changes &&
        [...changes].every(
          ([id, item]) =>
            (!previous.has(id) || hasLayerInstance(layer, id)) &&
            (!item || (!!layer.getConfig(item.gameId) && !failedAssets.has(item.gameId)))
        )
      ) {
        const items = [...changes.values()].filter((item): item is AppItem => !!item)
        try {
          const assetIds = [...new Set(items.map((item) => item.gameId))]
          if (projectionDirty && assetIds.length) {
            session = loadingStore.startLoading('model', assetIds.length * 2, 'parallel')
            loadingSession = session
          }
          let loaded = 0,
            prepared = 0
          const incLoadStart = beginPhase('model.layer.load')
          await layer.load(assetIds, {
            signal,
            onProgress: ({ phase, completed }) => {
              if (stale() || session === undefined) return
              if (phase === 'loading') loaded = completed
              else if (phase === 'preparing') prepared = completed
              loadingStore.setPhase(
                loaded < assetIds.length ? 'network' : 'shaders',
                assetIds.length * 2,
                session
              )
              loadingStore.updateParallelProgress(loaded, prepared, 0, session)
            },
          })
          endPhase('model.layer.load', incLoadStart)
          if (stale()) return false
          layer.remove([...changes].filter(([, item]) => !item).map(([id]) => id))
          const incUpsertStart = beginPhase('model.layer.upsert')
          await layer.upsert(
            items.map((item) => buildRenderInstance(layer, item)),
            { signal }
          )
          endPhase('model.layer.upsert', incUpsertStart)
          if (stale()) return false
          syncChangedModels(changes)
          renderVersion = version
          renderScope = scope
          renderWasCapped = isCapped
          structureChanged = true
          matricesChanged = true
          matricesApplied = true
          splineChanged = false
          projectionDirty = false
          if (session !== undefined) loadingStore.finishLoading(session)
          endPhase('model.rebuild.total', rebuildStart)
          invalidateScene()
          return true
        } catch (error) {
          if (stale()) return false
          console.warn('[ModelMode] Incremental asset load failed; rebuilding with fallback', error)
        }
      }
      structureChanged = true
      matricesChanged = true
      matricesApplied = true
      splineChanged = false
      let models = items.filter((item) => layer.getConfig(item.gameId))
      const fallback = items.filter((item) => !layer.getConfig(item.gameId))
      // A cancelled build may have changed layer slots without publishing its snapshot.
      const changed = models.filter(
        (item) =>
          previous.get(item.internalId) !== item || !hasLayerInstance(layer, item.internalId)
      )
      const tierChange = current === scheme && key !== profile
      const replace = current !== scheme
      const assetIds = [...new Set((replace ? models : changed).map((item) => item.gameId))]
      const totalAssets = tierChange
        ? new Set(models.map((item) => item.gameId)).size
        : assetIds.length
      session = loadingStore.startLoading('model', totalAssets * 2, 'parallel')
      loadingSession = session
      let preloaded = false
      let loadedAssets = 0
      let preparedAssets = 0
      let progressTotal = totalAssets
      let lastReportedPhase: 'network' | 'shaders' | null = null
      let lastProgressReportAt = -Infinity
      const reportProgress = (force = false) => {
        if (stale() || session === undefined || progressTotal <= 0) return
        const nextPhase: 'network' | 'shaders' =
          loadedAssets < progressTotal ? 'network' : 'shaders'
        const isFinal = loadedAssets >= progressTotal && preparedAssets >= progressTotal
        const shouldThrottle = progressTotal > PROGRESSIVE_STREAM_ASSET_THRESHOLD
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
        if (
          shouldThrottle &&
          !force &&
          !isFinal &&
          nextPhase === lastReportedPhase &&
          now - lastProgressReportAt < PROGRESS_REPORT_THROTTLE_MS
        ) {
          return
        }
        lastProgressReportAt = now
        lastReportedPhase = nextPhase
        loadingStore.setPhase(nextPhase, progressTotal * 2, session)
        loadingStore.updateParallelProgress(
          loadedAssets,
          preparedAssets,
          failedAssets.size,
          session
        )
      }
      const task = {
        signal,
        onProgress: (progress: { phase: string; completed: number; total: number }) => {
          // Resource/preparation counts are assets; ready counts are instances.
          if (stale() || session === undefined || progress.total <= 0 || progress.phase === 'ready')
            return
          // Preloads already prepared the retained batches; assembly only rechecks them.
          if (preloaded) return
          progressTotal = progress.total
          if (progress.phase === 'loading') loadedAssets = progress.completed
          else preparedAssets = progress.completed
          reportProgress()
        },
      }
      // The old scheme is hidden. Remove its instances without discarding
      // same-tier assets/programs, so preloading and replacement share one store.
      if (replace) {
        const ids = collectLayerInstanceIds(layer)
        if (ids.length) layer.remove(ids)
      }
      if (stale()) return false
      let tierFallback = false
      if (key !== profile) {
        try {
          await layer.setTiers(selection, task)
        } catch (error) {
          if (stale()) return false
          // A single missing asset in the target tier fails setTiers() atomically.
          // Clear live instances, switch the empty layer tier, and retry per-asset with fallback.
          console.warn('[ModelMode] Tier switch failed; retrying per-asset with fallback', error)
          const ids = collectLayerInstanceIds(layer)
          if (ids.length) layer.remove(ids)
          await layer.setTiers(selection, { signal })
          if (stale()) return false
          tierFallback = true
        }
      }
      const fullReplace = replace || tierFallback
      if (fullReplace) {
        clearAllFailedAssets()
        lastPreviewMatrices.clear()
      }
      const rawLoadAssetIds = tierFallback
        ? [...new Set(models.map((item) => item.gameId))]
        : assetIds
      const loadAssetIds =
        rawLoadAssetIds.length > PROGRESSIVE_STREAM_ASSET_THRESHOLD
          ? prioritizeAssetIdsForCamera(rawLoadAssetIds, models, options?.getCameraPose?.(), (id) =>
              gameDataStore.getFurnitureSize(id)
            )
          : rawLoadAssetIds
      if (loadAssetIds.length) {
        progressTotal = loadAssetIds.length
        loadedAssets = 0
        preparedAssets = 0
        lastReportedPhase = 'network'
        lastProgressReportAt = -Infinity
        loadingStore.setPhase('network', progressTotal * 2, session)
      }

      const loadAssetBatch = async (batchIds: readonly number[], concurrency: number) => {
        let nextIdx = 0
        const loadedIds = new Set<number>()
        const workerCount = Math.min(batchIds.length, concurrency)
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (nextIdx < batchIds.length && !stale()) {
              const id = batchIds[nextIdx++]!
              let loaded = false
              let prepared = false
              try {
                await layer.load([id], {
                  signal,
                  onProgress: ({ phase }) => {
                    if (phase === 'loading') {
                      loaded = true
                      loadedAssets++
                    } else if (phase === 'preparing') {
                      prepared = true
                      preparedAssets++
                    }
                    reportProgress()
                  },
                })
                clearAssetFailed(id)
                loadedIds.add(id)
              } catch (error) {
                if (stale()) return
                markAssetFailed(id)
                console.warn(`[ModelMode] Asset ${id} failed; using fallback`, error)
              } finally {
                if (!loaded) loadedAssets++
                if (!prepared) preparedAssets++
                reportProgress()
              }
            }
          })
        )
        return loadedIds
      }

      const toRenderInstance = (item: AppItem): FurnitureInstance =>
        buildRenderInstance(layer, item)

      let uncachedCount = 0
      for (let i = 0; i < loadAssetIds.length; i++) {
        if (layer.getModelBounds(loadAssetIds[i]!) == null) uncachedCount++
      }
      const useProgressiveStream = fullReplace && uncachedCount > PROGRESSIVE_STREAM_ASSET_THRESHOLD

      if (useProgressiveStream) {
        // Show placeholder boxes immediately on WebGPU so the full spatial layout appears in <200ms.
        const unloadedAssetIds = new Set(loadAssetIds)
        const baseFallback = [...fallback]
        const modelsByAsset = new Map<number, AppItem[]>()
        for (const item of models) {
          let list = modelsByAsset.get(item.gameId)
          if (!list) {
            list = []
            modelsByAsset.set(item.gameId, list)
          }
          list.push(item)
        }

        const initialPlaceholders = [
          ...baseFallback,
          ...models.filter(
            (item) => unloadedAssetIds.has(item.gameId) && !shouldRenderAsSlidePath(item)
          ),
        ]
        rebuildFallback(initialPlaceholders)
        syncMappings(items, initialPlaceholders)
        setVisible(true)
        options?.onProgressiveCommit?.()
        markPendingFirstFrame('model.rebuild.progressiveStart')
        invalidateScene({ shadows: true })

        // Continuous priority worker pool without per-chunk barriers so slow straggler assets
        // never stall worker utilization, while commits flush in bounded batches.
        const loadStart = beginPhase('model.layer.load')
        const pendingCommitAssetIds: number[] = []
        let nextIdx = 0
        let committedFirstChunk = false
        let lastFlushAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
        let activeFlush: Promise<void> | null = null
        let flushError: unknown = null

        const flushPendingCommits = async (force: boolean) => {
          if (activeFlush) {
            if (!force) return
            await activeFlush
          }
          if (flushError !== null) {
            if (force) throw flushError
            return
          }
          if (stale() || pendingCommitAssetIds.length === 0) return

          const run = (async () => {
            do {
              if (stale() || pendingCommitAssetIds.length === 0) break
              const takeCount = force
                ? Math.min(pendingCommitAssetIds.length, PROGRESSIVE_NEXT_FLUSH_COUNT)
                : pendingCommitAssetIds.length
              const batchIds = pendingCommitAssetIds.splice(0, takeCount)
              const chunkRenderItems: FurnitureInstance[] = []
              for (const assetId of batchIds) {
                unloadedAssetIds.delete(assetId)
                const list = modelsByAsset.get(assetId)
                if (!list) continue
                for (const item of list) chunkRenderItems.push(toRenderInstance(item))
              }

              if (chunkRenderItems.length > 0) {
                const upsertStart = beginPhase('model.layer.upsert')
                await layer.upsert(chunkRenderItems, { signal })
                endPhase('model.layer.upsert', upsertStart)
                if (stale()) return
              }

              const remainingPlaceholders = [
                ...baseFallback,
                ...models.filter(
                  (item) =>
                    (unloadedAssetIds.has(item.gameId) && !shouldRenderAsSlidePath(item)) ||
                    failedAssets.has(item.gameId)
                ),
              ]
              rebuildFallback(remainingPlaceholders)
              syncMappings(items, remainingPlaceholders)
              options?.onProgressiveCommit?.()
              reportProgress(true)
              invalidateScene({ shadows: true })
              committedFirstChunk = true
              lastFlushAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
              if (!force && !stale()) {
                await yieldStreamFrame()
              }
            } while (force && !stale() && pendingCommitAssetIds.length > 0)
          })()
          activeFlush = run
          try {
            await run
          } catch (error) {
            if (!stale()) {
              flushError = error
              if (force) throw error
            }
          } finally {
            if (activeFlush === run) activeFlush = null
          }
        }

        const maybeScheduleFlush = () => {
          if (stale() || activeFlush || pendingCommitAssetIds.length === 0) return
          const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
          const ready = committedFirstChunk
            ? pendingCommitAssetIds.length >= PROGRESSIVE_NEXT_FLUSH_COUNT ||
              (pendingCommitAssetIds.length >= 8 &&
                now - lastFlushAt >= PROGRESSIVE_FLUSH_INTERVAL_MS)
            : pendingCommitAssetIds.length >= PROGRESSIVE_FIRST_FLUSH_COUNT
          if (ready) {
            void flushPendingCommits(false)
          }
        }

        const workerCount = Math.min(loadAssetIds.length, PROGRESSIVE_LOAD_CONCURRENCY)
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (nextIdx < loadAssetIds.length && !stale()) {
              const id = loadAssetIds[nextIdx++]!
              let loaded = false
              let prepared = false
              try {
                await layer.load([id], {
                  signal,
                  onProgress: ({ phase }) => {
                    if (phase === 'loading') {
                      loaded = true
                      loadedAssets++
                    } else if (phase === 'preparing') {
                      prepared = true
                      preparedAssets++
                    }
                    reportProgress()
                  },
                })
                clearAssetFailed(id)
                pendingCommitAssetIds.push(id)
                maybeScheduleFlush()
              } catch (error) {
                if (stale()) return
                markAssetFailed(id)
                unloadedAssetIds.delete(id)
                console.warn(`[ModelMode] Asset ${id} failed; using fallback`, error)
              } finally {
                if (!loaded) loadedAssets++
                if (!prepared) preparedAssets++
                reportProgress()
              }
            }
          })
        )
        if (stale()) return false
        await flushPendingCommits(true)
        endPhase('model.layer.load', loadStart)
        if (stale()) return false

        const finalFallback = [
          ...baseFallback,
          ...models.filter((item) => failedAssets.has(item.gameId)),
        ]
        models = models.filter((item) => !failedAssets.has(item.gameId))
        previous = new Map(items.map((item) => [item.internalId, item]))
        scheme = current
        profile = key
        renderVersion = version
        renderScope = scope
        renderWasCapped = isCapped
        const mappingStart = beginPhase('model.syncMappings')
        rebuildFallback(finalFallback)
        syncMappings(items, finalFallback)
        endPhase('model.syncMappings', mappingStart)
        layer.clearUnused?.()
        projectionDirty = false
        setVisible(true)
        if (session !== undefined) loadingStore.finishLoading(session)
        const totalMs = endPhase('model.rebuild.total', rebuildStart)
        recordEvent('model.rebuild', totalMs, {
          items: items.length,
          models: models.length,
          assets: loadAssetIds.length,
          fullReplace: true,
          progressive: true,
        })
        markPendingFirstFrame('model.rebuild')
        invalidateScene()
        return true
      }

      const loadStart = loadAssetIds.length > 0 ? beginPhase('model.layer.load') : -1
      await loadAssetBatch(loadAssetIds, ATOMIC_LOAD_CONCURRENCY)
      endPhase('model.layer.load', loadStart)
      if (stale()) return false
      if (loadAssetIds.length && session !== undefined) {
        reportProgress(true)
        preloaded = true
      }
      fallback.push(...models.filter((item) => failedAssets.has(item.gameId)))
      models = models.filter((item) => !failedAssets.has(item.gameId))
      const renderItems = (
        fullReplace ? models : changed.filter((item) => !failedAssets.has(item.gameId))
      ).map(toRenderInstance)
      if (fullReplace) {
        const replaceStart = beginPhase('model.layer.replaceAll')
        await layer.replaceAll(renderItems, task)
        endPhase('model.layer.replaceAll', replaceStart)
      } else {
        const ids = new Set(models.map((item) => item.internalId))
        const removed = collectLayerInstanceIds(layer).filter((id) => !ids.has(id))
        layer.remove(removed)
        if (renderItems.length) {
          const upsertStart = beginPhase('model.layer.upsert')
          await layer.upsert(renderItems, task)
          endPhase('model.layer.upsert', upsertStart)
        }
      }
      if (tierChange && !tierFallback)
        layer.updateMatrices(
          models.map((item) => ({ id: item.internalId, matrix: matrixFor(item, true) }))
        )
      if (stale()) return false
      previous = new Map(items.map((item) => [item.internalId, item]))
      scheme = current
      profile = key
      renderVersion = version
      renderScope = scope
      renderWasCapped = isCapped
      const mappingStart = beginPhase('model.syncMappings')
      rebuildFallback(fallback)
      syncMappings(items, fallback)
      endPhase('model.syncMappings', mappingStart)
      if (fullReplace || tierChange) layer.clearUnused?.()
      projectionDirty = false
      setVisible(true)
      if (session !== undefined) loadingStore.finishLoading(session)
      const totalMs = endPhase('model.rebuild.total', rebuildStart)
      recordEvent('model.rebuild', totalMs, {
        items: items.length,
        models: models.length,
        assets: loadAssetIds.length,
        fullReplace,
      })
      if (fullReplace || loadAssetIds.length > 0) {
        markPendingFirstFrame('model.rebuild')
      }
      invalidateScene()
      return true
    } catch (error) {
      if (stale()) return false
      if (session === undefined) {
        session = loadingStore.startLoading('model', 2, 'parallel')
        loadingSession = session
      }
      loadingStore.failLoading(error, session)
      throw error
    } finally {
      if (stale() && session !== undefined) loadingStore.cancelLoading(session)
    }
  }

  function cancelPending() {
    controller.abort()
    if (loadingSession !== undefined) loadingStore.cancelLoading(loadingSession)
    loadingSession = undefined
  }

  function clearScene() {
    hideInstances()
    previous.clear()
    projectionDirty = false
    renderScope = undefined
    renderWasCapped = false
    scheme = null
  }

  // Hide a render projection without discarding its asset cache or committed snapshot.
  function hideInstances() {
    if (activeSlidePathPreviewId !== null) {
      clearSlidePathPreview()
    }
    cancelPending()
    lastPreviewMatrices.clear()
    activeSlidePathPreviewId = null
    setVisible(false)
    if (fallbackMesh.value) {
      fallbackMesh.value.count = 0
      fallbackMesh.value.visible = false
    }
    meshMap.value = new Map()
    indexToIdMap.value = new Map()
    idToIndexMap.value = new Map()
    meshToLocalIndexMap.value = new Map()
    internalIdToMeshInfo.value = new Map()
  }

  function previewSlidePathPoint(itemId: string, pointIndex: number, worldPoint: Vector3): boolean {
    const layer = furnitureRender.value
    if (!layer || !layer.getConfig(SLIDE_PATH_GAME_ID) || failedAssets.has(SLIDE_PATH_GAME_ID)) {
      return false
    }

    const baseItem = editorStore.itemsMap.get(itemId) ?? previous.get(itemId)
    if (!baseItem || !isSlidePathItem(baseItem)) return false

    const nextItem = withSlidePathWorldPoint(baseItem, pointIndex, worldPoint)
    if (!nextItem || !applySplinePoints(layer, itemId, nextItem)) return false

    activeSlidePathPreviewId = itemId
    invalidateScene({ shadows: true })
    return true
  }

  function clearSlidePathPreview(): string | null {
    const itemId = activeSlidePathPreviewId
    if (!itemId) return null
    activeSlidePathPreviewId = null

    const layer = furnitureRender.value
    if (!layer) return null

    const committedItem = editorStore.itemsMap.get(itemId) ?? previous.get(itemId)
    if (!committedItem || !isSlidePathItem(committedItem)) return null

    if (!applySplinePoints(layer, itemId, committedItem)) return null

    invalidateScene({ shadows: true })
    return itemId
  }

  function setVisible(visible: boolean) {
    const root = furnitureRender.value?.root
    if (!root || root.visible === visible) return
    root.visible = visible
    invalidateScene({ shadows: true })
  }

  return {
    isProjectionCurrent() {
      return (
        scheme === editorStore.activeScheme &&
        renderVersion === editorStore.sceneVersion &&
        profile ===
          `${settingsStore.settings.modelAssetProfile}:${settingsStore.settings.materialAssetProfile}:${gameDataStore.furnitureDBRevision}` &&
        renderScope === (editorStore.renderItemIds ?? null) &&
        !projectionDirty
      )
    },
    meshMap,
    indexToIdMap,
    idToIndexMap,
    meshToLocalIndexMap,
    internalIdToMeshInfo,
    fallbackMesh,
    getLayer: () => furnitureRender.value,
    isSlidePathAssetFailed: slidePathAssetFailed,
    get structureChanged() {
      return structureChanged
    },
    get matricesChanged() {
      return matricesChanged
    },
    get matricesApplied() {
      return matricesApplied
    },
    get splineChanged() {
      return splineChanged
    },
    get changedItems() {
      return changedItems
    },
    rebuild,
    retainItems,
    clearScene,
    hideInstances,
    cancelPending,
    setVisible,
    previewSlidePathPoint,
    clearSlidePathPreview,
    updateMatrices(values: Map<string, Matrix4>) {
      const root = furnitureRender.value?.root
      if (!root) return
      previewInverse.copy(root.matrixWorld).invert()
      const entries: Array<{ id: string; matrix: Matrix4 }> = []
      for (const [id, matrix] of values) {
        let local = lastPreviewMatrices.get(id)
        if (!local) {
          local = new Matrix4()
          lastPreviewMatrices.set(id, local)
        }
        local.multiplyMatrices(previewInverse, matrix)
        entries.push({ id, matrix: local })
      }
      furnitureRender.value?.updateMatrices(entries)
    },
    dispose() {
      clearScene()
      fallbackMesh.value?.dispose()
      if (fallbackMesh.value) (fallbackMesh.value.material as any).dispose()
      fallbackGeometry.dispose()
      fallbackMesh.value = null
    },
  }
}
