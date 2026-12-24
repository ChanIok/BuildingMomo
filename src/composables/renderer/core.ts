import { useRenderItems } from '@/composables/renderer/shared/renderItems'
import { retainInstances } from '@/composables/renderer/shared/retainInstances'
import { ref, shallowRef, watch, onUnmounted, computed, type Ref } from 'vue'
import {
  BoxGeometry,
  Frustum,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  MeshBasicMaterial,
  Sphere,
  Vector3,
  WebGLRenderTarget,
  type Camera,
  type Raycaster,
  type WebGLRenderer,
} from 'three'
import { ObjectBVH } from 'three-mesh-bvh'
import { useEditorStore } from '@/stores/editorStore'
import { useGameDataStore } from '@/stores/gameDataStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useUIStore } from '@/stores/uiStore'
import { useThrottleFn } from '@vueuse/core'
import type { ViewPreset } from '@/types/editor'
import { useBoxMode } from '@/composables/renderer/modes/useBoxMode'
import { useIconMode } from '@/composables/renderer/modes/useIconMode'
import { useSimpleBoxMode } from '@/composables/renderer/modes/useSimpleBoxMode'
import { useModelMode, type ModelStreamCameraPose } from '@/composables/renderer/modes/useModelMode'
import { furnitureRender } from '@/composables/renderer/furnitureRenderState'
import { useInstanceColor } from '@/composables/renderer/shared/useInstanceColor'
import { useInstanceMatrix } from '@/composables/renderer/shared/useInstanceMatrix'
import { useSelectionOutline } from '@/composables/renderer/shared/useSelectionOutline'
import {
  createRaycastTask,
  cancelTask,
  raycastInstancedMeshAsync,
} from '@/composables/renderer/shared/asyncRaycast'
import type {
  InteractionAdapter,
  RaycastHit,
  RaycastTask,
  RegionViewport,
  RegionCenterCandidate,
} from './types'
import { initBVH } from './bvh'
import { initEulerMatrixCache, type FurnitureLayer } from '@nuan5-pro/render'
import { requiredInstanceCount } from '@/lib/viewport/renderInstanceBudget'
import { invalidateOverlay, invalidateScene } from '@/composables/viewport/useSceneInvalidate'
import { beginPhase, endPhase } from '@/lib/perf/renderProfiler'
import { SLIDE_PATH_GAME_ID } from '@/lib/geometry/slidePath'
import type { ScreenPoint } from '@/lib/geometry/screenGeometry'
import { SceneAnalysisError } from '@/lib/sceneAnalysis/types'
import { waitForCaptureReady, type CaptureWaitBudget } from '@/lib/sceneAnalysis/images'

// 全局 BVH 初始化标志（确保只初始化一次）
let bvhInitialized = false

type InteractiveDragLayer = FurnitureLayer & {
  setVfxSuspended?: (suspended: boolean) => void
  setDraggedIds?: (ids: Iterable<string> | null) => void
}

