import type { Ref } from 'vue'
import { Box3, Matrix4, Quaternion, Vector3, type Object3D } from 'three'
import type { useEditorStore } from '@/stores/editorStore'
import type { useGameDataStore } from '@/stores/gameDataStore'
import type { useSettingsStore } from '@/stores/settingsStore'
import type { HomeScheme } from '@/types/editor'
import { OBB } from '@/lib/geometry/collision'
import { buildItemOBB } from '@/lib/geometry/alignmentHelpers'
import {
  createTranslationSnapBody,
  solveTranslationSnap,
  type TranslationSnapBody,
  type TranslationSnapContact,
} from '@/lib/geometry/translationSnap'
import { getThreeModelManager } from '@/composables/renderer/useThreeModelManager'

interface CreateGizmoSnapEngineOptions {
  editorStore: ReturnType<typeof useEditorStore>
  gameDataStore: ReturnType<typeof useGameDataStore>
  settingsStore: ReturnType<typeof useSettingsStore>
  pivotRef: Ref<Object3D | null>
  transformRef?: Ref<any | null>
  isSnapTemporarilyDisabled: () => boolean
  getActiveGizmoMode?: () => 'translate' | 'rotate' | 'scale' | null
}

// 脱离距离略大于进入距离，避免在阈值附近反复切换目标。
const SNAP_RELEASE_MULTIPLIER = 1.5
const DEFAULT_SNAP_GRID_CELL_SIZE = 400
const MULTI_MOVE_FILTER_THRESHOLD = 16
const INCREMENTAL_SNAP_GRID_MAX_CHANGES = 512
// Keep numeric cell keys strictly within Number.MAX_SAFE_INTEGER (2^53 - 1) for coords in [-2^25, 2^25 - 1].
const CELL_COORD_BIAS = 0x2000000
const CELL_KEY_STRIDE = 0x4000000
const EMPTY_TARGETS: readonly TranslationSnapBody[] = []

function encodeCellKey(cx: number, cy: number): number {
  return (cx + CELL_COORD_BIAS) * CELL_KEY_STRIDE + (cy + CELL_COORD_BIAS)
}

interface IndexedSnapTarget {
  body: TranslationSnapBody
  minCx: number
  maxCx: number
  minCy: number
  maxCy: number
  stamp: number
}

/**
 * 2D XY uniform spatial hash for static snap targets so translation snapping queries
 * only nearby neighbors O(M * k) instead of scanning all scene items O(M * N).
 */
export class SpatialSnapGrid {
  private readonly invCellSize: number
  private readonly cells = new Map<number, IndexedSnapTarget[]>()
  private readonly entriesById = new Map<string, IndexedSnapTarget>()
  private queryStamp = 0

  constructor(cellSize = DEFAULT_SNAP_GRID_CELL_SIZE) {
    this.invCellSize = 1 / Math.max(1, cellSize)
  }

  get size(): number {
    return this.entriesById.size
  }

  clear(): void {
    this.cells.clear()
    this.entriesById.clear()
    this.queryStamp = 0
  }

  insert(body: TranslationSnapBody): void {
    this.update(body)
  }

  remove(id: string): boolean {
    const existing = this.entriesById.get(id)
    if (!existing) return false
    this.entriesById.delete(id)
    this.unlinkFromCells(existing)
    return true
  }

  update(body: TranslationSnapBody): void {
    const minCx = Math.floor(body.bounds.min.x * this.invCellSize)
    const maxCx = Math.floor(body.bounds.max.x * this.invCellSize)
    const minCy = Math.floor(body.bounds.min.y * this.invCellSize)
    const maxCy = Math.floor(body.bounds.max.y * this.invCellSize)

    const existing = this.entriesById.get(body.id)
    if (existing) {
      if (
        existing.minCx === minCx &&
        existing.maxCx === maxCx &&
        existing.minCy === minCy &&
        existing.maxCy === maxCy
      ) {
        existing.body = body
        return
      }
      this.unlinkFromCells(existing)
      existing.body = body
      existing.minCx = minCx
      existing.maxCx = maxCx
      existing.minCy = minCy
      existing.maxCy = maxCy
      this.linkIntoCells(existing)
      return
    }

    const entry: IndexedSnapTarget = { body, minCx, maxCx, minCy, maxCy, stamp: 0 }
    this.entriesById.set(body.id, entry)
    this.linkIntoCells(entry)
  }

