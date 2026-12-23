import { selectRenderItems } from '@/composables/renderer/shared/renderItems'
import { computed, markRaw, onUnmounted, ref, watch, type Ref } from 'vue'
import {
  BoxGeometry,
  Color,
  DynamicDrawUsage,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  MeshBasicMaterial,
  Quaternion,
  Sphere,
  SphereGeometry,
  Vector3,
  type Camera,
  type Raycaster,
} from 'three'
import { useEditorStore } from '@/stores/editorStore'
import { useUIStore } from '@/stores/uiStore'
import { invalidateScene } from '@/composables/viewport/useSceneInvalidate'
import { matrixTransform } from '@/lib/transform/matrixTransform'
import {
  nextInstancedPoolCapacity,
  requiredInstanceCount,
} from '@/lib/viewport/renderInstanceBudget'
import { createBoxMaterial } from '@nuan5-pro/render'
import {
  ALIGN_REFERENCE_ITEM_COLOR,
  DEFAULT_ITEM_COLOR,
  getGroupColorHex,
  HOVER_ITEM_COLOR,
  SELECTED_ITEM_COLOR,
} from '@/composables/renderer/shared/interactionColors'
import {
  buildSlidePathSegmentLocalMatrix,
  getSlidePathScenePoints,
  isSlidePathItem,
  shouldRenderAsSlidePath,
  SLIDE_PATH_GAME_ID,
  withSlidePathWorldPoint,
} from '@/lib/geometry/slidePath'
import type { AppItem } from '@/types/editor'
import type { InteractionAdapter, RaycastHit, RegionCenterCandidate } from './types'

const POINT_RADIUS = 34
const SEGMENT_OPACITY = 0.9
const POINT_OPACITY = 0.9
// 未选中/未 hover 的节点颜色（浅灰）
const DEFAULT_POINT_COLOR = 0xcbd5e1
// 当前正在编辑的节点颜色（橙色），与侧边栏的 activeSlidePathPoint 联动
const ACTIVE_POINT_COLOR = 0xfb923c

interface SegmentEntry {
  internalId: string
  segmentIndex: number
}

interface PointEntry {
  internalId: string
  pointIndex: number
}

interface PointPreview {
  itemId: string
  pointIndex: number
  worldPoint: Vector3
}

// 初始化 InstancedMesh 的颜色属性 buffer，容量不足时由 ensure*MeshPool 重建
function initializeInstanceColors(mesh: InstancedMesh, capacity: number) {
  const colors = new Float32Array(Math.max(1, capacity) * 3)
  colors.fill(1)
  mesh.instanceColor = new InstancedBufferAttribute(colors, 3)
  mesh.instanceColor.setUsage(DynamicDrawUsage)
}

export interface UseSlidePathRendererOptions {
  nativeSplineActive?: Ref<boolean>
}

