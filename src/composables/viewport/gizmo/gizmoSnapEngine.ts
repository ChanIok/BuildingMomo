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

interface IndexedSnapTarget {
  readonly body: TranslationSnapBody
  stamp: number
}

/**
 * 2D XY uniform spatial hash for static snap targets so translation snapping queries
 * only nearby neighbors O(M * k) instead of scanning all scene items O(M * N).
 */
export class SpatialSnapGrid {
  private readonly invCellSize: number
  private readonly cells = new Map<string, IndexedSnapTarget[]>()
  private readonly entries: IndexedSnapTarget[] = []
  private queryStamp = 0

  constructor(cellSize = DEFAULT_SNAP_GRID_CELL_SIZE) {
    this.invCellSize = 1 / Math.max(1, cellSize)
  }

  get size(): number {
    return this.entries.length
  }

  clear(): void {
    this.cells.clear()
    this.entries.length = 0
    this.queryStamp = 0
  }

  insert(body: TranslationSnapBody): void {
    const entry: IndexedSnapTarget = { body, stamp: 0 }
    this.entries.push(entry)
    const minCx = Math.floor(body.bounds.min.x * this.invCellSize)
    const maxCx = Math.floor(body.bounds.max.x * this.invCellSize)
    const minCy = Math.floor(body.bounds.min.y * this.invCellSize)
    const maxCy = Math.floor(body.bounds.max.y * this.invCellSize)
    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const key = `${cx},${cy}`
        let bucket = this.cells.get(key)
        if (!bucket) {
          bucket = []
          this.cells.set(key, bucket)
        }
        bucket.push(entry)
      }
    }
  }

  /**
   * Append deduplicated candidate targets overlapping `bounds` expanded by `margin` into `out`.
   * Returns true if at least one candidate overlapped.
   */
  queryExpandedInto(
    bounds: Box3,
    margin: number,
    out: TranslationSnapBody[],
    stamp: number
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
        const bucket = this.cells.get(`${cx},${cy}`)
        if (!bucket) continue
        for (let i = 0; i < bucket.length; i++) {
          const entry = bucket[i]!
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
      for (let i = 0; i < this.entries.length; i++) this.entries[i]!.stamp = 0
    }
    return this.queryStamp
  }

  query(bounds: Box3, margin = 0): TranslationSnapBody[] {
    const out: TranslationSnapBody[] = []
    this.queryExpandedInto(bounds, margin, out, this.nextStamp())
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
  const selected: MovingSnapSlot[] = []
  let movementAxes: Vector3[] = []
  let activeContact: TranslationSnapContact | null = null
  const scratchDelta = new Vector3()
  const scratchMoving: TranslationSnapBody[] = []
  const scratchActiveMoving: TranslationSnapBody[] = []
  const scratchCandidateTargets: TranslationSnapBody[] = []

  function clearCollisionData() {
    spatialGrid.clear()
    selected.length = 0
    movementAxes = []
    activeContact = null
    scratchMoving.length = 0
    scratchActiveMoving.length = 0
    scratchCandidateTargets.length = 0
  }

  function prepareCollisionData(scheme: HomeScheme, startMatrices: Map<string, Matrix4>) {
    clearCollisionData()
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

    const modelManager = getThreeModelManager()
    for (const item of scheme.items.value) {
      // 隐藏组和范围外家具不能成为不可见的吸附目标。
      // 可见但锁定的家具仍可作为静态吸附参照。
      if (!editorStore.isItemVisible(item.internalId)) continue
      // 选中与静态家具使用同一套显示补偿、模型边界和底部原点语义。
      const body = createTranslationSnapBody(
        item.internalId,
        buildItemOBB(item, settingsStore.settings.threeDisplayMode, gameDataStore, modelManager)
      )
      if (scheme.selectedItemIds.value.has(item.internalId)) {
        const matrix = startMatrices.get(item.internalId)
        if (matrix) {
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
      } else {
        spatialGrid.insert(body)
      }
    }
  }

  function applyCollisionSnap(rawMatrices: Map<string, Matrix4>): Map<string, Matrix4> {
    if (
      !settingsStore.settings.enableSurfaceSnap ||
      isSnapTemporarilyDisabled() ||
      resolveGizmoMode() !== 'translate' ||
      spatialGrid.size === 0 ||
      selected.length === 0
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
    scratchCandidateTargets.length = 0
    const stamp = spatialGrid.nextStamp()
    const filterActiveMoving = selected.length > MULTI_MOVE_FILTER_THRESHOLD

    for (let i = 0; i < selected.length; i++) {
      const slot = selected[i]!
      const matrix = rawMatrices.get(slot.baseBody.id)
      if (!matrix) continue
      scratchDelta.setFromMatrixPosition(matrix).sub(slot.startPosition)
      slot.scratchCenter.copy(slot.baseBody.obb.center).add(scratchDelta)
      slot.scratchBounds.copy(slot.baseBody.bounds).translate(scratchDelta)
      const hitTarget = spatialGrid.queryExpandedInto(
        slot.scratchBounds,
        searchDistance,
        scratchCandidateTargets,
        stamp
      )
      if (filterActiveMoving) {
        if (hitTarget) scratchActiveMoving.push(slot.scratchBody)
      } else {
        scratchMoving.push(slot.scratchBody)
      }
    }

    const movingForSolve = filterActiveMoving ? scratchActiveMoving : scratchMoving
    if (movingForSolve.length === 0 || scratchCandidateTargets.length === 0) {
      activeContact = null
      return rawMatrices
    }

    const result = solveTranslationSnap({
      moving: movingForSolve,
      targets: scratchCandidateTargets,
      queryTargets: (bounds, margin, out) => {
        spatialGrid.queryExpandedInto(bounds, margin, out, spatialGrid.nextStamp())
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

  return { prepareCollisionData, clearCollisionData, applyCollisionSnap }
}