  private linkIntoCells(entry: IndexedSnapTarget): void {
    for (let cx = entry.minCx; cx <= entry.maxCx; cx++) {
      for (let cy = entry.minCy; cy <= entry.maxCy; cy++) {
        const key = encodeCellKey(cx, cy)
        let bucket = this.cells.get(key)
        if (!bucket) {
          bucket = []
          this.cells.set(key, bucket)
        }
        bucket.push(entry)
      }
    }
  }

  private unlinkFromCells(entry: IndexedSnapTarget): void {
    for (let cx = entry.minCx; cx <= entry.maxCx; cx++) {
      for (let cy = entry.minCy; cy <= entry.maxCy; cy++) {
        const key = encodeCellKey(cx, cy)
        const bucket = this.cells.get(key)
        if (!bucket) continue
        const pos = bucket.indexOf(entry)
        if (pos !== -1) {
          const last = bucket.pop()!
          if (pos < bucket.length) bucket[pos] = last
          if (bucket.length === 0) this.cells.delete(key)
        }
      }
    }
  }

  /**
   * Early-exit check for whether at least one non-excluded target overlaps `bounds` expanded by `margin`.
   */
  hasNearbyTarget(bounds: Box3, margin: number, excludeIds?: ReadonlySet<string>): boolean {
    const minX = bounds.min.x - margin
    const maxX = bounds.max.x + margin
    const minY = bounds.min.y - margin
    const maxY = bounds.max.y + margin
    const minZ = bounds.min.z - margin
    const maxZ = bounds.max.z + margin
    const minCx = Math.floor(minX * this.invCellSize)
    const maxCx = Math.floor(maxX * this.invCellSize)
    const minCy = Math.floor(minY * this.invCellSize)
    const maxCy = Math.floor(maxY * this.invCellSize)
    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const bucket = this.cells.get(encodeCellKey(cx, cy))
        if (!bucket) continue
        for (let i = 0; i < bucket.length; i++) {
          const body = bucket[i]!.body
          if (excludeIds && excludeIds.has(body.id)) continue
          const tb = body.bounds
          if (
            tb.max.x < minX ||
            tb.min.x > maxX ||
            tb.max.y < minY ||
            tb.min.y > maxY ||
            tb.max.z < minZ ||
            tb.min.z > maxZ
          ) {
            continue
          }
          return true
        }
      }
    }
    return false
  }

  /**
   * Append deduplicated candidate targets overlapping `bounds` expanded by `margin` into `out`.
   * Returns true if at least one candidate overlapped.
   */
  queryExpandedInto(
    bounds: Box3,
    margin: number,
    out: TranslationSnapBody[],
    stamp: number,
    excludeIds?: ReadonlySet<string>
  ): boolean {
    const minX = bounds.min.x - margin
    const maxX = bounds.max.x + margin
    const minY = bounds.min.y - margin
    const maxY = bounds.max.y + margin
    const minZ = bounds.min.z - margin
    const maxZ = bounds.max.z + margin
    const minCx = Math.floor(minX * this.invCellSize)
    const maxCx = Math.floor(maxX * this.invCellSize)
    const minCy = Math.floor(minY * this.invCellSize)
    const maxCy = Math.floor(maxY * this.invCellSize)
    let hit = false
    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const bucket = this.cells.get(encodeCellKey(cx, cy))
        if (!bucket) continue
        for (let i = 0; i < bucket.length; i++) {
          const entry = bucket[i]!
          if (excludeIds && excludeIds.has(entry.body.id)) continue
          const tb = entry.body.bounds
          if (
            tb.max.x < minX ||
            tb.min.x > maxX ||
            tb.max.y < minY ||
            tb.min.y > maxY ||
            tb.max.z < minZ ||
            tb.min.z > maxZ
          ) {
            continue
          }
          hit = true
          if (entry.stamp !== stamp) {
            entry.stamp = stamp
            out.push(entry.body)
          }
        }
      }
    }
    return hit
  }

  nextStamp(): number {
    this.queryStamp++
    if (this.queryStamp >= 0x7fffffff) {
      this.queryStamp = 1
      for (const entry of this.entriesById.values()) entry.stamp = 0
    }
    return this.queryStamp
  }

  query(bounds: Box3, margin = 0, excludeIds?: ReadonlySet<string>): TranslationSnapBody[] {
    const out: TranslationSnapBody[] = []
    this.queryExpandedInto(bounds, margin, out, this.nextStamp(), excludeIds)
    return out
  }
}