// 飞花道专用渲染器：在模型模式下原生 SplineMesh 渲染道路，仅对选中路径显示紧凑控制节点；
// 其余模式或缺少模型配置时回退为 segment mesh + point mesh 示意渲染。
export function useSlidePathRenderer(options?: UseSlidePathRendererOptions) {
  const editorStore = useEditorStore()
  const uiStore = useUIStore()

  const isNativeSplineActive = computed(() => options?.nativeSplineActive?.value ?? false)

  const segmentGeometry = markRaw(new BoxGeometry(1, 1, 1))
  const pointGeometry = markRaw(new SphereGeometry(1, 16, 12))
  const segmentMaterial = markRaw(createBoxMaterial(SEGMENT_OPACITY))
  const pointMaterial = markRaw(
    new MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: POINT_OPACITY,
      depthTest: true,
      depthWrite: true,
    })
  )

  const segmentMesh = ref<InstancedMesh | null>(null)
  const pointMesh = ref<InstancedMesh | null>(null)

  const segmentIndexMap = new Map<number, SegmentEntry>()
  const pointIndexMap = new Map<number, PointEntry>()
  let cachedSlidePathItems: AppItem[] = []
  let slidePathItemsDirty = true
  let activeSlidePathIds = new Set<string>()
  let lastPointHandleIds = new Set<string>()
  let lastSceneVersion = -1
  let lastSchemeId: string | null = null
  let lastRenderItemIds: ReadonlySet<string> | null = null
  let lastSelectedSlidePathIds = new Set<string>()
  let lastActivePointItemId: string | null = null
  let lastActivePointIndex = -1
  let lastSidebarHoveredSlidePath = false
  let lastAlignRefSlidePathId: string | null = null
  let itemPreviewMatrices = new Map<string, Matrix4>()
  let pointPreview: PointPreview | null = null
  let hoveredHit: RaycastHit | null = null
  let isDisposed = false

  const scratchMatrix = new Matrix4()
  const scratchPointMatrix = new Matrix4()
  const scratchQuaternion = new Quaternion()
  const scratchScale = new Vector3()
  const scratchColor = new Color()
  const scratchWorldPoint = new Vector3()
  const scratchCameraForward = new Vector3()
  const scratchCameraDelta = new Vector3()
  const scratchScreenPoint = { x: 0, y: 0 }

  // 按需扩容 segment instanced mesh，容量不够时销毁旧 mesh 并创建新的
  // renderOrder=999 让 segment 在标准 renderer（0-998）之后、point（1001）之前绘制
  function ensureSegmentMeshPool(requiredInstances: number) {
    const current = segmentMesh.value?.instanceMatrix.count ?? 0
    const targetPool = nextInstancedPoolCapacity(requiredInstances, current)
    if (segmentMesh.value && current >= targetPool) return

    segmentMesh.value?.dispose()
    const mesh = new InstancedMesh(segmentGeometry, segmentMaterial, targetPool)
    mesh.frustumCulled = false
    mesh.renderOrder = 999
    mesh.boundingSphere = new Sphere(new Vector3(0, 0, 0), Infinity)
    mesh.instanceMatrix.setUsage(DynamicDrawUsage)
    initializeInstanceColors(mesh, targetPool)
    mesh.count = 0
    segmentMesh.value = markRaw(mesh)
  }

  // 按需扩容 point instanced mesh，renderOrder=1001 确保节点始终绘制在最上层
  function ensurePointMeshPool(requiredInstances: number) {
    const current = pointMesh.value?.instanceMatrix.count ?? 0
    const targetPool = nextInstancedPoolCapacity(requiredInstances, current)
    if (pointMesh.value && current >= targetPool) return

    pointMesh.value?.dispose()
    const mesh = new InstancedMesh(pointGeometry, pointMaterial, targetPool)
    mesh.frustumCulled = false
    mesh.renderOrder = 1001
    mesh.boundingSphere = new Sphere(new Vector3(0, 0, 0), Infinity)
    mesh.instanceMatrix.setUsage(DynamicDrawUsage)
    initializeInstanceColors(mesh, targetPool)
    mesh.count = 0
    pointMesh.value = markRaw(mesh)
  }

  // 合并 Gizmo 拖拽预览矩阵和节点编辑预览，返回"当前应该渲染的样子"
  // 拖拽时物品整体位移用 itemPreviewMatrices，单节点编辑用 pointPreview
  function getPreviewItem(item: AppItem): AppItem {
    let nextItem = item
    const previewMatrix = itemPreviewMatrices.get(item.internalId)

    if (previewMatrix) {
      const data = matrixTransform.extractItemDataFromWorldMatrix(previewMatrix)
      nextItem = {
        ...nextItem,
        x: data.x,
        y: data.y,
        z: data.z,
        rotation: data.rotation,
      }
    }

    if (pointPreview?.itemId === item.internalId) {
      nextItem =
        withSlidePathWorldPoint(nextItem, pointPreview.pointIndex, pointPreview.worldPoint) ??
        nextItem
    }

    return nextItem
  }

  // 获取 segment 颜色，优先级：hover > 参照物 > 侧边栏 hover > 选中 > 分组 > 默认
  function getItemColor(item: AppItem): number {
    const selectedIds = editorStore.activeScheme?.selectedItemIds.value ?? new Set<string>()
    if (hoveredHit?.internalId === item.internalId) return HOVER_ITEM_COLOR
    if (uiStore.alignReferenceItemId === item.internalId) return ALIGN_REFERENCE_ITEM_COLOR
    if (uiStore.sidebarHoveredGameId === SLIDE_PATH_GAME_ID && selectedIds.has(item.internalId)) {
      return HOVER_ITEM_COLOR
    }
    if (selectedIds.has(item.internalId)) return SELECTED_ITEM_COLOR
    if (item.groupId > 0) return getGroupColorHex(item.groupId)
    return DEFAULT_ITEM_COLOR
  }

  function snapshotColorState() {
    const selectedIds = editorStore.activeScheme?.selectedItemIds.value
    const nextSelected = new Set<string>()
    if (selectedIds && selectedIds.size > 0 && activeSlidePathIds.size > 0) {
      for (const id of activeSlidePathIds) {
        if (selectedIds.has(id)) nextSelected.add(id)
      }
    }
    lastSelectedSlidePathIds = nextSelected

    const activePoint = uiStore.activeSlidePathPoint
    if (activePoint && activeSlidePathIds.has(activePoint.itemId)) {
      lastActivePointItemId = activePoint.itemId
      lastActivePointIndex = activePoint.pointIndex
    } else {
      lastActivePointItemId = null
      lastActivePointIndex = -1
    }

    lastSidebarHoveredSlidePath =
      uiStore.sidebarHoveredGameId === SLIDE_PATH_GAME_ID && nextSelected.size > 0

    const alignRefId = uiStore.alignReferenceItemId
    lastAlignRefSlidePathId = alignRefId && activeSlidePathIds.has(alignRefId) ? alignRefId : null
  }

  function hasColorStateChanged(): boolean {
    const selectedIds = editorStore.activeScheme?.selectedItemIds.value
    let selectedCount = 0
    if (selectedIds && selectedIds.size > 0) {
      for (const id of activeSlidePathIds) {
        if (selectedIds.has(id)) {
          if (!lastSelectedSlidePathIds.has(id)) return true
          selectedCount++
        }
      }
    }
    if (selectedCount !== lastSelectedSlidePathIds.size) return true

    const activePoint = uiStore.activeSlidePathPoint
    const nextPointItemId =
      activePoint && activeSlidePathIds.has(activePoint.itemId) ? activePoint.itemId : null
    const nextPointIndex = nextPointItemId ? activePoint!.pointIndex : -1
    if (nextPointItemId !== lastActivePointItemId || nextPointIndex !== lastActivePointIndex) {
      return true
    }

    const nextSidebarHovered =
      uiStore.sidebarHoveredGameId === SLIDE_PATH_GAME_ID && selectedCount > 0
    if (nextSidebarHovered !== lastSidebarHoveredSlidePath) return true

    const alignRefId = uiStore.alignReferenceItemId
    const nextAlignRefId = alignRefId && activeSlidePathIds.has(alignRefId) ? alignRefId : null
    return nextAlignRefId !== lastAlignRefSlidePathId
  }

  function hasPointHandleVisibilityChanged(): boolean {
    const selectedIds = editorStore.activeScheme?.selectedItemIds.value
    const activePointItemId = uiStore.activeSlidePathPoint?.itemId ?? null
    let nextCount = 0
    for (const id of activeSlidePathIds) {
      if (selectedIds?.has(id) || activePointItemId === id) {
        if (!lastPointHandleIds.has(id)) return true
        nextCount++
      }
    }
    return nextCount !== lastPointHandleIds.size
  }

  // 节点颜色：正在编辑的节点用橙色，否则继承 segment 颜色或用默认浅灰
  function getPointColor(item: AppItem, pointIndex: number): number {
    const itemColor = getItemColor(item)
    const activePoint = uiStore.activeSlidePathPoint
    if (activePoint?.itemId === item.internalId && activePoint.pointIndex === pointIndex) {
      return ACTIVE_POINT_COLOR
    }
    if (itemColor !== DEFAULT_ITEM_COLOR) return itemColor
    return DEFAULT_POINT_COLOR
  }

  // 重建可见飞花道缓冲：仅在场景/范围变脏时扫描全量 items，拖拽预览帧直接复用缓存列表 O(K) 更新
  function rebuild() {
    if (isDisposed) return

    const hadInstances = segmentIndexMap.size > 0 || pointIndexMap.size > 0
    const nativeSpline = isNativeSplineActive.value
    const selectedIds = editorStore.activeScheme?.selectedItemIds.value
    const activePointItemId = uiStore.activeSlidePathPoint?.itemId ?? null

    if (slidePathItemsDirty) {
      cachedSlidePathItems = selectRenderItems(
        editorStore.activeScheme?.items.value ?? [],
        editorStore.renderItemIds ?? null
      ).filter(shouldRenderAsSlidePath)
      activeSlidePathIds = new Set(cachedSlidePathItems.map((item) => item.internalId))
      slidePathItemsDirty = false
    }
    const items = cachedSlidePathItems

    const nextPointHandleIds = new Set<string>()
    const entries: Array<{ item: AppItem; points: Vector3[]; showPoints: boolean }> = []
    let requiredSegments = 0
    let requiredPoints = 0
    for (const item of items) {
      const showPoints =
        !nativeSpline ||
        Boolean(selectedIds?.has(item.internalId)) ||
        activePointItemId === item.internalId
      if (showPoints) nextPointHandleIds.add(item.internalId)
      if (!showPoints && nativeSpline) continue

      const points = getSlidePathScenePoints(getPreviewItem(item))
      entries.push({ item, points, showPoints })
      if (showPoints) requiredPoints += points.length
      if (!nativeSpline) requiredSegments += Math.max(0, points.length - 1)
    }

    const segmentCount = nativeSpline ? 0 : requiredInstanceCount(requiredSegments)
    const pointCount = requiredInstanceCount(requiredPoints)
    ensureSegmentMeshPool(segmentCount)
    ensurePointMeshPool(pointCount)

    const currentSegmentMesh = segmentMesh.value
    const currentPointMesh = pointMesh.value
    if (!currentSegmentMesh || !currentPointMesh) return

    segmentIndexMap.clear()
    pointIndexMap.clear()
    lastPointHandleIds = nextPointHandleIds
    currentSegmentMesh.count = 0
    currentPointMesh.count = 0

    let segmentRenderIndex = 0
    let pointRenderIndex = 0

    for (const { item, points, showPoints } of entries) {
      if (showPoints) {
        for (
          let pointIndex = 0;
          pointIndex < points.length && pointRenderIndex < pointCount;
          pointIndex++
        ) {
          const point = points[pointIndex]!
          scratchScale.set(POINT_RADIUS, POINT_RADIUS, POINT_RADIUS)
          scratchPointMatrix.compose(point, scratchQuaternion.identity(), scratchScale)
          currentPointMesh.setMatrixAt(pointRenderIndex, scratchPointMatrix)
          scratchColor.setHex(getPointColor(item, pointIndex))
          currentPointMesh.setColorAt(pointRenderIndex, scratchColor)
          pointIndexMap.set(pointRenderIndex, { internalId: item.internalId, pointIndex })
          pointRenderIndex++
        }
      }

      if (!nativeSpline) {
        for (
          let segmentIndex = 0;
          segmentIndex < points.length - 1 && segmentRenderIndex < segmentCount;
          segmentIndex++
        ) {
          const matrix = buildSlidePathSegmentLocalMatrix(
            points[segmentIndex]!,
            points[segmentIndex + 1]!,
            scratchMatrix
          )
          if (!matrix) continue

          currentSegmentMesh.setMatrixAt(segmentRenderIndex, matrix)
          scratchColor.setHex(getItemColor(item))
          currentSegmentMesh.setColorAt(segmentRenderIndex, scratchColor)
          segmentIndexMap.set(segmentRenderIndex, { internalId: item.internalId, segmentIndex })
          segmentRenderIndex++
        }
      }
    }

    currentSegmentMesh.count = segmentRenderIndex
    currentPointMesh.count = pointRenderIndex
    snapshotColorState()

    if (segmentRenderIndex === 0 && pointRenderIndex === 0 && !hadInstances) {
      return
    }

    currentSegmentMesh.instanceMatrix.needsUpdate = true
    currentPointMesh.instanceMatrix.needsUpdate = true
    if (currentSegmentMesh.instanceColor) currentSegmentMesh.instanceColor.needsUpdate = true
    if (currentPointMesh.instanceColor) currentPointMesh.instanceColor.needsUpdate = true

    invalidateScene()
  }

  // 仅更新颜色：选中/hover/sidebar-hover 状态变化时调用，避免全量重建 matrix
  function updateAllColors() {
    if (isDisposed) return
    if (segmentIndexMap.size === 0 && pointIndexMap.size === 0) return

    const itemsMap = editorStore.itemsMap
    const currentSegmentMesh = segmentMesh.value
    const currentPointMesh = pointMesh.value

    if (currentSegmentMesh) {
      for (const [instanceId, entry] of segmentIndexMap.entries()) {
        if (instanceId >= currentSegmentMesh.count) continue
        const item = itemsMap.get(entry.internalId)
        if (!item) continue

        scratchColor.setHex(getItemColor(item))
        currentSegmentMesh.setColorAt(instanceId, scratchColor)
      }
      if (currentSegmentMesh.instanceColor) currentSegmentMesh.instanceColor.needsUpdate = true
    }

    if (currentPointMesh) {
      for (const [instanceId, entry] of pointIndexMap.entries()) {
        if (instanceId >= currentPointMesh.count) continue
        const item = itemsMap.get(entry.internalId)
        if (!item) continue

        scratchColor.setHex(getPointColor(item, entry.pointIndex))
        currentPointMesh.setColorAt(instanceId, scratchColor)
      }
      if (currentPointMesh.instanceColor) currentPointMesh.instanceColor.needsUpdate = true
    }

    snapshotColorState()
    invalidateScene()
  }

  // 对单个 instanced mesh 做 raycast，返回最近命中的实例信息
  function findClosestHit(
    raycaster: Raycaster,
    mesh: InstancedMesh | null,
    indexMap: Map<number, SegmentEntry | PointEntry>,
    kind: 'slide-path-segment' | 'slide-path-point'
  ): RaycastHit | null {
    if (!mesh || mesh.count === 0) return null

    mesh.updateWorldMatrix(true, false)
    const intersects = raycaster.intersectObject(mesh, false)
    for (const hit of intersects) {
      if (hit.instanceId === undefined) continue
      const entry = indexMap.get(hit.instanceId)
      if (!entry) continue

      return {
        instanceId: hit.instanceId,
        internalId: entry.internalId,
        distance: hit.distance,
        kind,
        pointIndex: 'pointIndex' in entry ? entry.pointIndex : undefined,
      }
    }

    return null
  }

  // pick 优先命中节点（用户更可能想编辑节点），其次命中 segment
  function pick(raycaster: Raycaster): RaycastHit | null {
    const pointHit = findClosestHit(raycaster, pointMesh.value, pointIndexMap, 'slide-path-point')
    if (pointHit) return pointHit
    return findClosestHit(raycaster, segmentMesh.value, segmentIndexMap, 'slide-path-segment')
  }

  // 将 scratchWorldPoint 中的世界坐标点投影到屏幕坐标，用于框选/套索的 hit test
  // 返回 false 表示点在相机背面或投影失败
  function projectScratchWorldPoint(
    camera: Camera,
    viewport: { width: number; height: number }
  ): boolean {
    camera.getWorldDirection(scratchCameraForward)
    scratchCameraDelta.subVectors(scratchWorldPoint, camera.position)
    if (scratchCameraDelta.dot(scratchCameraForward) <= 0) return false

    scratchWorldPoint.project(camera)
    if (!Number.isFinite(scratchWorldPoint.x) || !Number.isFinite(scratchWorldPoint.y)) {
      return false
    }

    scratchScreenPoint.x = (scratchWorldPoint.x + 1) * 0.5 * viewport.width
    scratchScreenPoint.y = (-scratchWorldPoint.y + 1) * 0.5 * viewport.height
    return true
  }

  // 直接按数学几何投影所有可见飞花道的节点与线段中点，不依赖 pointMesh/segmentMesh 渲染缓冲
  function visitRegionCandidates(
    camera: Camera,
    viewport: { width: number; height: number },
    visitor: (candidate: RegionCenterCandidate) => void
  ) {
    if (activeSlidePathIds.size === 0) return
    const itemsMap = editorStore.itemsMap

    for (const internalId of activeSlidePathIds) {
      const item = itemsMap.get(internalId)
      if (!item) continue
      const points = getSlidePathScenePoints(getPreviewItem(item))
      if (points.length < 2) continue

      for (let i = 0; i < points.length; i++) {
        const p = points[i]!
        scratchWorldPoint.set(p.x, -p.y, p.z)
        if (!projectScratchWorldPoint(camera, viewport)) continue
        visitor({ internalId, center: scratchScreenPoint })
      }

      for (let i = 0; i < points.length - 1; i++) {
        const a = points[i]!
        const b = points[i + 1]!
        scratchWorldPoint.set((a.x + b.x) * 0.5, -(a.y + b.y) * 0.5, (a.z + b.z) * 0.5)
        if (!projectScratchWorldPoint(camera, viewport)) continue
        visitor({ internalId, center: scratchScreenPoint })
      }
    }
  }

  const interactionAdapter = computed<InteractionAdapter>(() => ({
    pick,
    pickAsync: async (raycaster) => pick(raycaster),
    cancelPick: () => {},
    forEachRegionCenterCandidate: (camera, viewport, visitor) => {
      visitRegionCandidates(camera, viewport, visitor)
    },
  }))

  // hover 状态变化时更新颜色，相同 hit 不重复刷新
  function setHoveredHit(hit: RaycastHit | null) {
    const same =
      hoveredHit?.internalId === hit?.internalId &&
      hoveredHit?.kind === hit?.kind &&
      hoveredHit?.pointIndex === hit?.pointIndex
    if (same) return

    hoveredHit = hit ? { ...hit } : null
    updateAllColors()
  }

  // Gizmo 拖拽时接收所有物品的新矩阵，仅追踪有可见实例的飞花道物品后触发重建
  function updateItemWorldMatrices(idToWorldMatrixMap: Map<string, Matrix4>) {
    if (activeSlidePathIds.size === 0 && itemPreviewMatrices.size === 0) {
      return
    }

    const nativeSpline = isNativeSplineActive.value
    const selectedIds = nativeSpline ? editorStore.activeScheme?.selectedItemIds.value : undefined
    const activePointItemId = nativeSpline ? (uiStore.activeSlidePathPoint?.itemId ?? null) : null
    const nextMap = new Map<string, Matrix4>()

    for (const [id, matrix] of idToWorldMatrixMap.entries()) {
      if (!activeSlidePathIds.has(id)) continue
      if (nativeSpline && !selectedIds?.has(id) && activePointItemId !== id) continue

      const existing = itemPreviewMatrices.get(id)
      if (existing) {
        existing.copy(matrix)
        nextMap.set(id, existing)
      } else {
        nextMap.set(id, matrix.clone())
      }
    }

    if (nextMap.size === 0 && itemPreviewMatrices.size === 0) return
    itemPreviewMatrices = nextMap
    rebuild()
  }

  // 单节点编辑预览：Gizmo 拖拽过程中实时更新节点位置，松手后由 withSlidePathWorldPoint 写回
  function previewPoint(itemId: string, pointIndex: number, worldPoint: Vector3) {
    pointPreview = { itemId, pointIndex, worldPoint: worldPoint.clone() }
    rebuild()
  }

  // 拖拽结束或切换选区时清除预览状态，恢复到持久化数据
  function clearPreview() {
    if (itemPreviewMatrices.size === 0 && !pointPreview) return
    itemPreviewMatrices = new Map()
    pointPreview = null
    rebuild()
  }

  // 方案切换或可见范围变更时同步重建；场景数据变更在事务记录 renderChanges 后按需重建
  watch(
    [() => editorStore.activeSchemeId, () => editorStore.renderItemIds],
    ([schemeId, renderItemIds]) => {
      hoveredHit = null
      lastSchemeId = schemeId
      lastSceneVersion = editorStore.sceneVersion
      lastRenderItemIds = renderItemIds ?? null
      slidePathItemsDirty = true
      rebuild()
    },
    {
      flush: 'sync',
      immediate: true,
    }
  )

  watch(
    () => editorStore.sceneVersion,
    (sceneVersion) => {
      const schemeId = editorStore.activeSchemeId
      const normalizedRenderIds = editorStore.renderItemIds ?? null
      if (
        sceneVersion === lastSceneVersion &&
        schemeId === lastSchemeId &&
        normalizedRenderIds === lastRenderItemIds
      ) {
        return
      }

      hoveredHit = null
      const canSkipEmptyRebuild =
        activeSlidePathIds.size === 0 &&
        schemeId !== null &&
        schemeId === lastSchemeId &&
        normalizedRenderIds === lastRenderItemIds &&
        lastSceneVersion >= 0
      if (canSkipEmptyRebuild) {
        const changes = editorStore.getRenderChanges?.(schemeId, lastSceneVersion) ?? null
        if (changes) {
          let hasSlidePathChange = false
          for (const item of changes.values()) {
            if (item && isSlidePathItem(item)) {
              hasSlidePathChange = true
              break
            }
          }
          if (!hasSlidePathChange) {
            lastSceneVersion = sceneVersion
            return
          }
        }
      }

      lastSchemeId = schemeId
      lastSceneVersion = sceneVersion
      lastRenderItemIds = normalizedRenderIds
      slidePathItemsDirty = true
      rebuild()
    }
  )

  watch(isNativeSplineActive, () => {
    if (activeSlidePathIds.size > 0 || segmentIndexMap.size > 0 || pointIndexMap.size > 0) {
      rebuild()
    }
  })

  watch(
    [
      () => editorStore.activeScheme?.selectedItemIds.value,
      () => editorStore.selectionVersion,
      () => uiStore.activeSlidePathPoint,
      () => uiStore.sidebarHoveredGameId,
      () => uiStore.alignReferenceItemId,
    ],
    () => {
      if (activeSlidePathIds.size === 0 && segmentIndexMap.size === 0 && pointIndexMap.size === 0) {
        return
      }
      if (isNativeSplineActive.value && hasPointHandleVisibilityChanged()) {
        rebuild()
        return
      }
      if ((segmentIndexMap.size === 0 && pointIndexMap.size === 0) || !hasColorStateChanged()) {
        return
      }
      updateAllColors()
    }
  )

  onUnmounted(() => {
    isDisposed = true
    segmentMesh.value?.dispose()
    pointMesh.value?.dispose()
    segmentMesh.value = null
    pointMesh.value = null
    segmentGeometry.dispose()
    pointGeometry.dispose()
    segmentMaterial.dispose()
    pointMaterial.dispose()
  })

  return {
    segmentMesh,
    pointMesh,
    interactionAdapter,
    setHoveredHit,
    updateItemWorldMatrices,
    previewPoint,
    clearPreview,
  }
}