export function useThreeInstancedRenderer(
  isTransformDragging?: Ref<boolean>,
  getCameraPose?: () => ModelStreamCameraPose | null
) {
  const editorStore = useEditorStore()
  const gameDataStore = useGameDataStore()
  const settingsStore = useSettingsStore()
  const uiStore = useUIStore()
  const getRenderItems = useRenderItems()

  // 初始化 BVH 加速（仅执行一次）
  if (!bvhInitialized) {
    initBVH()
    bvhInitialized = true
  }
  initEulerMatrixCache()

  // 初始化各模式 composables
  const boxMode = useBoxMode()
  const iconMode = useIconMode()
  const simpleBoxMode = useSimpleBoxMode()
  const modelMode = useModelMode()

  // 初始化颜色管理器
  const colorManager = useInstanceColor()

  // 初始化矩阵更新器
  const matrixUpdater = useInstanceMatrix()

  // 初始化 Model 模式描边管理器（屏幕空间）
  const selectionOutline = useSelectionOutline()

  // 全局索引映射（用于 box/icon/simple-box 模式）
  const indexToIdMap = shallowRef(new Map<number, string>())
  const idToIndexMap = shallowRef(new Map<string, number>())
  let isDisposed = false
  const interactionReady = ref(false)

  // 重建调度器：保证同一时刻只有一个 rebuild 在执行，后续请求合并到下一轮
  let rebuildPending = false
  let rebuildRunner: Promise<void> | null = null
  let requestedRebuildSeq = 0
  let committedScheme: typeof editorStore.activeScheme = null
  let committedSceneVersion = -1
  let deferredRebuildAfterDrag = false
  let modelPickBVH: ObjectBVH | null = null
  let modelPickMeshMap: Map<string, InstancedMesh> | null = null
  let modelPickBoundsDirty = false
  let idlePickWarmHandle: number | null = null
  let idlePickWarmUsesRic = false
  let outlinePrewarmed = false
  let lastPaintedSelection: Set<string> | null = null

  function cancelIdlePickIndexWarm() {
    if (idlePickWarmHandle === null) return
    if (idlePickWarmUsesRic && typeof cancelIdleCallback === 'function') {
      cancelIdleCallback(idlePickWarmHandle)
    } else {
      clearTimeout(idlePickWarmHandle)
    }
    idlePickWarmHandle = null
    idlePickWarmUsesRic = false
  }

  function invalidateModelPickIndex(scheduleIdleWarm = false) {
    cancelIdlePickIndexWarm()
    modelPickBVH = null
    modelPickMeshMap = null
    modelPickBoundsDirty = false
    if (!scheduleIdleWarm || isDisposed) return
    // When nuan5-render provides its own TLAS pick(), avoid building a redundant Three ObjectBVH over model batches.
    if (typeof furnitureRender.value?.pick === 'function') return
    const run = () => {
      idlePickWarmHandle = null
      idlePickWarmUsesRic = false
      if (
        isDisposed ||
        !interactionReady.value ||
        settingsStore.settings.threeDisplayMode !== 'model'
      ) {
        return
      }
      if (!modelPickBVH) rebuildModelPickIndex()
    }
    if (typeof requestIdleCallback === 'function') {
      idlePickWarmUsesRic = true
      idlePickWarmHandle = requestIdleCallback(run, { timeout: 600 })
    }
  }

  function isViewportCaptureReady() {
    const mode = settingsStore.settings.threeDisplayMode
    return (
      !isDisposed &&
      !rebuildPending &&
      !rebuildRunner &&
      !isTransformDragging?.value &&
      interactionReady.value &&
      committedScheme === editorStore.activeScheme &&
      committedSceneVersion === editorStore.sceneVersion &&
      (mode !== 'model' || modelMode.isProjectionCurrent())
    )
  }

  function isModelCaptureReady() {
    return settingsStore.settings.threeDisplayMode === 'model' && isViewportCaptureReady()
  }

  function buildSidebarHoveredItemIds(): Set<string> | null {
    const scheme = editorStore.activeScheme
    if (!scheme) return null
    const hoveredGameId = uiStore.sidebarHoveredGameId
    if (hoveredGameId === null) return null

    const selectedIds = scheme.selectedItemIds.value
    if (selectedIds.size === 0) return null

    const hoveredIds = new Set<string>()
    for (const id of selectedIds) {
      const item = editorStore.itemsMap.get(id)
      if (item?.gameId === hoveredGameId) {
        hoveredIds.add(item.internalId)
      }
    }
    return hoveredIds.size > 0 ? hoveredIds : null
  }

  function syncSidebarHoveredIds() {
    colorManager.setSidebarHoveredItemIds(buildSidebarHoveredItemIds())
  }

  function getEffectiveHoveredIds(): Set<string> | null {
    const sidebarHovered = colorManager.sidebarHoveredItemIds.value
    if (sidebarHovered && sidebarHovered.size > 0) {
      return sidebarHovered
    }
    if (colorManager.hoveredItemId.value) {
      return new Set([colorManager.hoveredItemId.value])
    }
    return null
  }

  function resolveDraggedItemIds(): ReadonlySet<string> | readonly string[] {
    const activePoint = uiStore.activeSlidePathPoint
    if (activePoint) return [activePoint.itemId]
    return editorStore.activeScheme?.selectedItemIds.value ?? []
  }

  function syncLayerInteractiveDrag(dragging: boolean) {
    const layer = modelMode.getLayer?.() as InteractiveDragLayer | null
    layer?.setVfxSuspended?.(dragging)
    layer?.setDraggedIds?.(dragging ? resolveDraggedItemIds() : null)
  }

  function syncModelSelectionOutline(
    selectedIds = editorStore.activeScheme?.selectedItemIds.value ?? new Set<string>(),
    hoveredIds = getEffectiveHoveredIds()
  ) {
    const fallbackMesh = modelMode.fallbackMesh.value
    selectionOutline.reconcileMaskMeshes(modelMode.meshMap.value, fallbackMesh)
    selectionOutline.updateMasks(
      selectedIds,
      hoveredIds,
      modelMode.meshMap.value,
      modelMode.internalIdToMeshInfo.value,
      fallbackMesh
    )
  }

  function updateHoverOutlineOnly() {
    const hoveredIds = getEffectiveHoveredIds()
    const outlineWithHover = selectionOutline as typeof selectionOutline & {
      updateHover?: (
        hoveredIds: Set<string> | null,
        meshMap: Map<string, InstancedMesh>,
        internalIdToMeshInfo: Map<string, { meshKey: string; localIndex: number }>,
        fallbackMesh: InstancedMesh | null
      ) => void
    }
    if (typeof outlineWithHover.updateHover === 'function') {
      outlineWithHover.updateHover(
        hoveredIds,
        modelMode.meshMap.value,
        modelMode.internalIdToMeshInfo.value,
        modelMode.fallbackMesh.value
      )
      return
    }
    const selectedItemIds = editorStore.activeScheme?.selectedItemIds.value ?? new Set<string>()
    selectionOutline.updateMasks(
      selectedItemIds,
      hoveredIds,
      modelMode.meshMap.value,
      modelMode.internalIdToMeshInfo.value,
      modelMode.fallbackMesh.value
    )
  }

  async function rebuildLoop() {
    while (rebuildPending && !isDisposed) {
      rebuildPending = false
      const seq = requestedRebuildSeq
      await rebuildInstances(seq)
    }
  }

  function scheduleRebuild() {
    if (isDisposed) return

    requestedRebuildSeq++
    modelMode.cancelPending()
    rebuildPending = true
    if (rebuildRunner) return

    rebuildRunner = rebuildLoop()
      .catch((error) => {
        console.error('[ThreeInstancedRenderer] rebuild failed:', error)
      })
      .finally(() => {
        rebuildRunner = null
        if (rebuildPending && !isDisposed) {
          scheduleRebuild()
        }
      })
  }

  /** Wait for the same projection used by picking and the live viewport. */
  async function waitUntilCaptureReady(
    mode: 'model' | 'viewport',
    signal: AbortSignal,
    budget?: CaptureWaitBudget,
    environmentReady: () => boolean = () => true
  ) {
    const projectionReady = mode === 'model' ? isModelCaptureReady : isViewportCaptureReady
    await waitForCaptureReady(
      signal,
      () => {
        if (mode === 'model' && settingsStore.settings.threeDisplayMode !== 'model')
          throw new SceneAnalysisError('unavailable', 'Switch to model view before scene rendering')
        return projectionReady() && environmentReady()
      },
      mode === 'model'
        ? 'Model viewport did not finish rebuilding before capture timed out'
        : 'The model viewport did not become ready before capture timed out',
      budget,
      () => rebuildRunner
    )
  }

  /**
   * 主重建函数（路由到对应模式）
   */
  async function rebuildInstances(seq: number) {
    if (isDisposed) return

    const mode = settingsStore.settings.threeDisplayMode
    const currentScheme = editorStore.activeScheme
    const items = getRenderItems()
    const version = editorStore.sceneVersion
    const isStale = () =>
      isDisposed ||
      seq !== requestedRebuildSeq ||
      editorStore.activeScheme !== currentScheme ||
      editorStore.sceneVersion !== version
    const meshTarget = boxMode.mesh.value
    const iconMeshTarget = iconMode.mesh.value
    const simpleBoxMeshTarget = simpleBoxMode.mesh.value
    syncSidebarHoveredIds()

    // 隐藏其他模式的 mesh
    if (mode !== 'box' && meshTarget) {
      meshTarget.count = 0
    }
    if (mode !== 'icon' && iconMeshTarget) {
      iconMeshTarget.count = 0
    }
    if (mode !== 'simple-box' && simpleBoxMeshTarget) {
      simpleBoxMeshTarget.count = 0
    }
    if (mode !== 'model') {
      modelMode.setVisible(false)
      if (modelMode.fallbackMesh.value) {
        modelMode.fallbackMesh.value.count = 0
        modelMode.fallbackMesh.value.visible = false
      }
      selectionOutline.reconcileMaskMeshes(new Map<string, InstancedMesh>(), null)
    }

    // 执行对应模式的重建
    switch (mode) {
      case 'box':
        boxMode.rebuild(items)
        break
      case 'icon':
        if (!(await iconMode.rebuild(items, isStale))) return
        break
      case 'simple-box':
        simpleBoxMode.rebuild(items)
        break
      case 'model':
        // 若本轮构建被模型模式内部中断（方案切换等），跳过后续提交，等待下一轮
        const committed = await modelMode.rebuild({
          items,
          isStale,
          getCameraPose,
          onProgressiveCommit: () => {
            if (isDisposed || isStale()) return
            invalidateModelPickIndex(false)
            const selectedIds = editorStore.activeScheme?.selectedItemIds.value ?? new Set<string>()
            const hoveredIds = getEffectiveHoveredIds()
            if (selectedIds.size > 0 || (hoveredIds && hoveredIds.size > 0)) {
              syncModelSelectionOutline(selectedIds, hoveredIds)
            }
          },
        })
        if (!committed || isStale()) {
          return
        }

        syncLayerInteractiveDrag(Boolean(isTransformDragging?.value))
        committedScheme = currentScheme
        committedSceneVersion = version
        interactionReady.value = true
        if (!modelMode.structureChanged) {
          colorManager.updateModelItems(
            modelMode.changedItems,
            modelMode.meshMap.value,
            modelMode.internalIdToMeshInfo.value,
            modelMode.fallbackMesh.value
          )
          if (modelMode.splineChanged) {
            invalidateModelPickIndex(true)
            syncModelSelectionOutline()
            invalidateScene({ shadows: true })
            return
          }
          if (modelMode.matricesChanged) {
            modelPickBoundsDirty = true
            if (modelMode.matricesApplied) {
              selectionOutline.updateMatrices(modelMode.meshMap.value, modelMode.fallbackMesh.value)
            }
          }
          invalidateScene()
          return
        }

        // Defer ObjectBVH construction until first hover/click or idle slice to keep load/commit unblocked.
        invalidateModelPickIndex(true)
        syncModelSelectionOutline()

        // Model 模式使用独立的索引映射，直接返回不更新全局映射
        colorManager.updateInstancesColor(
          mode,
          meshTarget,
          iconMeshTarget,
          simpleBoxMeshTarget,
          modelMode.indexToIdMap.value,
          modelMode.meshMap.value,
          modelMode.internalIdToMeshInfo.value,
          modelMode.fallbackMesh.value
        )

        invalidateScene()
        return
    }

    // 当前构建已过期，直接丢弃结果（下一轮会提交最新状态）
    if (isStale()) {
      return
    }

    // 非 Model 模式：构建全局索引映射
    const map = new Map<number, string>()
    const instanceCount = requiredInstanceCount(items.length)

    for (let index = 0; index < instanceCount; index++) {
      const item = items[index]
      if (!item) continue
      map.set(index, item.internalId)
    }

    indexToIdMap.value = map
    const reverseMap = new Map<string, number>()
    for (const [index, id] of map.entries()) {
      reverseMap.set(id, index)
    }
    idToIndexMap.value = reverseMap
    committedScheme = currentScheme
    committedSceneVersion = version
    interactionReady.value = true

    // 更新颜色
    // 重新获取 mesh 引用，因为 rebuild 可能重新创建了 mesh（例如首次进入 Icon 模式时）
    colorManager.updateInstancesColor(
      mode,
      boxMode.mesh.value,
      iconMode.mesh.value,
      simpleBoxMode.mesh.value,
      map
    )
    lastPaintedSelection = new Set(editorStore.activeScheme?.selectedItemIds.value ?? [])

    invalidateScene()
  }

  /**
   * 更新选中实例的矩阵（Gizmo 拖拽时调用）
   *
   * @param skipBVHRefit - 是否跳过 BVH 重建（拖拽过程中应传 true 以提升性能）
   */
  function updateSelectedInstancesMatrix(
    idToWorldMatrixMap: Map<string, Matrix4>,
    skipBVHRefit: boolean = false
  ) {
    if (!interactionReady.value) return
    const mode = settingsStore.settings.threeDisplayMode
    const meshTarget = boxMode.mesh.value
    const iconMeshTarget = iconMode.mesh.value
    const simpleBoxMeshTarget = simpleBoxMode.mesh.value

    // Model 模式使用独立的索引映射
    const currentIdToIndexMap = mode === 'model' ? modelMode.idToIndexMap.value : idToIndexMap.value

    if (mode === 'model') modelMode.updateMatrices(idToWorldMatrixMap)

    const fallbackMesh = modelMode.fallbackMesh.value
    const hasFallback = Boolean(fallbackMesh && fallbackMesh.count > 0)
    if (mode !== 'model' || hasFallback) {
      let directMatrices: Map<string, Matrix4> | null = idToWorldMatrixMap
      if (mode === 'model') {
        directMatrices = null
        const meshInfoMap = modelMode.internalIdToMeshInfo.value
        for (const [id, matrix] of idToWorldMatrixMap) {
          if (meshInfoMap.get(id)?.meshKey === '-1') {
            if (!directMatrices) directMatrices = new Map()
            directMatrices.set(id, matrix)
          }
        }
      }

      if (directMatrices && directMatrices.size > 0) {
        matrixUpdater.updateSelectedInstancesMatrix(
          directMatrices,
          mode,
          meshTarget,
          iconMeshTarget,
          simpleBoxMeshTarget,
          currentIdToIndexMap,
          iconMode.currentIconNormal.value,
          iconMode.currentIconUp.value,
          // Model 模式额外参数
          modelMode.meshMap.value,
          modelMode.internalIdToMeshInfo.value,
          fallbackMesh,
          // 性能优化参数
          skipBVHRefit
        )
      }
    }

    // Packed masks have their own matrices, so preview transforms must also
    // update their highlighted subset. Refit picking bounds on the next pick.
    if (mode === 'model') {
      modelPickBoundsDirty = true
    }
    if (mode === 'model' && skipBVHRefit) {
      selectionOutline.updateMatrices(modelMode.meshMap.value, modelMode.fallbackMesh.value)
    } else if (mode === 'model') {
      const selectedItemIds = editorStore.activeScheme?.selectedItemIds.value ?? new Set()
      selectionOutline.updateMasks(
        selectedItemIds,
        getEffectiveHoveredIds(),
        modelMode.meshMap.value,
        modelMode.internalIdToMeshInfo.value,
        modelMode.fallbackMesh.value
      )
    }

    invalidateScene()
  }

  function refreshOutlineForSplinePreview(itemId: string) {
    modelPickBoundsDirty = true
    const selectedItemIds = editorStore.activeScheme?.selectedItemIds.value ?? new Set<string>()
    const hoveredIds = getEffectiveHoveredIds()
    if (!selectedItemIds.has(itemId) && !hoveredIds?.has(itemId)) return

    syncModelSelectionOutline(selectedItemIds, hoveredIds)
  }

  function previewSlidePathPoint(itemId: string, pointIndex: number, worldPoint: Vector3) {
    if (!interactionReady.value || settingsStore.settings.threeDisplayMode !== 'model') return
    if (!modelMode.previewSlidePathPoint?.(itemId, pointIndex, worldPoint)) return
    refreshOutlineForSplinePreview(itemId)
  }

  function clearSlidePathPreview() {
    const clearedId = modelMode.clearSlidePathPreview?.()
    if (!clearedId) return
    if (settingsStore.settings.threeDisplayMode === 'model') {
      refreshOutlineForSplinePreview(clearedId)
    }
  }

  const isNativeSlidePathActive = computed(
    () =>
      settingsStore.settings.threeDisplayMode === 'model' &&
      (Boolean(modelMode.getLayer?.()?.getConfig(SLIDE_PATH_GAME_ID)) ||
        Boolean(gameDataStore.getFurnitureModelConfig?.(SLIDE_PATH_GAME_ID))) &&
      !(modelMode.isSlidePathAssetFailed?.value ?? false)
  )

  /**
   * 设置 hover 物品 ID（用于高亮显示）
   */
  function setHoveredItemId(id: string | null) {
    if (colorManager.hoveredItemId.value === id && !colorManager.suppressedHoverId.value) return
    const mode = settingsStore.settings.threeDisplayMode
    const meshTarget = boxMode.mesh.value
    const iconMeshTarget = iconMode.mesh.value
    const simpleBoxMeshTarget = simpleBoxMode.mesh.value

    // Model 模式使用独立的索引映射
    const currentIdToIndexMap = mode === 'model' ? modelMode.idToIndexMap.value : idToIndexMap.value

    if (mode === 'model') {
      // Model 模式：hover 不影响颜色（由描边系统处理），只需更新 mask
      // 注意：参照物颜色由 rebuild/参照物变化 watcher 负责更新，hover 不改变

      // ✅ 新增：hover 抑制逻辑（与 Box 模式保持一致）
      // 如果当前有被抑制的 hover ID，且传入的 ID 依然是它，则忽略（保持选中状态的描边）
      if (colorManager.suppressedHoverId.value && id === colorManager.suppressedHoverId.value) {
        return
      }

      // 如果鼠标移到了其他物体或空处，解除抑制
      if (colorManager.suppressedHoverId.value && id !== colorManager.suppressedHoverId.value) {
        colorManager.suppressedHoverId.value = null
        if (colorManager.hoveredItemId.value === id) return
      }

      colorManager.hoveredItemId.value = id

      const outlineStart = beginPhase('hover.outlineUpdate')
      updateHoverOutlineOnly()
      endPhase('hover.outlineUpdate', outlineStart)
      invalidateOverlay()
      return
    }

    // Box/Icon/SimpleBox 模式：使用颜色系统处理 hover 高亮
    colorManager.setHoveredItemId(
      id,
      mode,
      meshTarget,
      iconMeshTarget,
      simpleBoxMeshTarget,
      currentIdToIndexMap
    )

    invalidateScene()
  }

  /**
   * 更新图标朝向（仅 Icon 模式）
   */
  function updateIconFacing(normal: [number, number, number], up?: [number, number, number]) {
    iconMode.updateFacing(normal, up)
    invalidateScene()
  }

  /**
   * 设置图标朝向自动管理
   *
   * 根据相机位置和视图预设自动更新图标朝向
   * - 正交视图：固定朝向（基于视图预设）
   * - 透视视图：图标朝向相机（billboard 效果）
   */
  function setupIconFacing(
    cameraPosition: Ref<[number, number, number]>,
    cameraLookAt: Ref<[number, number, number]>,
    cameraUp: Ref<[number, number, number]>,
    currentViewPreset: Ref<ViewPreset | null>
  ) {
    // 创建节流函数，用于透视视图下的图标朝向更新（避免过于频繁的更新）
    const updateIconFacingThrottled = useThrottleFn(
      (normal: [number, number, number], up?: [number, number, number]) => {
        updateIconFacing(normal, up)
      },
      150
    ) // 每150ms最多更新一次

    // 在视图或模式变化时，更新 Icon 面朝方向（仅图标模式）
    watch(
      [
        () => settingsStore.settings.threeDisplayMode,
        () => currentViewPreset.value,
        () => cameraPosition.value, // 监听相机位置，用于透视视图下的实时跟随
        () => cameraLookAt.value, // 监听相机目标，用于计算朝向
      ],
      ([mode, preset, camPos, camTarget]) => {
        if (mode !== 'icon') {
          return
        }

        let normal: [number, number, number] = [0, 0, 1]

        // 如果是正交视图预设，使用固定朝向
        if (preset && preset !== 'perspective') {
          let up: [number, number, number] = [0, 0, 1]

          switch (preset) {
            case 'top':
              normal = [0, 0, 1] // 顶视图看 XY 平面
              up = [0, 1, 0] // Y轴朝上
              break
            case 'bottom':
              normal = [0, 0, -1]
              up = [0, -1, 0] // 翻转 180 度
              break
            case 'front':
              normal = [0, -1, 0]
              up = [0, 0, 1] // Z轴朝上
              break
            case 'back':
              normal = [0, 1, 0]
              up = [0, 0, 1] // Z轴朝上
              break
            case 'right':
              normal = [1, 0, 0]
              up = [0, 0, 1] // Z轴朝上
              break
            case 'left':
              normal = [-1, 0, 0]
              up = [0, 0, 1] // Z轴朝上
              break
          }
          // 正交视图：立即更新，无需节流（切换频率低）
          updateIconFacing(normal, up)
        } else {
          // 透视视图：计算从目标点指向相机的方向，使图标法线朝向相机（图标面向相机）
          const dirX = camPos[0] - camTarget[0]
          const dirY = camPos[1] - camTarget[1]
          const dirZ = camPos[2] - camTarget[2]

          // 归一化向量
          const len = Math.sqrt(dirX * dirX + dirY * dirY + dirZ * dirZ)
          if (len > 0.0001) {
            normal = [dirX / len, dirY / len, dirZ / len]
          }

          // 透视视图：使用节流更新，并传入 cameraUp 向量防止图标绕法线旋转
          updateIconFacingThrottled(normal, cameraUp.value)
        }
      },
      { immediate: true }
    )
  }

  // 当前活动的异步射线检测任务（用于取消）
  let activeRaycastTask: RaycastTask | null = null
  const geometryCenterCache = new WeakMap<object, Vector3>()
  /** projectionMatrix * matrixWorldInverse，每轮区域选择开始时更新 */
  const scratchRegionProjView = new Matrix4()
  /** 每轮区域选择开始时更新的视锥，用于按 batch 包围球整批剔除 */
  const scratchRegionFrustum = new Frustum()
  const scratchRegionSphere = new Sphere()
  /** 相机注视方向（世界空间），与 matrixWorldInverse 第三行约定一致，用于等价于「视图 z>=0」的前方剔除 */
  const scratchCameraForward = new Vector3()
  /** 区域选择 visitor 的 center：仅在 visitor 同步回调执行期间有效 */
  const scratchRegionCenterScreen: ScreenPoint = { x: 0, y: 0 }

  function getActiveInstancedMesh(mode: string): InstancedMesh | null {
    if (mode === 'icon') return iconMode.mesh.value
    if (mode === 'simple-box') return simpleBoxMode.mesh.value
    return boxMode.mesh.value
  }

  function getGeometryLocalCenter(mesh: InstancedMesh): Vector3 | null {
    const geometry = mesh.geometry
    if (!geometry.boundingBox) {
      geometry.computeBoundingBox()
    }

    const boundingBox = geometry.boundingBox
    if (!boundingBox) return null

    let cachedCenter = geometryCenterCache.get(geometry)
    if (!cachedCenter) {
      cachedCenter = new Vector3()
      boundingBox.getCenter(cachedCenter)
      geometryCenterCache.set(geometry, cachedCenter)
    }

    return cachedCenter
  }

  function forEachMeshRegionCenterCandidate(
    mesh: InstancedMesh | null,
    idMap: ReadonlyMap<number, string>,
    camera: Camera,
    viewport: RegionViewport,
    visitor: (candidate: RegionCenterCandidate) => void
  ) {
    if (!mesh || mesh.count === 0 || idMap.size === 0) return

    mesh.updateWorldMatrix(true, false)

    if (
      mesh.frustumCulled &&
      mesh.boundingSphere &&
      !mesh.boundingSphere.isEmpty() &&
      Number.isFinite(mesh.boundingSphere.radius)
    ) {
      scratchRegionSphere.copy(mesh.boundingSphere).applyMatrix4(mesh.matrixWorld)
      if (!scratchRegionFrustum.intersectsSphere(scratchRegionSphere)) return
    }

    const localCenter = getGeometryLocalCenter(mesh)
    if (!localCenter) return

    const lx = localCenter.x
    const ly = localCenter.y
    const lz = localCenter.z

    const matArr = mesh.instanceMatrix.array
    const mw = mesh.matrixWorld.elements
    const mw0 = mw[0]!
    const mw1 = mw[1]!
    const mw2 = mw[2]!
    const mw4 = mw[4]!
    const mw5 = mw[5]!
    const mw6 = mw[6]!
    const mw8 = mw[8]!
    const mw9 = mw[9]!
    const mw10 = mw[10]!
    const mw12 = mw[12]!
    const mw13 = mw[13]!
    const mw14 = mw[14]!

    const pv = scratchRegionProjView.elements
    const pv0 = pv[0]!
    const pv1 = pv[1]!
    const pv3 = pv[3]!
    const pv4 = pv[4]!
    const pv5 = pv[5]!
    const pv7 = pv[7]!
    const pv8 = pv[8]!
    const pv9 = pv[9]!
    const pv11 = pv[11]!
    const pv12 = pv[12]!
    const pv13 = pv[13]!
    const pv15 = pv[15]!

    const camX = camera.position.x
    const camY = camera.position.y
    const camZ = camera.position.z
    const fwdX = scratchCameraForward.x
    const fwdY = scratchCameraForward.y
    const fwdZ = scratchCameraForward.z
    const halfW = viewport.width * 0.5
    const halfH = viewport.height * 0.5

    for (let instanceId = 0; instanceId < mesh.count; instanceId++) {
      const internalId = idMap.get(instanceId)
      if (!internalId) continue

      const base = instanceId * 16
      const ix =
        matArr[base]! * lx + matArr[base + 4]! * ly + matArr[base + 8]! * lz + matArr[base + 12]!
      const iy =
        matArr[base + 1]! * lx +
        matArr[base + 5]! * ly +
        matArr[base + 9]! * lz +
        matArr[base + 13]!
      const iz =
        matArr[base + 2]! * lx +
        matArr[base + 6]! * ly +
        matArr[base + 10]! * lz +
        matArr[base + 14]!

      const wx = mw0 * ix + mw4 * iy + mw8 * iz + mw12
      const wy = mw1 * ix + mw5 * iy + mw9 * iz + mw13
      const wz = mw2 * ix + mw6 * iy + mw10 * iz + mw14

      if ((wx - camX) * fwdX + (wy - camY) * fwdY + (wz - camZ) * fwdZ <= 0) {
        continue
      }

      const invW = 1 / (pv3 * wx + pv7 * wy + pv11 * wz + pv15)
      const ndcX = (pv0 * wx + pv4 * wy + pv8 * wz + pv12) * invW
      const ndcY = (pv1 * wx + pv5 * wy + pv9 * wz + pv13) * invW
      if (!Number.isFinite(ndcX) || !Number.isFinite(ndcY)) {
        continue
      }

      scratchRegionCenterScreen.x = (ndcX + 1) * halfW
      scratchRegionCenterScreen.y = (-ndcY + 1) * halfH
      visitor({ internalId, center: scratchRegionCenterScreen })
    }
  }

  /**
   * 返回 model 模式下所有可遍历的 mesh 及其局部索引映射（含 fallbackMesh）。
   * 拾取索引和区域选择共用这份模型 / fallback 遍历；区域选择会跳过 spline 键以改由飞花道渲染器做逐节点投影。
   */
  function getModelMeshesWithIndexMap(includeSplines = true): Array<{
    mesh: InstancedMesh
    indexMap: ReadonlyMap<number, string>
  }> {
    const result: Array<{ mesh: InstancedMesh; indexMap: ReadonlyMap<number, string> }> = []

    for (const [meshKey, mesh] of modelMode.meshMap.value.entries()) {
      if (!includeSplines && meshKey.startsWith('spline:')) continue
      const indexMap = modelMode.meshToLocalIndexMap.value.get(mesh)
      if (mesh && indexMap) result.push({ mesh, indexMap })
    }

    const fallbackMesh = modelMode.fallbackMesh.value
    if (fallbackMesh) {
      const indexMap = modelMode.meshToLocalIndexMap.value.get(fallbackMesh)
      if (indexMap) result.push({ mesh: fallbackMesh, indexMap })
    }

    return result
  }

  function rebuildModelPickIndex() {
    const start = beginPhase('hover.pickBvhBuild')
    const meshes = getModelMeshesWithIndexMap()
      .filter(({ mesh }) => mesh.count > 0)
      .map(({ mesh }) => mesh)
    for (const mesh of meshes) mesh.updateWorldMatrix(true, false)
    modelPickBVH = meshes.length > 0 ? new ObjectBVH(meshes) : null
    modelPickMeshMap = modelMode.meshMap.value
    modelPickBoundsDirty = false
    endPhase('hover.pickBvhBuild', start)
  }

  function pickModel(raycaster: Raycaster): RaycastHit | null {
    const pickStart = beginPhase('hover.pickModel')
    const firstHitOnly = raycaster.firstHitOnly
    raycaster.firstHitOnly = true
    try {
      const layer = furnitureRender.value
      if (layer && typeof layer.pick === 'function') {
        let best: RaycastHit | null = null
        const layerHit = layer.pick(raycaster)[0]
        if (layerHit && layerHit.instanceId !== undefined && layerHit.id) {
          best = {
            instanceId: layerHit.instanceId,
            internalId: layerHit.id,
            distance: layerHit.distance,
          }
        }
        const fallbackMesh = modelMode.fallbackMesh.value
        if (fallbackMesh && fallbackMesh.visible && fallbackMesh.count > 0) {
          fallbackMesh.updateWorldMatrix(true, false)
          const fbHit = raycaster.intersectObject(fallbackMesh, false)[0]
          if (
            fbHit &&
            fbHit.instanceId !== undefined &&
            (!best || fbHit.distance < best.distance)
          ) {
            const internalId = modelMode.meshToLocalIndexMap.value
              .get(fallbackMesh)
              ?.get(fbHit.instanceId)
            if (internalId) {
              best = { instanceId: fbHit.instanceId, internalId, distance: fbHit.distance }
            }
          }
        }
        return best
      }

      // Fallback when layer.pick is unavailable (e.g. mocked unit tests).
      if (!modelPickBVH || modelPickMeshMap !== modelMode.meshMap.value) rebuildModelPickIndex()
      if (!modelPickBVH) return null
      if (modelPickBoundsDirty) {
        const refitStart = beginPhase('hover.pickBvhRefit')
        modelPickBVH.refit()
        modelPickBoundsDirty = false
        endPhase('hover.pickBvhRefit', refitStart)
      }

      const hit = modelPickBVH.raycast(raycaster)[0]
      if (!hit || hit.instanceId === undefined) return null
      const internalId = modelMode.meshToLocalIndexMap.value
        .get(hit.object as InstancedMesh)
        ?.get(hit.instanceId)
      return internalId ? { instanceId: hit.instanceId, internalId, distance: hit.distance } : null
    } finally {
      raycaster.firstHitOnly = firstHitOnly
      endPhase('hover.pickModel', pickStart)
    }
  }

  /**
   * 获取当前模式的交互适配器（统一点击 / hover / 区域选择接口）
   */
  const interactionAdapter = computed<InteractionAdapter>(() => {
    const mode = settingsStore.settings.threeDisplayMode

    return {
      // 同步射线检测（用于点击等需要立即结果的场景）
      pick: (raycaster: Raycaster) => {
        if (!interactionReady.value) return null
        if (mode === 'model') {
          return pickModel(raycaster)
        } else {
          // Box/Icon/SimpleBox 模式：单 mesh 检测
          const targetMesh = getActiveInstancedMesh(mode)
          if (!targetMesh || targetMesh.count === 0) return null

          const intersects = raycaster.intersectObject(targetMesh, false)
          const hit = intersects[0]
          if (!hit || hit.instanceId === undefined) return null

          const internalId = indexToIdMap.value.get(hit.instanceId)
          return internalId
            ? { instanceId: hit.instanceId, internalId, distance: hit.distance }
            : null
        }
      },

      // 异步时间切片射线检测（用于 tooltip 等可接受延迟的场景）
      pickAsync: async (raycaster: Raycaster) => {
        if (!interactionReady.value) return null
        // 取消上一次未完成的检测，避免旧任务的结果覆盖最新的 hover 状态
        cancelTask(activeRaycastTask)

        const task = createRaycastTask()
        activeRaycastTask = task

        if (mode === 'model') {
          const layer = furnitureRender.value
          const fallbackMesh = modelMode.fallbackMesh.value
          if (
            layer &&
            typeof layer.pick === 'function' &&
            fallbackMesh &&
            fallbackMesh.visible &&
            fallbackMesh.count > 256
          ) {
            const firstHitOnly = raycaster.firstHitOnly
            raycaster.firstHitOnly = true
            let best: RaycastHit | null = null
            try {
              const layerHit = layer.pick(raycaster)[0]
              if (layerHit && layerHit.instanceId !== undefined && layerHit.id) {
                best = {
                  instanceId: layerHit.instanceId,
                  internalId: layerHit.id,
                  distance: layerHit.distance,
                }
              }
            } finally {
              raycaster.firstHitOnly = firstHitOnly
            }

            const fallbackIndexMap = modelMode.meshToLocalIndexMap.value.get(fallbackMesh)
            if (fallbackIndexMap) {
              fallbackMesh.updateWorldMatrix(true, false)
              const fbHit = await raycastInstancedMeshAsync(
                fallbackMesh,
                raycaster,
                task,
                fallbackIndexMap,
                256
              )
              if (task.cancelled) return null
              if (fbHit && (!best || fbHit.distance < best.distance)) {
                best = fbHit
              }
            } else {
              await Promise.resolve()
              if (task.cancelled) return null
            }
            return best
          }

          const hit = pickModel(raycaster)
          // Preserve cancellation across the async adapter boundary.
          await Promise.resolve()
          return task.cancelled ? null : hit
        } else {
          // Box/Icon/SimpleBox 模式：单 mesh，也使用可中断检测（实例数多时同样会卡）
          const targetMesh = getActiveInstancedMesh(mode)
          if (!targetMesh || targetMesh.count === 0) return null

          return await raycastInstancedMeshAsync(
            targetMesh,
            raycaster,
            task,
            indexToIdMap.value,
            500
          )
        }
      },

      // 取消当前进行中的异步检测
      cancelPick: () => {
        cancelTask(activeRaycastTask)
        activeRaycastTask = null
      },

      // 枚举当前模式下可参与区域选择的中心点候选（框选 / 套索的核心数据来源）
      forEachRegionCenterCandidate: (camera, viewport, visitor) => {
        if (!interactionReady.value) return

        scratchRegionProjView.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
        scratchRegionFrustum.setFromProjectionMatrix(scratchRegionProjView)
        camera.getWorldDirection(scratchCameraForward)

        if (mode === 'model') {
          for (const { mesh, indexMap } of getModelMeshesWithIndexMap(false)) {
            forEachMeshRegionCenterCandidate(mesh, indexMap, camera, viewport, visitor)
          }
          return
        }

        forEachMeshRegionCenterCandidate(
          getActiveInstancedMesh(mode),
          indexToIdMap.value,
          camera,
          viewport,
          visitor
        )
      },
    }
  })

  // Interaction and visibility have separate lifetimes during asynchronous preparation.
  function suspendInteraction() {
    interactionReady.value = false
    cancelTask(activeRaycastTask)
    activeRaycastTask = null
    invalidateModelPickIndex(false)
    colorManager.hoveredItemId.value = null
    colorManager.suppressedHoverId.value = null
    colorManager.setSidebarHoveredItemIds(null)
    selectionOutline.reconcileMaskMeshes(new Map(), null)
  }

  function invalidateVisibleInstances() {
    suspendInteraction()
    committedScheme = null
    committedSceneVersion = -1
    lastPaintedSelection = null
    for (const mesh of [
      boxMode.mesh.value,
      iconMode.mesh.value,
      simpleBoxMode.mesh.value,
      modelMode.fallbackMesh.value,
    ]) {
      if (mesh) mesh.count = 0
    }
    syncLayerInteractiveDrag(false)
    modelMode.hideInstances()
    indexToIdMap.value = new Map()
    idToIndexMap.value = new Map()
    invalidateScene({ shadows: true })
  }

  function retainVisibleInstances() {
    suspendInteraction()
    lastPaintedSelection = null
    const items = getRenderItems()
    const mode = settingsStore.settings.threeDisplayMode
    if (mode === 'model') {
      modelMode.retainItems(items)
    } else {
      const mesh = getActiveInstancedMesh(mode)
      if (mesh) {
        const textureIndices = mesh.geometry.getAttribute('textureIndex')
        const retained = retainInstances(
          mesh,
          indexToIdMap.value,
          new Set(items.map((item) => item.internalId)),
          textureIndices instanceof InstancedBufferAttribute ? [textureIndices] : []
        )
        indexToIdMap.value = retained
        idToIndexMap.value = new Map([...retained].map(([index, id]) => [id, index]))
      }
    }
    invalidateScene({ shadows: true })
  }

  watch(
    () => editorStore.renderItemIds,
    () => {
      retainVisibleInstances()
      scheduleRebuild()
    },
    { flush: 'sync' }
  )

  // Watchers
  watch(
    () => editorStore.activeScheme,
    () => {
      // Scheme identity, not sceneVersion: transforms, dyes and camera changes
      // keep their visible meshes. A different scheme must never inherit them.
      requestedRebuildSeq++
      invalidateVisibleInstances()
      modelMode.clearScene()
    },
    { flush: 'sync' }
  )

  watch(
    [
      () => editorStore.activeSchemeId, // 切换方案时重建
      () => editorStore.sceneVersion, // 任何已提交场景变更都触发全量重建
      () => gameDataStore.isInitialized, // 监听游戏数据加载状态（延迟加载支持）
    ],
    ([schemeId], previous) => {
      // 拖拽时不触发全量更新，由 handleGizmoChange 直接更新实例矩阵
      if (isTransformDragging?.value && schemeId === previous?.[0]) {
        deferredRebuildAfterDrag = true
        return
      }
      deferredRebuildAfterDrag = false
      scheduleRebuild()
    },
    { deep: false, immediate: true }
  )

  if (isTransformDragging) {
    watch(
      isTransformDragging,
      (dragging) => {
        syncLayerInteractiveDrag(Boolean(dragging))
        invalidateScene()
        if (!dragging && deferredRebuildAfterDrag) {
          deferredRebuildAfterDrag = false
          scheduleRebuild()
        }
      },
      { flush: 'sync' }
    )
  }

  // 监听显示模式变化，立即重建实例
  watch(
    () => settingsStore.settings.threeDisplayMode,
    () => {
      invalidateVisibleInstances()
      scheduleRebuild()
    },
    { flush: 'sync' }
  )

  watch(
    () => [
      settingsStore.settings.modelAssetProfile,
      settingsStore.settings.materialAssetProfile,
      gameDataStore.furnitureDBRevision,
    ],
    () => {
      scheduleRebuild()
    }
  )

  // 监听模型组合配色开关：仅重算实例颜色，不重建模型
  watch(
    () => settingsStore.settings.modelGroupColorTint,
    () => {
      if (settingsStore.settings.threeDisplayMode !== 'model') return

      colorManager.updateInstancesColor(
        'model',
        null,
        null,
        null,
        modelMode.indexToIdMap.value,
        modelMode.meshMap.value,
        modelMode.internalIdToMeshInfo.value,
        modelMode.fallbackMesh.value
      )

      invalidateScene()
    }
  )

  // 监听符号缩放变化：在当前模式下更新实例并触发重渲染
  watch(
    () => settingsStore.settings.threeSymbolScale,
    () => {
      const mode = settingsStore.settings.threeDisplayMode

      // 仅在会受 threeSymbolScale 影响的模式下处理
      if (mode === 'icon') {
        // Icon 模式：复用当前朝向信息，重新应用缩放
        iconMode.updateFacing(
          iconMode.currentIconNormal.value,
          iconMode.currentIconUp.value || undefined
        )
      } else if (mode === 'simple-box') {
        // Simple-box 模式：更新所有实例缩放
        simpleBoxMode.updateScale()
      } else {
        return
      }

      invalidateScene()
    }
  )

  // 监听结构面板 hover 类型变化，联动画布高亮
  watch(
    () => uiStore.sidebarHoveredGameId,
    () => {
      if (!interactionReady.value || isTransformDragging?.value) {
        return
      }

      syncSidebarHoveredIds()

      const mode = settingsStore.settings.threeDisplayMode

      if (mode === 'model') {
        const outlineStart = beginPhase('hover.outlineUpdate')
        updateHoverOutlineOnly()
        endPhase('hover.outlineUpdate', outlineStart)
        // 模型模式的悬停反馈仅使用轮廓，不修改实例颜色。
        invalidateOverlay()
        return
      }

      colorManager.updateInstancesColor(
        mode,
        boxMode.mesh.value,
        iconMode.mesh.value,
        simpleBoxMode.mesh.value,
        indexToIdMap.value
      )
      lastPaintedSelection = new Set(editorStore.activeScheme?.selectedItemIds.value ?? [])

      invalidateScene()
    }
  )

  // 监听选中状态变化，刷新颜色
  watch(
    [
      () => editorStore.activeScheme?.selectedItemIds.value, // 监听 Set 引用变化（切换方案时）
      () => editorStore.selectionVersion, // 监听版本号（选择变化时）
    ],
    () => {
      if (!interactionReady.value || isTransformDragging?.value) {
        return
      }

      const selectedItemIds = editorStore.activeScheme?.selectedItemIds.value ?? new Set()
      const prevHoveredId = colorManager.hoveredItemId.value
      const prevSuppressedId = colorManager.suppressedHoverId.value
      const prevSidebarHovered = colorManager.sidebarHoveredItemIds.value

      // 1. 处理刚刚被选中的情况：抑制 Hover，使其显示选中色
      if (prevHoveredId && selectedItemIds.has(prevHoveredId)) {
        colorManager.suppressedHoverId.value = prevHoveredId
        colorManager.hoveredItemId.value = null
      }

      // 2. 处理被抑制的物品不再被选中的情况：解除抑制
      if (prevSuppressedId && !selectedItemIds.has(prevSuppressedId)) {
        colorManager.suppressedHoverId.value = null
      }
      syncSidebarHoveredIds()

      const mode = settingsStore.settings.threeDisplayMode
      if (mode === 'model') {
        // Model 模式：选中只改变屏幕空间轮廓，不改变任何实例颜色或 3D 世界缓冲
        selectionOutline.updateMasks(
          selectedItemIds,
          getEffectiveHoveredIds(),
          modelMode.meshMap.value,
          modelMode.internalIdToMeshInfo.value,
          modelMode.fallbackMesh.value
        )
        invalidateOverlay()
        return
      }

      const meshTarget = boxMode.mesh.value
      const iconMeshTarget = iconMode.mesh.value
      const simpleBoxMeshTarget = simpleBoxMode.mesh.value
      const totalInstances = indexToIdMap.value.size

      if (lastPaintedSelection !== null && totalInstances > 0) {
        const delta = new Set<string>()
        for (const id of selectedItemIds) {
          if (!lastPaintedSelection.has(id)) delta.add(id)
        }
        for (const id of lastPaintedSelection) {
          if (!selectedItemIds.has(id)) delta.add(id)
        }
        if (prevHoveredId && colorManager.hoveredItemId.value !== prevHoveredId) {
          delta.add(prevHoveredId)
        }
        if (prevSuppressedId && colorManager.suppressedHoverId.value !== prevSuppressedId) {
          delta.add(prevSuppressedId)
        }
        const nextSidebarHovered = colorManager.sidebarHoveredItemIds.value
        if (prevSidebarHovered) {
          for (const id of prevSidebarHovered) delta.add(id)
        }
        if (nextSidebarHovered) {
          for (const id of nextSidebarHovered) delta.add(id)
        }

        if (delta.size <= Math.floor(totalInstances / 4)) {
          if (delta.size > 0) {
            colorManager.updateInstancesColorByIds(
              delta,
              mode,
              meshTarget,
              iconMeshTarget,
              simpleBoxMeshTarget,
              idToIndexMap.value
            )
            lastPaintedSelection = new Set(selectedItemIds)
            invalidateScene()
          }
          return
        }
      }

      colorManager.updateInstancesColor(
        mode,
        meshTarget,
        iconMeshTarget,
        simpleBoxMeshTarget,
        indexToIdMap.value
      )
      lastPaintedSelection = new Set(selectedItemIds)

      invalidateScene()
    }
  )

  // 监听参照物变化，刷新颜色
  watch(
    () => uiStore.alignReferenceItemId,
    (newId, oldId) => {
      if (!interactionReady.value || isTransformDragging?.value) {
        return
      }

      const mode = settingsStore.settings.threeDisplayMode
      const meshTarget = boxMode.mesh.value
      const iconMeshTarget = iconMode.mesh.value
      const simpleBoxMeshTarget = simpleBoxMode.mesh.value

      // Model 模式使用独立的索引映射
      const currentIdToIndexMap =
        mode === 'model' ? modelMode.idToIndexMap.value : idToIndexMap.value

      // 更新旧参照物的颜色（恢复原色）
      if (oldId) {
        if (mode === 'model') {
          // Model 模式：更新 mask（虽然参照物不走 mask，但确保颜色更新）
          const selectedItemIds = editorStore.activeScheme?.selectedItemIds.value ?? new Set()
          selectionOutline.updateMasks(
            selectedItemIds,
            getEffectiveHoveredIds(),
            modelMode.meshMap.value,
            modelMode.internalIdToMeshInfo.value,
            modelMode.fallbackMesh.value
          )
        }
        colorManager.updateInstanceColorById(
          oldId,
          mode,
          meshTarget,
          iconMeshTarget,
          simpleBoxMeshTarget,
          currentIdToIndexMap,
          mode === 'model' ? modelMode.meshMap.value : undefined,
          mode === 'model' ? modelMode.internalIdToMeshInfo.value : undefined,
          mode === 'model' ? modelMode.fallbackMesh.value : undefined
        )
      }

      // 更新新参照物的颜色（高亮）
      if (newId) {
        if (mode === 'model') {
          const selectedItemIds = editorStore.activeScheme?.selectedItemIds.value ?? new Set()
          selectionOutline.updateMasks(
            selectedItemIds,
            getEffectiveHoveredIds(),
            modelMode.meshMap.value,
            modelMode.internalIdToMeshInfo.value,
            modelMode.fallbackMesh.value
          )
        }
        colorManager.updateInstanceColorById(
          newId,
          mode,
          meshTarget,
          iconMeshTarget,
          simpleBoxMeshTarget,
          currentIdToIndexMap,
          mode === 'model' ? modelMode.meshMap.value : undefined,
          mode === 'model' ? modelMode.internalIdToMeshInfo.value : undefined,
          mode === 'model' ? modelMode.fallbackMesh.value : undefined
        )
      }

      invalidateScene()
    }
  )

  function prewarmSelectionOutline(renderer: WebGLRenderer, camera: Camera) {
    if (isDisposed || outlinePrewarmed) return
    outlinePrewarmed = true

    const optionalPrewarm = (
      selectionOutline as { prewarm?: (renderer: WebGLRenderer, camera?: Camera) => void }
    ).prewarm
    if (typeof optionalPrewarm === 'function') {
      optionalPrewarm(renderer, camera)
      return
    }

    // Fallback prewarm when nuan5-render does not yet expose selectionOutline.prewarm():
    // compile maskMaterial, horizShader, and outlineShader into a tiny 2x2 offscreen RT during idle.
    const selectedCount = editorStore.activeScheme?.selectedItemIds.value.size ?? 0
    if (selectedCount > 0 || getEffectiveHoveredIds()) return

    const dummyGeo = new BoxGeometry(1, 1, 1)
    const dummyMat = new MeshBasicMaterial()
    const dummyMesh = new InstancedMesh(dummyGeo, dummyMat, 1)
    dummyMesh.setMatrixAt(0, new Matrix4())
    dummyMesh.count = 1
    const dummyRT = new WebGLRenderTarget(2, 2)
    const prevRT = renderer.getRenderTarget()
    try {
      const dummyId = '__bm_outline_prewarm__'
      const tempMeshes = new Map<string, InstancedMesh>([[dummyId, dummyMesh]])
      const tempInfo = new Map<string, { meshKey: string; localIndex: number }>([
        [dummyId, { meshKey: dummyId, localIndex: 0 }],
      ])
      selectionOutline.updateMasks(new Set([dummyId]), null, tempMeshes, tempInfo, null)
      selectionOutline.renderMaskPass(renderer, camera, 2, 2)
      renderer.setRenderTarget(dummyRT)
      selectionOutline.renderOverlay(renderer)
    } catch {
      // Ignore headless/mock renderer limitations during opportunistic prewarm.
    } finally {
      renderer.setRenderTarget(prevRT)
      selectionOutline.updateMasks(
        new Set(),
        null,
        modelMode.meshMap.value,
        modelMode.internalIdToMeshInfo.value,
        modelMode.fallbackMesh.value
      )
      selectionOutline.reconcileMaskMeshes(modelMode.meshMap.value, modelMode.fallbackMesh.value)
      dummyRT.dispose()
      dummyMesh.dispose()
      dummyGeo.dispose()
      dummyMat.dispose()
    }
  }

  // 资源清理
  onUnmounted(() => {
    isDisposed = true
    cancelIdlePickIndexWarm()
    rebuildPending = false
    committedScheme = null
    committedSceneVersion = -1
    deferredRebuildAfterDrag = false
    modelPickBVH = null
    modelPickMeshMap = null
    syncLayerInteractiveDrag(false)
    boxMode.dispose()
    iconMode.dispose()
    simpleBoxMode.dispose()
    modelMode.dispose()
  })

  // 返回统一接口
  return {
    isViewportCaptureReady,
    isModelCaptureReady,
    waitUntilCaptureReady,
    isInteractionReady: computed(() => interactionReady.value),
    instancedMesh: boxMode.mesh,
    iconInstancedMesh: iconMode.mesh,
    simpleBoxInstancedMesh: simpleBoxMode.mesh,
    modelMeshMap: modelMode.meshMap,
    modelFallbackMesh: modelMode.fallbackMesh,
    isNativeSlidePathActive,
    updateSelectedInstancesMatrix,
    previewSlidePathPoint,
    clearSlidePathPreview,
    setHoveredItemId,
    updateIconFacing,
    setupIconFacing,
    interactionAdapter,
    prewarmSelectionOutline,
    renderSelectionOutlineMaskPass: selectionOutline.renderMaskPass,
    renderSelectionOutlineOverlay: selectionOutline.renderOverlay,
    syncOutlineSceneTransform: selectionOutline.syncSceneTransform,
  }
}
