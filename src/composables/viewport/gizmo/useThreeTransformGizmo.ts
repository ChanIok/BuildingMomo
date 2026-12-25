import { computed, ref, shallowRef, watchEffect, markRaw, watch, onUnmounted, type Ref } from 'vue'
import { useInputStore } from '@/stores/inputStore'
import {
  Object3D,
  Vector3,
  Euler,
  Matrix4,
  Plane,
  Quaternion,
  Raycaster,
  Vector2,
  type Camera,
} from 'three'
import { useEditorStore } from '@/stores/editorStore'
import { useUIStore } from '@/stores/uiStore'
import { useClipboard } from '@/composables/editor/useClipboard'
import { useGameDataStore } from '@/stores/gameDataStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { matrixTransform } from '@/lib/transform/matrixTransform'
import {
  applyScaleRenderCompensationToWorldMatrix,
  hasScaleRenderCompensation,
  resolveDisplayGeometryInfo,
} from '@/lib/transform/scaleRenderCompensation'
import {
  areSlidePathPointsEqual,
  getSlidePathPoints,
  getSlidePathWorldPoint,
  isSlidePathItem,
  withSlidePathWorldPoint,
  type SlidePathPoint,
} from '@/lib/geometry/slidePath'
import { useEditorManipulation } from '@/composables/editor/useEditorManipulation'
import { useEditorHistory } from '@/composables/editor/useEditorHistory'
import { invalidateOverlay } from '@/composables/viewport/useSceneInvalidate'
import type { AppItem } from '@/types/editor'
import { createGizmoAppearanceManager } from './gizmoAppearance'
import { createGizmoSnapEngine } from './gizmoSnapEngine'
import {
  createGizmoTouchTranslateController,
  type PatchedTransformControls,
} from './gizmoTouchTranslate'
import { getThreeModelManager } from '@/composables/renderer/useThreeModelManager'
import {
  constrainSelectionScaleFactors,
  scaleItemsAroundPivot,
  type SelectionScaleAxis,
} from '@/lib/transform/selectionScaleTransform'

// 关闭家具限制检测时，仅 Gizmo 使用 0.01 作为最终绝对 Scale 下限。
const DEFAULT_GIZMO_MIN_SCALE = 0.01
// 视线与旋转平面法线夹角过小（接近擦边/正交侧视）时改用相机平面切向投影。
const EDGE_ON_ROTATE_DOT_THRESHOLD = 0.2

interface ClientPoint {
  clientX: number
  clientY: number
}

function readEventClientPoint(raw: any): ClientPoint | null {
  if (!raw) return null
  const source = raw.changedTouches?.[0] ?? raw.touches?.[0] ?? raw
  if (
    typeof source.clientX === 'number' &&
    typeof source.clientY === 'number' &&
    Number.isFinite(source.clientX) &&
    Number.isFinite(source.clientY)
  ) {
    return { clientX: source.clientX, clientY: source.clientY }
  }
  return null
}

function extractClientPoint(event?: any): ClientPoint | null {
  return (
    readEventClientPoint(event?.sourceEvent) ??
    readEventClientPoint(event) ??
    (typeof window !== 'undefined' ? readEventClientPoint((window as any).event) : null)
  )
}

function extractPointerId(event?: any): number | null {
  const raw =
    event?.sourceEvent ??
    event ??
    (typeof window !== 'undefined' ? (window as any).event : undefined)
  return typeof raw?.pointerId === 'number' ? raw.pointerId : null
}

interface SlidePathGizmoBridge {
  updateItemWorldMatrices: (idToWorldMatrixMap: Map<string, Matrix4>) => void
  previewPoint: (itemId: string, pointIndex: number, worldPoint: Vector3) => void
  clearPreview: () => void
}