interface MovingSnapSlot {
  readonly baseBody: TranslationSnapBody
  readonly startPosition: Vector3
  readonly scratchCenter: Vector3
  readonly scratchBounds: Box3
  readonly scratchBody: TranslationSnapBody
}

interface StaticGridCacheKey {
  readonly scheme: HomeScheme
  readonly itemsRef: unknown
  readonly sceneVersion: number
  readonly hiddenGroupIds: ReadonlySet<number>
  readonly displayMode: string
  readonly activeModelMeshes: number
  readonly furnitureDBRevision: number
}

export function createGizmoSnapEngine({
  editorStore,
  gameDataStore,
  settingsStore,
  pivotRef,
  transformRef,
  isSnapTemporarilyDisabled,
  getActiveGizmoMode,
}: CreateGizmoSnapEngineOptions) {
  const resolveGizmoMode = () => (getActiveGizmoMode ? getActiveGizmoMode() : editorStore.gizmoMode)
  const spatialGrid = new SpatialSnapGrid(DEFAULT_SNAP_GRID_CELL_SIZE)
  const allBodiesById = new Map<string, TranslationSnapBody>()
  let staticCacheKey: StaticGridCacheKey | null = null
  let activeSelectedIds: ReadonlySet<string> | null = null
  const selected: MovingSnapSlot[] = []
  let movementAxes: Vector3[] = []
  let activeContact: TranslationSnapContact | null = null
  const scratchDelta = new Vector3()
  const scratchMoving: TranslationSnapBody[] = []
  const scratchActiveMoving: TranslationSnapBody[] = []

  function clearSessionState() {
    selected.length = 0
    activeSelectedIds = null
    movementAxes = []
    activeContact = null
    scratchMoving.length = 0
    scratchActiveMoving.length = 0
  }

  function clearCollisionData() {
    clearSessionState()
    if (!staticCacheKey) {
      spatialGrid.clear()
      allBodiesById.clear()
    }
  }

  function dispose() {
    clearSessionState()
    staticCacheKey = null
    spatialGrid.clear()
    allBodiesById.clear()
  }

  function buildStaticCacheKey(
    scheme: HomeScheme,
    displayMode: string,
    activeModelMeshes: number,
    furnitureDBRevision: number
  ): StaticGridCacheKey {
    return {
      scheme,
      itemsRef: scheme.items.value,
      sceneVersion: editorStore.sceneVersion,
      hiddenGroupIds: editorStore.effectiveHiddenGroupIds,
      displayMode,
      activeModelMeshes,
      furnitureDBRevision,
    }
  }

  function matchesBaseCacheKey(
    scheme: HomeScheme,
    displayMode: string,
    activeModelMeshes: number,
    furnitureDBRevision: number
  ): boolean {
    if (!staticCacheKey) return false
    return (
      staticCacheKey.scheme === scheme &&
      staticCacheKey.hiddenGroupIds === editorStore.effectiveHiddenGroupIds &&
      staticCacheKey.displayMode === displayMode &&
      staticCacheKey.activeModelMeshes === activeModelMeshes &&
      staticCacheKey.furnitureDBRevision === furnitureDBRevision
    )
  }

  function syncStaticCollisionGrid(
    scheme: HomeScheme,
    displayMode: 'box' | 'icon' | 'model' | 'simple-box',
    modelManager: ReturnType<typeof getThreeModelManager>
  ) {
    const canCacheStaticGrid =
      typeof editorStore.sceneVersion === 'number' &&
      editorStore.effectiveHiddenGroupIds !== undefined
    const activeModelMeshes =
      displayMode === 'model' ? (modelManager.getStats?.()?.activeMeshes ?? -1) : -1
    const furnitureDBRevision = gameDataStore.furnitureDBRevision ?? 0

    const sameBase =
      canCacheStaticGrid &&
      matchesBaseCacheKey(scheme, displayMode, activeModelMeshes, furnitureDBRevision)

    // Cache hit: base metadata, sceneVersion, and items array identity all match.
    if (
      sameBase &&
      staticCacheKey!.itemsRef === scheme.items.value &&
      staticCacheKey!.sceneVersion === editorStore.sceneVersion
    ) {
      return
    }

    // Incremental update via getRenderChanges is only valid when sceneVersion advanced
    // (or itemsRef did not change silently from a background edit outside sceneVersion).
    const itemsChanged = staticCacheKey?.itemsRef !== scheme.items.value
    const versionChanged = staticCacheKey?.sceneVersion !== editorStore.sceneVersion
    if (
      sameBase &&
      (versionChanged || !itemsChanged) &&
      typeof editorStore.getRenderChanges === 'function' &&
      scheme.id
    ) {
      const changes = editorStore.getRenderChanges(scheme.id, staticCacheKey!.sceneVersion)
      const validIncrementalDelta =
        changes !== null &&
        changes.size <= INCREMENTAL_SNAP_GRID_MAX_CHANGES &&
        (!itemsChanged || changes.size > 0)

      if (validIncrementalDelta) {
        for (const [id, item] of changes) {
          if (!item || !editorStore.isItemVisible(id)) {
            allBodiesById.delete(id)
            spatialGrid.remove(id)
            continue
          }
          const body = createTranslationSnapBody(
            id,
            buildItemOBB(item, displayMode, gameDataStore, modelManager)
          )
          allBodiesById.set(id, body)
          spatialGrid.update(body)
        }
        staticCacheKey = buildStaticCacheKey(
          scheme,
          displayMode,
          activeModelMeshes,
          furnitureDBRevision
        )
        return
      }
    }

    spatialGrid.clear()
    allBodiesById.clear()
    for (const item of scheme.items.value) {
      // 隐藏组和范围外家具不能成为不可见的吸附目标。
      // 可见但锁定的家具仍可作为静态吸附参照。
      if (!editorStore.isItemVisible(item.internalId)) continue
      // 选中与静态家具使用同一套显示补偿、模型边界和底部原点语义。
      const body = createTranslationSnapBody(
        item.internalId,
        buildItemOBB(item, displayMode, gameDataStore, modelManager)
      )
      allBodiesById.set(item.internalId, body)
      spatialGrid.insert(body)
    }
    staticCacheKey = canCacheStaticGrid
      ? buildStaticCacheKey(scheme, displayMode, activeModelMeshes, furnitureDBRevision)
      : null
  }

  function prepareCollisionData(scheme: HomeScheme, startMatrices: Map<string, Matrix4>) {
    clearSessionState()
    if (!settingsStore.settings.enableSurfaceSnap) return

    const controls =
      transformRef?.value?.instance || transformRef?.value?.value || transformRef?.value
    const axis = controls?.axis?.toUpperCase() ?? ''
    const pivot = pivotRef.value
    if (!pivot || !axis) return

    // 直接使用拖拽起点的 Gizmo 世界姿态，避免另写工作坐标系的旋转转换。
    const rotation = pivot.getWorldQuaternion(new Quaternion())
    movementAxes = [
      { name: 'X', direction: new Vector3(1, 0, 0) },
      { name: 'Y', direction: new Vector3(0, 1, 0) },
      { name: 'Z', direction: new Vector3(0, 0, 1) },
    ]
      .filter(({ name }) => axis.includes(name))
      .map(({ direction }) => direction.applyQuaternion(rotation))

    syncStaticCollisionGrid(scheme, settingsStore.settings.threeDisplayMode, getThreeModelManager())

    const selectedIds = new Set<string>()
    for (const id of scheme.selectedItemIds.value) {
      const body = allBodiesById.get(id)
      const matrix = startMatrices.get(id)
      if (!body || !matrix) continue
      selectedIds.add(id)
      const scratchCenter = body.obb.center.clone()
      const scratchBounds = body.bounds.clone()
      const scratchObb = new OBB(scratchCenter, body.obb.halfExtents, body.obb.axes)
      selected.push({
        baseBody: body,
        startPosition: new Vector3().setFromMatrixPosition(matrix),
        scratchCenter,
        scratchBounds,
        scratchBody: { id: body.id, obb: scratchObb, bounds: scratchBounds },
      })
    }
    activeSelectedIds = selectedIds
  }

  function applyCollisionSnap(rawMatrices: Map<string, Matrix4>): Map<string, Matrix4> {
    if (
      !settingsStore.settings.enableSurfaceSnap ||
      isSnapTemporarilyDisabled() ||
      resolveGizmoMode() !== 'translate' ||
      selected.length === 0 ||
      !activeSelectedIds ||
      spatialGrid.size <= activeSelectedIds.size
    ) {
      activeContact = null
      return rawMatrices
    }

    const threshold = settingsStore.settings.surfaceSnapThreshold
    const releaseThreshold = threshold * SNAP_RELEASE_MULTIPLIER
    const searchDistance = activeContact ? Math.max(threshold, releaseThreshold) : threshold

    // 纯平移只更新中心和粗筛边界，复用预分配 scratch OBB/Box3 消除拖拽每帧 GC。
    scratchMoving.length = 0
    scratchActiveMoving.length = 0
    const filterActiveMoving = selected.length > MULTI_MOVE_FILTER_THRESHOLD

    for (let i = 0; i < selected.length; i++) {
      const slot = selected[i]!
      const matrix = rawMatrices.get(slot.baseBody.id)
      if (!matrix) continue
      scratchDelta.setFromMatrixPosition(matrix).sub(slot.startPosition)
      slot.scratchCenter.copy(slot.baseBody.obb.center).add(scratchDelta)
      slot.scratchBounds.copy(slot.baseBody.bounds).translate(scratchDelta)
      if (filterActiveMoving) {
        if (spatialGrid.hasNearbyTarget(slot.scratchBounds, searchDistance, activeSelectedIds)) {
          scratchActiveMoving.push(slot.scratchBody)
        }
      } else {
        scratchMoving.push(slot.scratchBody)
      }
    }

    const movingForSolve = filterActiveMoving ? scratchActiveMoving : scratchMoving
    if (movingForSolve.length === 0) {
      activeContact = null
      return rawMatrices
    }

    const excludeIds = activeSelectedIds
    const result = solveTranslationSnap({
      moving: movingForSolve,
      targets: EMPTY_TARGETS,
      queryTargets: (bounds, margin, out) => {
        spatialGrid.queryExpandedInto(bounds, margin, out, spatialGrid.nextStamp(), excludeIds)
      },
      movementAxes,
      threshold,
      allowEdgeSnap: settingsStore.settings.allowEdgeSnap,
      preferredContact: activeContact,
      releaseThreshold,
    })
    activeContact = result?.contact ?? null
    if (!result) return rawMatrices

    const matrices = new Map<string, Matrix4>()
    for (const [id, matrix] of rawMatrices) {
      const snapped = matrix.clone()
      const position = scratchDelta.setFromMatrixPosition(matrix).add(result.offset)
      snapped.setPosition(position)
      matrices.set(id, snapped)
    }
    return matrices
  }

  return { prepareCollisionData, clearCollisionData, dispose, applyCollisionSnap }
}