export function useThreeTransformGizmo(
  pivotRef: Ref<Object3D | null>,
  updateSelectedInstancesMatrix: (
    idToWorldMatrixMap: Map<string, Matrix4>,
    skipBVHRefit?: boolean
  ) => void,
  isTransformDragging: Ref<boolean>,
  orbitControlsRef?: Ref<any | null>,
  activeCameraRef?: Ref<any | null>,
  transformRef?: Ref<any | null>,
  slidePathBridge?: SlidePathGizmoBridge
) {
  const gizmoStartMatrix = markRaw(new Matrix4())
  const itemStartWorldMatrices = shallowRef(new Map<string, Matrix4>())
  const hasStartedTransform = ref(false)

  const isRotateMode = ref(false)
  const rotateAxis = ref<'X' | 'Y' | 'Z' | null>(null)
  const startMouseAngle = ref(0)
  const startGizmoRotation = markRaw(new Euler())
  const hasInitializedRotation = ref(false)
  const lastRotationMatrices = shallowRef<Map<string, Matrix4> | null>(null)
  const lastTranslateMatrices = shallowRef<Map<string, Matrix4> | null>(null)
  // 缩放拖拽始终基于 mouseDown 时的数据快照计算，避免逐帧累乘产生精度漂移。
  const scaleStartItems = shallowRef<AppItem[]>([])
  // 保存最后一次合法预览，mouseUp 时直接提交同一份结果，保证预览与落盘一致。
  const lastScalePreviewItems = shallowRef<AppItem[] | null>(null)
  // Pivot 的起始缩放用于把 TransformControls 的绝对 scale 还原为本次相对倍率。
  const gizmoStartScale = markRaw(new Vector3(1, 1, 1))
  // 固定拖拽开始时的 Pivot 世界姿态，多选位置始终围绕同一个参考系缩放。
  const scalePivotPosition = markRaw(new Vector3())
  const scalePivotQuaternion = markRaw(new Quaternion())

  const dragCopyPending = ref(false)
  const dragCopyExecuted = ref(false)
  const gizmoStartPosition = markRaw(new Vector3())
  let activeGizmoMode: 'translate' | 'rotate' | 'scale' | null = null
  let isDragSessionActive = false
  let dragSessionGeneration = 0
  let activeDragSchemeId: string | null = null
  let rotateDragMode: 'plane' | 'tangent' = 'plane'
  let rotateHasBasisRotation = false
  let rotateTangentRadius = 1
  let lastAppliedRotateAngle: number | null = null
  let selectionHasScaleCompensation = false
  let rotatePointerMoveHandler: ((evt: PointerEvent) => void) | null = null
  let rotatePointerId: number | null = null
  // 拖拽开始时记录的节点世界坐标，用于判断是否有实际移动
  const slidePathPointStartPosition = markRaw(new Vector3())
  interface CachedSlidePathDrag {
    item: AppItem
    itemId: string
    pointIndex: number
    worldPoint: Vector3
    committedPoints: SlidePathPoint[]
  }
  // mouseDown 时缓存当前编辑的节点信息，整个拖拽周期内复用，避免 mouseMove 高频查询
  const cachedSlidePathPoint = shallowRef<CachedSlidePathDrag | null>(null)

  const scratchDeltaMatrix = markRaw(new Matrix4())
  const scratchInverseStartMatrix = markRaw(new Matrix4())
  const scratchMouseNdc = markRaw(new Vector2())
  const scratchRotationEuler = markRaw(new Euler())
  const scratchRaycaster = markRaw(new Raycaster())
  const scratchIntersection = markRaw(new Vector3())
  const scratchLocalPos = markRaw(new Vector3())
  const scratchGizmoPos = markRaw(new Vector3())
  const scratchLocalRotationMatrix = markRaw(new Matrix4())
  const scratchWorldRotationMatrix = markRaw(new Matrix4())
  const scratchItemRelativePos = markRaw(new Vector3())
  const scratchPivotDelta = markRaw(new Vector3())
  const scratchStartPivotItemPos = markRaw(new Vector3())
  const rotateBasisMatrix = markRaw(new Matrix4())
  const rotateBasisInverse = markRaw(new Matrix4())
  const rotatePlaneNormalWorld = markRaw(new Vector3())
  const rotatePlane = markRaw(new Plane())
  const rotateTangentPlane = markRaw(new Plane())
  const rotateTangentDir = markRaw(new Vector3())
  const scratchEye = markRaw(new Vector3())
  const scratchCameraPos = markRaw(new Vector3())

  // Leading+trailing rAF gate so 250–1000Hz pointermove bursts execute at most once per frame
  // while preserving immediate first-event latency and synchronous mouseUp commit accuracy.
  let changeRafId: number | null = null
  let hasQueuedChange = false
  let queuedChangeEvent: any = undefined
  let queuedChangePoint: ClientPoint | null = null

  function cancelQueuedChange() {
    if (changeRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(changeRafId)
    }
    changeRafId = null
    hasQueuedChange = false
    queuedChangeEvent = undefined
    queuedChangePoint = null
  }

  const editorStore = useEditorStore()
  const uiStore = useUIStore()
  const gameDataStore = useGameDataStore()
  const settingsStore = useSettingsStore()
  const { commitBatchedTransform, getRotationCenter } = useEditorManipulation()
  const { recordTransaction } = useEditorHistory()
  const { pasteItems, buildClipboardDataFromSelection } = useClipboard()

  const input = useInputStore()
  const isSnapTemporarilyDisabled = () => input.active('transform.disableSnap')

  function getEffectiveGizmoRotation(): { x: number; y: number; z: number } {
    // 飞花道节点编辑强制使用飞花道自身 local 空间，不应用工作坐标系旋转
    const activePointTarget = cachedSlidePathPoint.value ?? getActiveSlidePathPointTarget()
    if (activePointTarget) {
      return matrixTransform.dataRotationToVisual({
        x: activePointTarget.item.rotation.x,
        y: activePointTarget.item.rotation.y,
        z: activePointTarget.item.rotation.z,
      })
    }

    const scheme = editorStore.activeScheme
    if (!scheme) return { x: 0, y: 0, z: 0 }

    const selectedIds = scheme.selectedItemIds.value
    return (
      uiStore.getEffectiveCoordinateRotation(selectedIds, editorStore.itemsMap) || {
        x: 0,
        y: 0,
        z: 0,
      }
    )
  }

  const snapEngine = createGizmoSnapEngine({
    editorStore,
    gameDataStore,
    settingsStore,
    pivotRef,
    transformRef,
    isSnapTemporarilyDisabled,
    getActiveGizmoMode: () => activeGizmoMode ?? editorStore.gizmoMode,
  })

  const touchTranslateController = createGizmoTouchTranslateController({
    editorStore,
    settingsStore,
    uiStore,
    pivotRef,
    transformRef,
    activeCameraRef,
    itemStartWorldMatrices,
    isTransformDragging,
    isSnapTemporarilyDisabled,
    getActiveGizmoMode: () => activeGizmoMode ?? editorStore.gizmoMode,
    shouldBypassPointerMove: (controls, pointer) => {
      if (!isRotateMode.value || !rotateAxis.value || !isTransformDragging.value) return false
      if (rotatePointerMoveHandler === null) return false
      if (!controls?.dragging) return false
      if (pointer && typeof pointer.button === 'number' && pointer.button !== -1) return false
      return true
    },
    onTranslate: previewTranslation,
  })

  const setupGizmoAppearance = createGizmoAppearanceManager(
    editorStore,
    gameDataStore,
    settingsStore,
    uiStore
  )

  function getActiveSlidePathPointTarget(): {
    item: AppItem
    itemId: string
    pointIndex: number
    worldPoint: Vector3
  } | null {
    const activePoint = uiStore.activeSlidePathPoint
    if (!activePoint) return null

    const item = editorStore.itemsMap.get(activePoint.itemId)
    if (!isSlidePathItem(item)) return null

    const worldPoint = getSlidePathWorldPoint(item, activePoint.pointIndex)
    if (!worldPoint) return null

    return {
      item,
      itemId: activePoint.itemId,
      pointIndex: activePoint.pointIndex,
      worldPoint,
    }
  }

  function isSlidePathPointTransformActive(): boolean {
    return cachedSlidePathPoint.value !== null || getActiveSlidePathPointTarget() !== null
  }

  function isActiveSplineDragValid(drag: CachedSlidePathDrag): boolean {
    if (editorStore.activeSchemeId !== activeDragSchemeId) return false
    const activePoint = uiStore.activeSlidePathPoint
    if (
      !activePoint ||
      activePoint.itemId !== drag.itemId ||
      activePoint.pointIndex !== drag.pointIndex
    ) {
      return false
    }
    const selectedIds = editorStore.activeScheme?.selectedItemIds.value
    if (!selectedIds?.has(drag.itemId)) return false
    if (!editorStore.isItemEditable(drag.itemId)) return false

    const currentItem = editorStore.itemsMap.get(drag.itemId)
    if (!currentItem || !isSlidePathItem(currentItem)) return false
    if (!getSlidePathWorldPoint(currentItem, drag.pointIndex)) return false
    if (
      currentItem.x !== drag.item.x ||
      currentItem.y !== drag.item.y ||
      currentItem.z !== drag.item.z ||
      currentItem.rotation.x !== drag.item.rotation.x ||
      currentItem.rotation.y !== drag.item.rotation.y ||
      currentItem.rotation.z !== drag.item.rotation.z ||
      currentItem.extra.Scale?.X !== drag.item.extra.Scale?.X ||
      currentItem.extra.Scale?.Y !== drag.item.extra.Scale?.Y ||
      currentItem.extra.Scale?.Z !== drag.item.extra.Scale?.Z
    ) {
      return false
    }
    return areSlidePathPointsEqual(drag.committedPoints, getSlidePathPoints(currentItem))
  }

  function resolveActiveCamera(): Camera | null {
    const cameraComponent = activeCameraRef?.value
    if (!cameraComponent) return null
    return (cameraComponent?.value || cameraComponent?.instance || cameraComponent) as Camera | null
  }

  function clearRotatePointerTracking() {
    if (
      rotatePointerMoveHandler &&
      typeof document !== 'undefined' &&
      typeof document.removeEventListener === 'function'
    ) {
      document.removeEventListener('pointermove', rotatePointerMoveHandler)
    }
    rotatePointerMoveHandler = null
    rotatePointerId = null
  }

  function setupRotatePointerTracking(pointerId: number | null) {
    clearRotatePointerTracking()
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return

    rotatePointerId = pointerId
    rotatePointerMoveHandler = (evt: PointerEvent) => {
      if (!isTransformDragging.value || !isRotateMode.value || !rotateAxis.value) return
      if (rotatePointerId === null && typeof evt.pointerId === 'number') {
        rotatePointerId = evt.pointerId
      }
      if (rotatePointerId !== null && evt.pointerId !== rotatePointerId) return
      if (!Number.isFinite(evt.clientX) || !Number.isFinite(evt.clientY)) return

      enqueueGizmoChange(evt, { clientX: evt.clientX, clientY: evt.clientY })
    }

    document.addEventListener('pointermove', rotatePointerMoveHandler, { passive: true })
  }

  /**
   * 采样指针对应的旋转角（弧度）：
   * - 常规视角：射线与旋转平面求交取极角，越过地平线时退化为射线方向在旋转平面上的投影以保持连续；
   * - 擦边/侧视视角：射线与相机朝向平面求交并沿环切线方向投影，避免交点发散或无交点。
   */
  function sampleRotateAngle(
    mouseClientX: number,
    mouseClientY: number,
    camera: Camera,
    axis: 'X' | 'Y' | 'Z',
    containerRect: { left: number; top: number; width: number; height: number }
  ): number | null {
    if (containerRect.width <= 0 || containerRect.height <= 0) {
      return null
    }

    scratchMouseNdc.set(
      ((mouseClientX - containerRect.left) / containerRect.width) * 2 - 1,
      -((mouseClientY - containerRect.top) / containerRect.height) * 2 + 1
    )
    scratchRaycaster.setFromCamera(scratchMouseNdc, camera)

    if (rotateDragMode === 'tangent') {
      const hit = scratchRaycaster.ray.intersectPlane(rotateTangentPlane, scratchIntersection)
      if (!hit) return null
      const offset = scratchIntersection.sub(gizmoStartPosition).dot(rotateTangentDir)
      return offset / rotateTangentRadius
    }

    const hit = scratchRaycaster.ray.intersectPlane(rotatePlane, scratchIntersection)
    if (hit) {
      scratchLocalPos.subVectors(scratchIntersection, gizmoStartPosition)
      if (scratchLocalPos.lengthSq() < 1e-8) {
        return null
      }
    } else {
      const dirDot = scratchRaycaster.ray.direction.dot(rotatePlaneNormalWorld)
      scratchLocalPos
        .copy(scratchRaycaster.ray.direction)
        .addScaledVector(rotatePlaneNormalWorld, -dirDot)
      if (scratchLocalPos.lengthSq() < 1e-8) {
        return null
      }
    }

    if (rotateHasBasisRotation) {
      scratchLocalPos.applyMatrix4(rotateBasisInverse)
    }

    if (axis === 'X') {
      return Math.atan2(scratchLocalPos.z, scratchLocalPos.y)
    }
    if (axis === 'Y') {
      return Math.atan2(scratchLocalPos.x, scratchLocalPos.z)
    }
    return Math.atan2(scratchLocalPos.y, scratchLocalPos.x)
  }

  function initializeRotateSession(
    axis: 'X' | 'Y' | 'Z',
    pivot: Object3D,
    controls: any,
    startEvent?: any
  ) {
    isRotateMode.value = true
    rotateAxis.value = axis
    startGizmoRotation.copy(pivot.rotation)
    hasInitializedRotation.value = false
    lastAppliedRotateAngle = null

    rotateHasBasisRotation =
      startGizmoRotation.x !== 0 || startGizmoRotation.y !== 0 || startGizmoRotation.z !== 0
    rotateBasisMatrix.makeRotationFromEuler(startGizmoRotation)
    rotateBasisInverse.copy(rotateBasisMatrix).invert()

    if (axis === 'X') {
      rotatePlaneNormalWorld.set(1, 0, 0)
    } else if (axis === 'Y') {
      rotatePlaneNormalWorld.set(0, 1, 0)
    } else {
      rotatePlaneNormalWorld.set(0, 0, 1)
    }
    if (rotateHasBasisRotation) {
      rotatePlaneNormalWorld.applyMatrix4(rotateBasisMatrix).normalize()
    }

    rotatePlane.setFromNormalAndCoplanarPoint(rotatePlaneNormalWorld, gizmoStartPosition)
    rotateDragMode = 'plane'

    const camera = resolveActiveCamera()
    if (camera) {
      camera.updateMatrixWorld()
      const isOrtho = Boolean((camera as any).isOrthographicCamera)
      if (isOrtho) {
        camera.getWorldDirection(scratchEye).negate().normalize()
      } else {
        scratchCameraPos.setFromMatrixPosition(camera.matrixWorld)
        scratchEye.subVectors(scratchCameraPos, gizmoStartPosition)
        if (scratchEye.lengthSq() > 1e-10) {
          scratchEye.normalize()
        } else {
          camera.getWorldDirection(scratchEye).negate().normalize()
        }
      }

      if (Math.abs(scratchEye.dot(rotatePlaneNormalWorld)) < EDGE_ON_ROTATE_DOT_THRESHOLD) {
        rotateDragMode = 'tangent'
        rotateTangentPlane.setFromNormalAndCoplanarPoint(scratchEye, gizmoStartPosition)
        rotateTangentDir.crossVectors(rotatePlaneNormalWorld, scratchEye).normalize()

        const zoom = Math.max((camera as any).zoom || 1, 1e-6)
        let factor: number
        if (isOrtho) {
          factor = Math.abs((camera as any).top - (camera as any).bottom) / zoom
        } else {
          const dist = gizmoStartPosition.distanceTo(scratchCameraPos)
          const fovRad = (((camera as any).fov || 50) * Math.PI) / 180
          factor = dist * Math.min((1.9 * Math.tan(fovRad * 0.5)) / zoom, 7)
        }
        const controlsSize =
          typeof controls?.size === 'number' && controls.size > 0 ? controls.size : 1
        rotateTangentRadius = Math.max((factor * controlsSize) / 7, 1e-3)
      }
    }

    // 在 mouseDown 时立即采样起始角，避免首次移动被吞掉造成起手迟滞。
    const initialPoint = extractClientPoint(startEvent)
    if (initialPoint && camera && uiStore.editorContainerRect) {
      const initialAngle = sampleRotateAngle(
        initialPoint.clientX,
        initialPoint.clientY,
        camera,
        axis,
        uiStore.editorContainerRect
      )
      if (initialAngle !== null) {
        startMouseAngle.value = initialAngle
        hasInitializedRotation.value = true
      }
    }

    setupRotatePointerTracking(extractPointerId(startEvent))
  }

  const shouldShowGizmo = computed(
    () =>
      // 飞花道节点激活时也要显示 Gizmo，即使没有常规选中物品
      (isSlidePathPointTransformActive() ||
        (editorStore.activeScheme?.selectedItemIds.value.size ?? 0) > 0) &&
      editorStore.gizmoMode !== null
  )

  const transformSpace = computed<'local' | 'world'>(() => 'local')

  // 选区变化或方案切换时，如果当前编辑的节点不再有效则自动清除；
  // 激活新节点时若不在 translate 模式则自动切回 translate。
  watch(
    [
      () => uiStore.activeSlidePathPoint,
      () => editorStore.selectionVersion,
      () => editorStore.activeSchemeId,
      () => editorStore.sceneVersion,
    ],
    ([activePoint], prev) => {
      if (!activePoint) return

      const selectedIds = editorStore.activeScheme?.selectedItemIds.value
      const isActiveItemSelected = selectedIds?.size === 1 && selectedIds.has(activePoint.itemId)

      if (!isActiveItemSelected || !getActiveSlidePathPointTarget()) {
        uiStore.setActiveSlidePathPoint(null)
      } else if (activePoint !== prev?.[0] && editorStore.gizmoMode !== 'translate') {
        editorStore.gizmoMode = 'translate'
      }
    },
    { immediate: true }
  )

  // 节点编辑期间切换到 rotate/scale/null 时退出单节点编辑，改为操作整条飞花道
  watch(
    [() => editorStore.gizmoMode, isTransformDragging],
    ([mode, dragging]) => {
      if (mode === 'translate') return
      if (cachedSlidePathPoint.value !== null) {
        cancelTransform()
        uiStore.setActiveSlidePathPoint(null)
      } else if (!dragging && uiStore.activeSlidePathPoint) {
        uiStore.setActiveSlidePathPoint(null)
      }
    },
    { flush: 'sync' }
  )

  // 非拖拽状态下，将 Gizmo pivot 定位到当前编辑的节点或选中物品旋转中心
  watchEffect(() => {
    if (isTransformDragging.value) {
      return
    }

    const pivot = pivotRef.value
    if (!pivot) {
      return
    }

    const activeSlidePathPoint = getActiveSlidePathPointTarget()
    if (activeSlidePathPoint) {
      pivot.position.copy(activeSlidePathPoint.worldPoint)
    } else {
      const center = getRotationCenter()
      if (!center) {
        return
      }
      pivot.position.set(center.x, -center.y, center.z)
    }

    pivot.scale.set(1, 1, 1)
    const effectiveRotation = getEffectiveGizmoRotation()
    scratchRotationEuler.set(
      (effectiveRotation.x * Math.PI) / 180,
      (effectiveRotation.y * Math.PI) / 180,
      -(effectiveRotation.z * Math.PI) / 180,
      'ZYX'
    )
    pivot.setRotationFromEuler(scratchRotationEuler)
    invalidateOverlay()
  })

  function setOrbitControlsEnabled(enabled: boolean) {
    if (!orbitControlsRef?.value) return

    const wrapper = orbitControlsRef.value as any
    const controls = wrapper.instance

    if (controls && typeof controls.enabled === 'boolean') {
      controls.enabled = enabled
    }
  }

  watch(
    () => {
      if (!transformRef?.value) return null
      return transformRef.value.instance || transformRef.value.value || transformRef.value
    },
    (controls, prevControls) => {
      if (prevControls && prevControls !== controls) {
        if (isDragSessionActive || isTransformDragging.value) {
          cancelTransform()
        }
        touchTranslateController.unpatchTransformControlsPointerMove(
          prevControls as PatchedTransformControls
        )
      }
      if (controls) {
        touchTranslateController.patchTransformControlsPointerMove(controls)
      }
    },
    { immediate: true }
  )

  function startTransform(startEvent?: any) {
    const pivot = pivotRef.value
    if (!pivot) return

    dragSessionGeneration++
    isDragSessionActive = true
    isTransformDragging.value = true
    hasStartedTransform.value = false
    activeDragSchemeId = editorStore.activeSchemeId
    cancelQueuedChange()
    clearRotatePointerTracking()

    // 飞花道节点拖拽：只记录起始位置和已提交点位快照，不走常规物品的矩阵快照流程
    const targetSlidePathPoint = getActiveSlidePathPointTarget()
    cachedSlidePathPoint.value = targetSlidePathPoint
      ? {
          ...targetSlidePathPoint,
          committedPoints: getSlidePathPoints(targetSlidePathPoint.item),
        }
      : null
    if (cachedSlidePathPoint.value) {
      activeGizmoMode = 'translate'
      dragCopyPending.value = false
      dragCopyExecuted.value = false
      isRotateMode.value = false
      rotateAxis.value = null

      pivot.updateMatrixWorld(true)
      gizmoStartMatrix.copy(pivot.matrixWorld)
      gizmoStartPosition.setFromMatrixPosition(pivot.matrixWorld)
      slidePathPointStartPosition.copy(cachedSlidePathPoint.value.worldPoint)
      setOrbitControlsEnabled(false)
      return
    }

    activeGizmoMode = editorStore.gizmoMode

    const scheme = editorStore.activeScheme
    if (
      activeGizmoMode === 'translate' &&
      input.active('transform.duplicate') &&
      scheme &&
      scheme.selectedItemIds.value.size > 0
    ) {
      dragCopyPending.value = true
      dragCopyExecuted.value = false
    } else {
      dragCopyPending.value = false
      dragCopyExecuted.value = false
    }

    pivot.updateMatrixWorld(true)
    // 第一步：记录通用矩阵和位置快照，继续供移动/旋转沿用。
    gizmoStartMatrix.copy(pivot.matrixWorld)
    gizmoStartPosition.setFromMatrixPosition(pivot.matrixWorld)
    // 第二步：记录缩放专用的起始倍率和 Pivot 世界姿态。
    gizmoStartScale.copy(pivot.scale)
    scalePivotPosition.setFromMatrixPosition(pivot.matrixWorld)
    pivot.getWorldQuaternion(scalePivotQuaternion)

    touchTranslateController.beginSession(startEvent, gizmoStartPosition)

    if (activeGizmoMode === 'rotate' && transformRef?.value) {
      const controls = transformRef.value.instance || transformRef.value.value || transformRef.value
      const axis = typeof controls?.axis === 'string' ? controls.axis.toUpperCase() : null
      if (axis === 'X' || axis === 'Y' || axis === 'Z') {
        initializeRotateSession(axis, pivot, controls, startEvent)
      } else {
        isRotateMode.value = false
        rotateAxis.value = null
      }
    } else {
      isRotateMode.value = false
      rotateAxis.value = null
    }

    if (scheme) {
      // 第三步：保存选中物品的世界矩阵，供原有移动/旋转预览使用。
      itemStartWorldMatrices.value = buildItemWorldMatricesMap(scheme.selectedItemIds.value)
      // 第四步：仅在缩放模式下保存不可变物品快照，所有缩放帧都从相同起点重新计算。
      if (activeGizmoMode === 'scale') {
        const startItems: AppItem[] = []
        const itemsMap = editorStore.itemsMap
        for (const id of scheme.selectedItemIds.value) {
          const item = itemsMap.get(id)
          if (item) startItems.push(item)
        }
        scaleStartItems.value = startItems
      } else {
        scaleStartItems.value = []
      }
      // 碰撞吸附只属于平移，缩放和旋转无需准备静态碰撞数据。
      if (activeGizmoMode === 'translate') {
        snapEngine.prepareCollisionData(scheme, itemStartWorldMatrices.value)
      }
    }

    setOrbitControlsEnabled(false)
  }

  function endTransform() {
    dragSessionGeneration++
    isDragSessionActive = false
    activeGizmoMode = null
    activeDragSchemeId = null
    cancelQueuedChange()
    clearRotatePointerTracking()
    touchTranslateController.resetSession()

    isTransformDragging.value = false
    itemStartWorldMatrices.value = new Map()
    hasStartedTransform.value = false
    dragCopyPending.value = false
    dragCopyExecuted.value = false
    isRotateMode.value = false
    rotateAxis.value = null
    hasInitializedRotation.value = false
    rotateDragMode = 'plane'
    rotateHasBasisRotation = false
    lastAppliedRotateAngle = null
    selectionHasScaleCompensation = false
    lastRotationMatrices.value = null
    lastTranslateMatrices.value = null
    // 清除缩放快照和预览，防止下一次拖拽复用旧选区。
    scaleStartItems.value = []
    lastScalePreviewItems.value = null
    cachedSlidePathPoint.value = null
    // TransformControls 会直接改写 Pivot.scale，结束时必须恢复单位缩放。
    pivotRef.value?.scale.set(1, 1, 1)

    slidePathBridge?.clearPreview()
    snapEngine.clearCollisionData()
    setOrbitControlsEnabled(true)
  }

  function cancelTransform() {
    if (!isDragSessionActive && !isTransformDragging.value) return
    if (itemStartWorldMatrices.value.size > 0) {
      updateSelectedInstancesMatrix(
        buildDisplayWorldMatricesMap(itemStartWorldMatrices.value),
        true
      )
    }
    endTransform()
    const controls =
      transformRef?.value?.instance || transformRef?.value?.value || transformRef?.value
    if (controls?.dragging && typeof controls.pointerUp === 'function') {
      controls.pointerUp({ x: 0, y: 0, button: 0 } as never)
    }
  }

  function handleWindowDragInterrupt() {
    if (!isDragSessionActive && !isTransformDragging.value) return
    cancelTransform()
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('blur', handleWindowDragInterrupt)
    window.addEventListener('pointercancel', handleWindowDragInterrupt)
  }

  watch(
    [() => editorStore.renderItemIds, () => editorStore.effectiveLockedGroupIds],
    () => {
      if (!isTransformDragging.value) return
      updateSelectedInstancesMatrix(
        buildDisplayWorldMatricesMap(itemStartWorldMatrices.value),
        true
      )
      endTransform()
    },
    { flush: 'sync' }
  )

  watch(
    [shouldShowGizmo, () => editorStore.activeSchemeId],
    ([visible, schemeId], [, prevSchemeId]) => {
      if (!isTransformDragging.value) return
      if (visible && schemeId === prevSchemeId) return
      if (schemeId === prevSchemeId && itemStartWorldMatrices.value.size > 0) {
        updateSelectedInstancesMatrix(
          buildDisplayWorldMatricesMap(itemStartWorldMatrices.value),
          true
        )
      }
      endTransform()
    },
    { flush: 'sync' }
  )

  // 节点拖拽中若撤销、取消选中或编辑目标变化，立即中止拖拽并恢复预览，避免松手提交过期坐标。
  watch(
    [
      () => uiStore.activeSlidePathPoint,
      () => editorStore.selectionVersion,
      () => editorStore.activeScheme?.selectedItemIds.value,
      () => editorStore.sceneVersion,
      () => editorStore.activeSchemeId,
    ],
    () => {
      const drag = cachedSlidePathPoint.value
      if (!isTransformDragging.value || !drag) return
      if (!isActiveSplineDragValid(drag)) {
        cancelTransform()
      }
    },
    { flush: 'sync' }
  )

  function handleGizmoDragging(isDragging: boolean) {
    if (!isDragging) {
      endTransform()
    }
  }

  function handleGizmoMouseDown(event?: any) {
    const sourceEvent = event?.sourceEvent || event
    startTransform(sourceEvent)
  }

  function calculateCurrentTransforms() {
    const pivot = pivotRef.value
    if (!pivot) return null

    pivot.updateMatrixWorld(true)
    const currentGizmoMatrix = pivot.matrixWorld

    scratchInverseStartMatrix.copy(gizmoStartMatrix).invert()
    scratchDeltaMatrix.multiplyMatrices(currentGizmoMatrix, scratchInverseStartMatrix)

    const newWorldMatrices = new Map<string, Matrix4>()
    for (const [id, startWorldMatrix] of itemStartWorldMatrices.value.entries()) {
      const newWorldMatrix = scratchDeltaMatrix.clone().multiply(startWorldMatrix)
      newWorldMatrices.set(id, newWorldMatrix)
    }

    return newWorldMatrices
  }

  function previewTranslation(rawMatrices: Map<string, Matrix4>) {
    const matrices = snapEngine.applyCollisionSnap(rawMatrices)
    lastTranslateMatrices.value = matrices
    hasStartedTransform.value = true
    updateSelectedInstancesMatrix(buildDisplayWorldMatricesMap(matrices), true)
    slidePathBridge?.updateItemWorldMatrices(matrices)

    // 鼠标与触控共用最终预览。下一帧原始位移仍由各自的拖拽起点计算。
    const firstEntry = itemStartWorldMatrices.value.entries().next()
    const pivot = pivotRef.value
    if (firstEntry.done || !pivot) return
    const [id, startMatrix] = firstEntry.value
    const matrix = matrices.get(id)
    if (!matrix) return
    scratchPivotDelta
      .setFromMatrixPosition(matrix)
      .sub(scratchStartPivotItemPos.setFromMatrixPosition(startMatrix))
    pivot.position.copy(gizmoStartPosition).add(scratchPivotDelta)
    pivot.updateMatrixWorld(true)
  }

  function buildDisplayWorldMatricesMap(
    rawWorldMatrices: Map<string, Matrix4>,
    previewItems?: Map<string, AppItem>
  ): Map<string, Matrix4> {
    if (!previewItems && !selectionHasScaleCompensation) {
      return rawWorldMatrices
    }

    // Gizmo 拖拽时，画面要和“静止渲染”看到的一样，
    // 但 mouseUp 提交仍然要写 raw matrix，所以这里单独生成一份 display matrix。
    const displayMatrices = new Map<string, Matrix4>()
    const currentMode = settingsStore.settings.threeDisplayMode
    const itemsMap = previewItems ? null : editorStore.itemsMap
    // 只有白名单物品才需要 sizeX / modelBox；懒加载避免全选大量非白名单时白跑一遍几何查询。
    let modelManager: ReturnType<typeof getThreeModelManager> | null = null

    for (const [id, worldMatrix] of rawWorldMatrices.entries()) {
      // 缩放预览优先读取临时物品，否则补偿逻辑会错误使用 Store 中的旧 Scale。
      const item = previewItems ? previewItems.get(id) : itemsMap!.get(id)
      if (!item) {
        displayMatrices.set(id, worldMatrix)
        continue
      }

      if (!hasScaleRenderCompensation(item.gameId)) {
        displayMatrices.set(id, worldMatrix)
        continue
      }

      if (currentMode === 'model' && !modelManager) {
        modelManager = getThreeModelManager()
      }

      const mgrForModelBox = modelManager
      const geometry = resolveDisplayGeometryInfo(item, {
        currentMode,
        getFurnitureSize: (gameId) => gameDataStore.getFurnitureSize(gameId),
        getModelConfig: (gameId) => gameDataStore.getFurnitureModelConfig(gameId),
        getModelBoundingBox: mgrForModelBox
          ? (gameId) => mgrForModelBox.getModelBoundingBox(gameId)
          : undefined,
      })

      displayMatrices.set(
        id,
        applyScaleRenderCompensationToWorldMatrix(worldMatrix, item, {
          sizeX: geometry.sizeX,
          sizeY: geometry.sizeY,
        })
      )
    }

    return displayMatrices
  }

  async function applyGizmoChange(event?: any, clientPointOverride?: ClientPoint | null) {
    if (!isTransformDragging.value) return

    const pivot = pivotRef.value
    if (!pivot) return

    const activeSlidePathDrag = cachedSlidePathPoint.value
    if (activeSlidePathDrag) {
      if (!isActiveSplineDragValid(activeSlidePathDrag)) {
        cancelTransform()
        return
      }
      // 飞花道节点拖拽：直接从 pivot 位置取世界坐标，通知 renderer 实时预览
      pivot.updateMatrixWorld(true)
      const worldPoint = new Vector3().setFromMatrixPosition(pivot.matrixWorld)
      if (worldPoint.distanceTo(slidePathPointStartPosition) > 0.001) {
        hasStartedTransform.value = true
      }
      slidePathBridge?.previewPoint(
        activeSlidePathDrag.itemId,
        activeSlidePathDrag.pointIndex,
        worldPoint
      )
      return
    }

    if (activeGizmoMode === 'scale') {
      // 第一步：只接受极简 Gizmo 保留的 X/Y/Z 单轴手柄。
      const controls =
        transformRef?.value?.instance || transformRef?.value?.value || transformRef?.value
      const axis = controls?.axis as SelectionScaleAxis | null
      if (!axis || !['X', 'Y', 'Z'].includes(axis)) return

      // 第二步：将 Pivot 当前 scale 与起始 scale 相除，得到本次拖拽请求的相对倍率。
      const requestedFactors = {
        x: pivot.scale.x / gizmoStartScale.x,
        y: pivot.scale.y / gizmoStartScale.y,
        z: pivot.scale.z / gizmoStartScale.z,
      }
      // 第三步：按住等比缩放键时取活动轴倍率，并复制到 XYZ 形成等比缩放请求。
      const shouldScaleUniformly = input.active('transform.uniform')
      const draggedFactor =
        axis === 'X' ? requestedFactors.x : axis === 'Y' ? requestedFactors.y : requestedFactors.z
      const effectiveRequestedFactors = shouldScaleUniformly
        ? { x: draggedFactor, y: draggedFactor, z: draggedFactor }
        : requestedFactors
      // 第四步：按全部选中家具的共同 scaleRange 裁剪最终倍率。
      const factors = constrainSelectionScaleFactors(
        effectiveRequestedFactors,
        shouldScaleUniformly ? 'XYZ' : axis,
        scaleStartItems.value,
        (item) =>
          settingsStore.settings.enableLimitDetection
            ? gameDataStore.getFurnitureScaleRange(item.gameId)
            : [DEFAULT_GIZMO_MIN_SCALE, Infinity]
      )

      // 第五步：把裁剪后的倍率同步回 Pivot，确保手柄位置与真实预览一致。
      pivot.scale.set(
        gizmoStartScale.x * factors.x,
        gizmoStartScale.y * factors.y,
        gizmoStartScale.z * factors.z
      )

      // 第六步：从拖拽起点重新计算全部物品的位置和 extra.Scale。
      const previewItems = scaleItemsAroundPivot(
        scaleStartItems.value,
        scalePivotPosition,
        scalePivotQuaternion,
        factors
      )
      // 第七步：使用临时物品构建原始矩阵和补偿矩阵，保持各显示模式预览一致。
      const previewItemsMap = new Map(previewItems.map((item) => [item.internalId, item]))
      const previewMatrices = buildWorldMatricesFromItems(previewItems)
      lastScalePreviewItems.value = previewItems

      // 第八步：只有倍率实际偏离 1 时才标记为发生过变换。
      const hasChanged =
        Math.abs(factors.x - 1) > 0.0001 ||
        Math.abs(factors.y - 1) > 0.0001 ||
        Math.abs(factors.z - 1) > 0.0001
      if (hasChanged) {
        hasStartedTransform.value = true
      }

      // 第九步：拖拽中跳过 BVH 全量重建，mouseUp 时再进行最终更新。
      updateSelectedInstancesMatrix(
        buildDisplayWorldMatricesMap(previewMatrices, previewItemsMap),
        true
      )
      slidePathBridge?.updateItemWorldMatrices(previewMatrices)
      return
    }

    if (isRotateMode.value && rotateAxis.value) {
      pivot.rotation.copy(startGizmoRotation)

      const camera = resolveActiveCamera()
      const containerRect = uiStore.editorContainerRect
      const clientPoint = clientPointOverride ?? extractClientPoint(event)
      if (camera && containerRect && clientPoint) {
        const currentAngle = sampleRotateAngle(
          clientPoint.clientX,
          clientPoint.clientY,
          camera,
          rotateAxis.value,
          containerRect
        )

        if (currentAngle !== null) {
          if (!hasInitializedRotation.value) {
            startMouseAngle.value = currentAngle
            hasInitializedRotation.value = true
            return
          }

          let deltaAngle = currentAngle - startMouseAngle.value
          if (rotateDragMode === 'plane') {
            if (deltaAngle > Math.PI) {
              deltaAngle -= 2 * Math.PI
            } else if (deltaAngle < -Math.PI) {
              deltaAngle += 2 * Math.PI
            }
          }

          if (
            settingsStore.settings.rotationSnap &&
            settingsStore.settings.rotationSnap > 0 &&
            !isSnapTemporarilyDisabled()
          ) {
            const snapRad = settingsStore.settings.rotationSnap
            deltaAngle = Math.round(deltaAngle / snapRad) * snapRad
          }

          const prevAppliedAngle = lastAppliedRotateAngle ?? 0
          if (Math.abs(deltaAngle - prevAppliedAngle) <= 1e-9) {
            return
          }
          lastAppliedRotateAngle = deltaAngle

          if (rotateAxis.value === 'X') {
            scratchLocalRotationMatrix.makeRotationX(deltaAngle)
          } else if (rotateAxis.value === 'Y') {
            scratchLocalRotationMatrix.makeRotationY(deltaAngle)
          } else {
            scratchLocalRotationMatrix.makeRotationZ(deltaAngle)
          }

          if (rotateHasBasisRotation) {
            scratchWorldRotationMatrix
              .multiplyMatrices(rotateBasisMatrix, scratchLocalRotationMatrix)
              .multiply(rotateBasisInverse)
          } else {
            scratchWorldRotationMatrix.copy(scratchLocalRotationMatrix)
          }

          // 将绕 Pivot 公转与自转合并为单个刚体矩阵 T(P) * R * T(-P)，避免逐物品二次矩阵乘法。
          scratchGizmoPos.copy(gizmoStartPosition)
          scratchItemRelativePos.copy(scratchGizmoPos).applyMatrix4(scratchWorldRotationMatrix)
          scratchWorldRotationMatrix.setPosition(
            scratchGizmoPos.x - scratchItemRelativePos.x,
            scratchGizmoPos.y - scratchItemRelativePos.y,
            scratchGizmoPos.z - scratchItemRelativePos.z
          )

          const newWorldMatrices = new Map<string, Matrix4>()
          for (const [id, startMatrix] of itemStartWorldMatrices.value.entries()) {
            newWorldMatrices.set(
              id,
              new Matrix4().multiplyMatrices(scratchWorldRotationMatrix, startMatrix)
            )
          }

          if (!hasStartedTransform.value) {
            hasStartedTransform.value = true
          }

          lastRotationMatrices.value = newWorldMatrices
          updateSelectedInstancesMatrix(buildDisplayWorldMatricesMap(newWorldMatrices), true)
          slidePathBridge?.updateItemWorldMatrices(newWorldMatrices)
        }
      }

      return
    }

    if (touchTranslateController.tryApply(event, gizmoStartPosition)) {
      return
    }

    if (dragCopyPending.value && !dragCopyExecuted.value) {
      pivot.updateMatrixWorld(true)
      const currentPos = new Vector3().setFromMatrixPosition(pivot.matrixWorld)
      const startPos = new Vector3().setFromMatrixPosition(gizmoStartMatrix)
      const distance = currentPos.distanceTo(startPos)

      if (distance > 10) {
        const scheme = editorStore.activeScheme
        if (scheme && scheme.selectedItemIds.value.size > 0) {
          const clipboardData = buildClipboardDataFromSelection()

          if (clipboardData.items.length > 0) {
            const sessionGen = dragSessionGeneration
            const startSchemeId = activeDragSchemeId
            isTransformDragging.value = false
            pasteItems(clipboardData, 0, 0)
            dragCopyExecuted.value = true

            await new Promise((resolve) => requestAnimationFrame(resolve))

            if (
              sessionGen !== dragSessionGeneration ||
              !isDragSessionActive ||
              editorStore.activeSchemeId !== startSchemeId ||
              editorStore.activeScheme !== scheme
            ) {
              return
            }

            isTransformDragging.value = true
            itemStartWorldMatrices.value = buildItemWorldMatricesMap(scheme.selectedItemIds.value)
            // 复制后选择 ID 已改变，吸附会话必须以副本为移动对象、原件为静态目标。
            snapEngine.prepareCollisionData(scheme, itemStartWorldMatrices.value)
          }
        }
      } else {
        return
      }
    }

    const newWorldMatrices = calculateCurrentTransforms()
    if (!newWorldMatrices) return

    if (activeGizmoMode === 'translate') {
      previewTranslation(newWorldMatrices)
      return
    }

    if (!hasStartedTransform.value) {
      hasStartedTransform.value = true
    }

    updateSelectedInstancesMatrix(buildDisplayWorldMatricesMap(newWorldMatrices), true)
    slidePathBridge?.updateItemWorldMatrices(newWorldMatrices)
  }

  function scheduleChangeCooldown() {
    changeRafId = requestAnimationFrame(() => {
      changeRafId = null
      if (!hasQueuedChange) return
      const nextEvent = queuedChangeEvent
      const nextPoint = queuedChangePoint
      hasQueuedChange = false
      queuedChangeEvent = undefined
      queuedChangePoint = null
      if (isTransformDragging.value) {
        // Re-arm cooldown before running so pointermove bursts in this frame defer to the next frame.
        scheduleChangeCooldown()
        void applyGizmoChange(nextEvent, nextPoint)
      }
    })
  }

  function enqueueGizmoChange(
    event?: any,
    rotatePoint: ClientPoint | null = null
  ): Promise<void> | void {
    if (!isTransformDragging.value) return
    if (typeof requestAnimationFrame !== 'function') {
      return applyGizmoChange(event, rotatePoint)
    }
    if (changeRafId !== null) {
      hasQueuedChange = true
      queuedChangeEvent = event
      if (rotatePoint !== null) {
        queuedChangePoint = rotatePoint
      }
      return
    }
    scheduleChangeCooldown()
    return applyGizmoChange(event, rotatePoint)
  }

  function handleGizmoChange(event?: any): Promise<void> | void {
    if (!isTransformDragging.value) return
    let rotatePoint: ClientPoint | null = null
    if (isRotateMode.value && rotateAxis.value) {
      // 同步复位 Pivot 旋转，防止 rAF 合并期间 TransformControls 改写四元数导致旋转环抖动。
      pivotRef.value?.rotation.copy(startGizmoRotation)
      // 在同步事件栈内立刻快照坐标，避免 rAF 回调里 window.event 已清空导致丢帧。
      rotatePoint = extractClientPoint(event)
    }
    return enqueueGizmoChange(event, rotatePoint)
  }

  function handleGizmoMouseUp() {
    if (!isDragSessionActive) {
      cancelQueuedChange()
      return
    }
    if (!isTransformDragging.value) {
      endTransform()
      return
    }
    const pendingSlidePathDrag = cachedSlidePathPoint.value
    if (pendingSlidePathDrag && !isActiveSplineDragValid(pendingSlidePathDrag)) {
      cancelTransform()
      return
    }
    if (hasQueuedChange) {
      const nextEvent = queuedChangeEvent
      const nextPoint = queuedChangePoint
      cancelQueuedChange()
      void applyGizmoChange(nextEvent, nextPoint)
    } else {
      cancelQueuedChange()
    }
    const activeSlidePathDrag = cachedSlidePathPoint.value
    if (activeSlidePathDrag) {
      if (!isActiveSplineDragValid(activeSlidePathDrag)) {
        cancelTransform()
        return
      }
      // 无实际移动则直接结束，不记录 transaction
      if (!hasStartedTransform.value) {
        endTransform()
        return
      }

      // 先清除拖拽缓存，避免本次提交触发 sync watcher 误判为外部撤销而调用 cancelTransform
      cachedSlidePathPoint.value = null

      const pivot = pivotRef.value
      if (pivot) {
        pivot.updateMatrixWorld(true)
        const worldPoint = new Vector3().setFromMatrixPosition(pivot.matrixWorld)
        slidePathBridge?.previewPoint(
          activeSlidePathDrag.itemId,
          activeSlidePathDrag.pointIndex,
          worldPoint
        )

        const scheme = editorStore.activeScheme
        if (scheme && editorStore.isItemEditable(activeSlidePathDrag.itemId)) {
          const targetIndex = scheme.items.value.findIndex(
            (item) => item.internalId === activeSlidePathDrag.itemId
          )
          const currentItem = targetIndex === -1 ? null : scheme.items.value[targetIndex]!
          const nextItem = currentItem
            ? withSlidePathWorldPoint(currentItem, activeSlidePathDrag.pointIndex, worldPoint)
            : null

          // 取整后节点坐标未变化时跳过提交，避免产生空撤销事务
          if (nextItem && nextItem !== currentItem) {
            // 将最终世界坐标写回游戏数据坐标，通过 transaction 支持 undo/redo
            recordTransaction('slide_path.point.move', () => {
              const items = [...scheme.items.value]
              items[targetIndex] = nextItem
              scheme.items.value = items
              editorStore.triggerSceneUpdate()
            })
          }
        }
      }

      endTransform()
      return
    }

    if (activeGizmoMode === 'scale' && lastScalePreviewItems.value) {
      // 第一步：比较起始快照和最终预览，拖回原位时不产生空的撤销事务。
      const previewItems = lastScalePreviewItems.value
      const startItemsMap = new Map(scaleStartItems.value.map((item) => [item.internalId, item]))
      const hasScaleChange = previewItems.some((item) => {
        const startItem = startItemsMap.get(item.internalId)
        if (!startItem) return true

        return (
          Math.abs(item.x - startItem.x) > 0.0001 ||
          Math.abs(item.y - startItem.y) > 0.0001 ||
          Math.abs(item.z - startItem.z) > 0.0001 ||
          Math.abs(item.extra.Scale.X - startItem.extra.Scale.X) > 0.0001 ||
          Math.abs(item.extra.Scale.Y - startItem.extra.Scale.Y) > 0.0001 ||
          Math.abs(item.extra.Scale.Z - startItem.extra.Scale.Z) > 0.0001
        )
      })
      if (!hasScaleChange) {
        endTransform()
        return
      }

      // 第二步：用最终临时物品完成一次正式矩阵更新，确保 BVH 与画面同步。
      const previewItemsMap = new Map(previewItems.map((item) => [item.internalId, item]))
      const previewMatrices = buildWorldMatricesFromItems(previewItems)

      updateSelectedInstancesMatrix(
        buildDisplayWorldMatricesMap(previewMatrices, previewItemsMap),
        false
      )
      slidePathBridge?.updateItemWorldMatrices(previewMatrices)
      // 第三步：一次性提交位置和 extra.Scale；整个拖拽只形成一个历史事务。
      commitBatchedTransform(
        previewItems.map((item) => ({
          id: item.internalId,
          x: item.x,
          y: item.y,
          z: item.z,
          scale: { ...item.extra.Scale },
        })),
        { recordHistory: true, action: 'transform.scale' }
      )
      endTransform()
      return
    }

    if (!hasStartedTransform.value) {
      endTransform()
      return
    }

    if (
      isRotateMode.value &&
      lastAppliedRotateAngle !== null &&
      Math.abs(lastAppliedRotateAngle) <= 1e-9
    ) {
      updateSelectedInstancesMatrix(
        buildDisplayWorldMatricesMap(itemStartWorldMatrices.value),
        false
      )
      slidePathBridge?.updateItemWorldMatrices(itemStartWorldMatrices.value)
      endTransform()
      return
    }

    let newWorldMatrices: Map<string, Matrix4> | null = null
    if (isRotateMode.value && lastRotationMatrices.value) {
      newWorldMatrices = lastRotationMatrices.value
    } else if (activeGizmoMode === 'translate') {
      newWorldMatrices = lastTranslateMatrices.value
    } else {
      newWorldMatrices = calculateCurrentTransforms()
    }

    if (newWorldMatrices) {
      // 直接提交最后一帧，不在 mouseUp 对已经吸附的结果再次求解。
      updateSelectedInstancesMatrix(buildDisplayWorldMatricesMap(newWorldMatrices), false)
      slidePathBridge?.updateItemWorldMatrices(newWorldMatrices)

      const updates: Parameters<typeof commitBatchedTransform>[0] = []
      const itemsMap = activeGizmoMode === 'translate' ? editorStore.itemsMap : null
      for (const [id, worldMatrix] of newWorldMatrices.entries()) {
        if (activeGizmoMode === 'translate') {
          // 平移只提交位置，避免矩阵分解改写未变化的旋转；拖回起点不产生空事务。
          const position = matrixTransform.worldPositionToData(
            scratchPivotDelta.setFromMatrixPosition(worldMatrix)
          )
          const item = itemsMap!.get(id)
          if (
            item &&
            (Math.abs(position.x - item.x) > 1e-6 ||
              Math.abs(position.y - item.y) > 1e-6 ||
              Math.abs(position.z - item.z) > 1e-6)
          ) {
            updates.push({ id, ...position })
          }
          continue
        }
        const itemData = matrixTransform.extractItemDataFromWorldMatrix(worldMatrix)
        updates.push({ id, ...itemData })
      }

      if (updates.length > 0) {
        commitBatchedTransform(updates, { recordHistory: true })
      }
    }

    endTransform()
  }

  function buildItemWorldMatricesMap(selectedIds: Set<string>): Map<string, Matrix4> {
    const itemsMap = editorStore.itemsMap
    const items: AppItem[] = []
    let hasComp = false
    for (const id of selectedIds) {
      const item = itemsMap.get(id)
      if (!item) continue
      items.push(item)
      if (!hasComp && hasScaleRenderCompensation(item.gameId)) {
        hasComp = true
      }
    }
    selectionHasScaleCompensation = hasComp
    return buildWorldMatricesFromItems(items)
  }

  function buildWorldMatricesFromItems(items: AppItem[]): Map<string, Matrix4> {
    const map = new Map<string, Matrix4>()
    const currentMode = settingsStore.settings.threeDisplayMode

    for (const item of items) {
      // Model 模式使用模型自身尺寸，其他模式显式传入家具基础尺寸。
      const modelConfig = gameDataStore.getFurnitureModelConfig(item.gameId)
      const hasValidModel = modelConfig && modelConfig.meshes && modelConfig.meshes.length > 0
      const useModelScale = !!(currentMode === 'model' && hasValidModel)
      const furnitureSize = useModelScale
        ? undefined
        : (gameDataStore.getFurnitureSize(item.gameId) ?? undefined)
      map.set(
        item.internalId,
        matrixTransform.buildWorldMatrixFromItem(item, useModelScale, furnitureSize)
      )
    }

    return map
  }

  onUnmounted(() => {
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('blur', handleWindowDragInterrupt)
      window.removeEventListener('pointercancel', handleWindowDragInterrupt)
    }
    if (isDragSessionActive || isTransformDragging.value) {
      endTransform()
    }
    clearRotatePointerTracking()
    touchTranslateController.cleanup()
    snapEngine.dispose()
  })

  return {
    shouldShowGizmo,
    isTransformDragging,
    transformSpace,
    handleGizmoDragging,
    handleGizmoMouseDown,
    handleGizmoMouseUp,
    handleGizmoChange,
    setupGizmoAppearance,
  }
}
