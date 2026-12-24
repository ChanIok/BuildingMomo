import {
  ref,
  computed,
  getCurrentInstance,
  onMounted,
  onUnmounted,
  onActivated,
  onDeactivated,
  onScopeDispose,
  watch,
  type Ref,
  toValue,
} from 'vue'
import { Vector3 } from 'three'
import { useInputStore } from '@/stores/inputStore'
import { movement, movementKeys } from '@/lib/input/bindings'
import { useRafFn } from '@vueuse/core'
import {
  getItemsWorldBoundsMetrics,
  type WorldBoundsMetrics,
  type WorldBoundsProvider,
} from '@/lib/viewport/spatialBounds'
import { useEditorStore } from '@/stores/editorStore'
import { useGameDataStore } from '@/stores/gameDataStore'
import { useUIStore } from '@/stores/uiStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useCameraInputConfig } from './useCameraInputConfig'
import {
  getThreeModelManager,
  type ThreeModelManager,
} from '@/composables/renderer/useThreeModelManager'
import type { ViewPreset } from '@/types/editor'
import {
  computeViewPose,
  computeZoomConversion,
  getForwardVector,
  getRightVector,
  calculateYawPitchFromDirection,
  computeOrthographicFramingZoom,
  EMPTY_SCHEME_PERSPECTIVE_DISTANCE,
  EMPTY_SCHEME_SYNTHETIC_MAX_DIM,
  EMPTY_SCHEME_TOP_CAMERA_DISTANCE,
  scaleVec3,
  addScaled,
  normalize,
  clamp,
} from '@/lib/viewport/cameraUtils'

// ============================================================
// 📦 Types & Constants
// ============================================================

type Vec3 = [number, number, number]

interface OrbitRuntimePose {
  position: Vec3
  target: Vec3
  zoom?: number
}

// 相机控制模式（简化）
type ControlMode = 'orbit' | 'flight'

// 相机状态：单一真实来源
interface CameraState {
  position: Vec3
  target: Vec3 // lookAt 点
  yaw: number // 弧度
  pitch: number // 弧度
  up: Vec3 // 相机的上方向
  zoom: number // 缩放级别 (主要用于正交相机)
}

// 配置选项（支持响应式）
export interface CameraControllerOptions {
  baseSpeed?: number | Ref<number>
  shiftSpeedMultiplier?: number | Ref<number>
  mouseSensitivity?: number | Ref<number>
  pitchLimits?: { min: number; max: number } | Ref<{ min: number; max: number }>
}

// 依赖项
export interface CameraControllerDeps {
  isTransformDragging?: Ref<boolean>
  readOrbitRuntimePose?: () => OrbitRuntimePose | null
  writeOrbitRuntimePose?: (pose: OrbitRuntimePose & { up: Vec3 }) => boolean | void
  translateOrbitRuntimePose?: (delta: Vec3) => boolean
  writeFlightRuntimePose?: (pose: { position: Vec3; target: Vec3; up: Vec3 }) => void
  defaultCenter?: Ref<Vec3>
}

// 对外接口
export interface CameraControllerResult {
  cameraPosition: Ref<Vec3>
  cameraLookAt: Ref<Vec3>
  cameraUp: Ref<Vec3>
  cameraZoom: Ref<number>
  isViewFocused: Ref<boolean>
  isNavKeyPressed: Ref<boolean>
  isCameraMoving: Ref<boolean>
  controlMode: Ref<ControlMode>
  isOrthographic: Ref<boolean>
  sceneCenter: Ref<Vec3>
  sceneBounds: Ref<WorldBoundsMetrics | null>
  cameraDistance: Ref<number>
  syncOrbitRuntimeNow: () => void
  notifyOrbitWheel: () => void
  handleNavPointerDown: (evt: PointerEvent) => void
  handleNavPointerMove: (evt: PointerEvent) => void
  handleNavPointerUp: (evt: PointerEvent) => void
  handleFlightWheel: (deltaY: number) => void
  handleFlightPinch: (deltaDistance: number) => void
  setPoseFromLookAt: (position: Vec3, target: Vec3) => void
  lookAtTarget: (target: Vec3) => void
  toggleCameraMode: () => void
  switchToOrbitMode: () => Vec3 | null
  switchToViewPreset: (preset: ViewPreset) => void
  setZoom: (zoom: number) => void
  fitCameraToScene: () => void
  focusOnSelection: () => void
  focusOnItem: (internalId: string) => void
  restoreSnapshot: (snapshot: {
    position: Vec3
    target: Vec3
    preset: ViewPreset | null
    zoom?: number
  }) => void
}

// ============================================================
// 🎮 Main Controller
// ============================================================

export function useThreeCamera(
  options: CameraControllerOptions | Ref<CameraControllerOptions> = {},
  deps: CameraControllerDeps = {}
): CameraControllerResult {
  // === 引入 Store ===
  const editorStore = useEditorStore()
  const uiStore = useUIStore()
  const settingsStore = useSettingsStore()

  // 获取相机输入配置（统一管理）
  const cameraInput = useCameraInputConfig()

  // 支持响应式 options
  const optionsValue = computed(() => toValue(options))
  const baseSpeed = computed(() => toValue(optionsValue.value.baseSpeed) ?? 1000)
  const shiftSpeedMultiplier = computed(() => toValue(optionsValue.value.shiftSpeedMultiplier) ?? 4)
  const mouseSensitivity = computed(() => toValue(optionsValue.value.mouseSensitivity) ?? 0.002)
  const pitchLimits = computed(
    () => toValue(optionsValue.value.pitchLimits) ?? { min: -90, max: 90 }
  )
  const pitchMinRad = computed(() => (pitchLimits.value.min * Math.PI) / 180)
  const pitchMaxRad = computed(() => (pitchLimits.value.max * Math.PI) / 180)
  const FOV = computed(() => settingsStore.settings.cameraFov)

  // ============================================================
  // 🎯 State Management
  // ============================================================

  const state = ref<CameraState>({
    position: [0, 3000, 3000], // Z-up: height in Z
    target: [0, 0, 0],
    yaw: 0,
    pitch: 0,
    up: [0, 0, 1], // Z-up default
    zoom: 1,
  })

  const controlMode = ref<ControlMode>('orbit')

  const isViewFocused = ref(false)
  const isMouseLookActive = ref(false) // 重命名：是否正在进行鼠标视角拖拽
  const isOrbitDragging = ref(false) // Orbit 模式下的鼠标拖拽状态
  const isWheelZooming = ref(false) // 滚轮缩放窗口（抑制悬停拾取与延迟飞行姿态落库）
  const hasPendingOrbitRuntimeWrite = ref(false)
  const touchLookPointerId = ref<number | null>(null)
  const touchLookLastPos = ref<{ x: number; y: number } | null>(null)
  let mouseLookLastPos: { x: number; y: number } | null = null
  let orbitDragButton: number | null = null
  let wheelZoomTimer: ReturnType<typeof setTimeout> | null = null
  let orbitRuntimeDirty = false
  let flightLookDirty = false
  let flightRuntimeDirty = false
  let flightLookFrameArmed = false
  let flightLookCoalescePending = false
  let liveFlightPosition: Vec3 = [0, 3000, 3000]
  let liveFlightYaw = 0
  let liveFlightPitch = 0
  let isActive = false

  const WHEEL_ZOOM_SETTLE_MS = 120

  function clearWheelZoomTimer() {
    if (wheelZoomTimer !== null) {
      clearTimeout(wheelZoomTimer)
      wheelZoomTimer = null
    }
    if (isWheelZooming.value) {
      isWheelZooming.value = false
    }
  }

  function markWheelZooming() {
    isWheelZooming.value = true
    if (wheelZoomTimer !== null) {
      clearTimeout(wheelZoomTimer)
    }
    wheelZoomTimer = setTimeout(() => {
      wheelZoomTimer = null
      isWheelZooming.value = false
      if (
        controlMode.value === 'flight' &&
        (flightLookDirty || flightRuntimeDirty) &&
        !isMouseLookActive.value &&
        !hasNavKeys()
      ) {
        flushPendingFlightRuntime()
      }
    }, WHEEL_ZOOM_SETTLE_MS)
  }

  // === 派生状态 (Computed) ===
  const currentViewPreset = computed(() => uiStore.currentViewPreset)
  const isOrthographic = computed(() => currentViewPreset.value !== 'perspective')

  function toVec3Tuple(vector: { x: number; y: number; z: number }): Vec3 {
    return [vector.x, vector.y, vector.z]
  }

  // 当前相机只关心“视觉 framing”语义，直接复用 editorStore.selectedItems 缓存。
  function getSelectedItems() {
    return editorStore.selectedItems
  }

  const gameDataStore = useGameDataStore()

  function createWorldBoundsProvider(): WorldBoundsProvider {
    let modelManager: ThreeModelManager | null = null
    return {
      currentMode: settingsStore.settings.threeDisplayMode,
      getFurnitureSize: (gameId) => gameDataStore.getFurnitureSize(gameId),
      getModelConfig: (gameId) => gameDataStore.getFurnitureModelConfig(gameId),
      getModelBoundingBox: (gameId, instanceId) => {
        const modelConfig = gameDataStore.getFurnitureModelConfig(gameId)
        if (!modelConfig || modelConfig.meshes.length === 0) {
          return null
        }
        modelManager ??= getThreeModelManager()
        return modelManager.getModelBoundingBox(gameId, instanceId)
      },
    }
  }

  function getSelectedItemsFrameMetrics() {
    return getItemsWorldBoundsMetrics(getSelectedItems(), createWorldBoundsProvider())
  }

  // 场景级 frame metrics：用于场景中心和正交视锥体基准距离。
  // 小批量增量位移（如 Gizmo 拖拽提交）直接扩展已缓存包围盒，避免每次 sceneVersion++ 扫描全场景 2,000+ 物品。
  let cachedBoundsSchemeId: string | null = null
  let cachedBoundsVersion = -1
  let cachedBoundsItemCount = -1
  let cachedBoundsMode = ''
  let cachedBoundsMetrics: WorldBoundsMetrics | null = null

  function computeExactSceneFrameMetrics(): WorldBoundsMetrics | null {
    const scheme = editorStore.activeScheme
    const items = scheme?.items.value ?? []
    const metrics = getItemsWorldBoundsMetrics(items, createWorldBoundsProvider())
    cachedBoundsSchemeId = scheme?.id ?? null
    cachedBoundsVersion = editorStore.sceneVersion
    cachedBoundsItemCount = items.length
    cachedBoundsMode = settingsStore.settings.threeDisplayMode
    cachedBoundsMetrics = metrics
    return metrics
  }

  const sceneFrameMetrics = computed(() => {
    const version = editorStore.sceneVersion
    const mode = settingsStore.settings.threeDisplayMode
    const scheme = editorStore.activeScheme
    const schemeId = scheme?.id ?? null
    const items = scheme?.items.value ?? []

    if (items.length === 0) {
      cachedBoundsSchemeId = schemeId
      cachedBoundsVersion = version
      cachedBoundsItemCount = 0
      cachedBoundsMode = mode
      cachedBoundsMetrics = null
      return null
    }

    if (
      cachedBoundsMetrics &&
      cachedBoundsSchemeId === schemeId &&
      cachedBoundsMode === mode &&
      cachedBoundsItemCount === items.length &&
      schemeId !== null
    ) {
      if (cachedBoundsVersion === version) {
        return cachedBoundsMetrics
      }
      const changes =
        typeof editorStore.getRenderChanges === 'function'
          ? editorStore.getRenderChanges(schemeId, cachedBoundsVersion)
          : null
      if (
        changes &&
        changes.size > 0 &&
        changes.size <= Math.max(64, Math.floor(items.length * 0.25))
      ) {
        const changedList = []
        let allValid = true
        for (const item of changes.values()) {
          if (!item) {
            allValid = false
            break
          }
          changedList.push(item)
        }
        if (allValid && changedList.length > 0) {
          const deltaMetrics = getItemsWorldBoundsMetrics(changedList, createWorldBoundsProvider())
          if (deltaMetrics) {
            const box = cachedBoundsMetrics.box.clone().union(deltaMetrics.box)
            const center = box.getCenter(new Vector3())
            const size = box.getSize(new Vector3())
            cachedBoundsVersion = version
            cachedBoundsMetrics = {
              box,
              center,
              size,
              maxDim: Math.max(size.x, size.y, size.z),
            }
            return cachedBoundsMetrics
          }
        }
      }
    }

    return computeExactSceneFrameMetrics()
  })

  // === 场景中心与距离计算 ===
  const sceneCenter = computed<Vec3>(() => {
    if ((editorStore.activeScheme?.items.value.length ?? 0) === 0) {
      return deps.defaultCenter?.value ?? [0, 0, 0]
    }

    const metrics = sceneFrameMetrics.value
    if (!metrics) {
      return [0, 0, 0]
    }

    return toVec3Tuple(metrics.center)
  })

  // 默认基准距离 (用于正交视锥体计算等)
  const cameraDistance = ref(40000)

  function updateCameraDistance() {
    if ((editorStore.activeScheme?.items.value.length ?? 0) === 0) {
      cameraDistance.value = 40000
      return
    }

    const metrics = sceneFrameMetrics.value
    if (!metrics) {
      cameraDistance.value = 3000
      return
    }

    cameraDistance.value = Math.max(metrics.maxDim, 3000)
  }

  // === 响应式绑定 (Reactive Binding with Store) ===

  // 1. Sync Store (Scheme Switch) -> Internal State
  watch(
    () => editorStore.activeSchemeId,
    (newId) => {
      if (!newId) return

      const scheme = editorStore.activeScheme

      // scheme.viewState 是 Ref，需要传入 .value
      if (scheme?.viewState.value) {
        updateCameraDistance()
        // 恢复状态
        restoreSnapshot(scheme.viewState.value)
      } else {
        // 无状态（如新导入或新建方案）：沿用当前会话的视图预设并按新方案包围盒适配机位
        fitCameraToScene()
      }
    },
    { immediate: true }
  )

  let pendingViewStateSync = false

  function writeSchemeViewState(val: CameraState) {
    if (!editorStore.activeScheme) return
    editorStore.activeScheme.viewState.value = {
      position: [...val.position],
      target: [...val.target],
      preset: uiStore.currentViewPreset,
      zoom: val.zoom,
    }
  }

  const input = useInputStore()
  const ascending = computed(() => input.active('camera.up'))
  const descending = computed(() => input.active('camera.down'))
  const shift = computed(() => input.held.has('Shift'))

  // === 监听视图预设变化，自动切换控制模式 ===
  watch(
    currentViewPreset,
    (preset) => {
      if (preset === 'perspective') {
        // 切换到透视视图：恢复用户偏好
        controlMode.value = settingsStore.settings.perspectiveControlMode
      } else {
        // 切换到正交视图：强制使用 orbit
        controlMode.value = 'orbit'
      }
    },
    { immediate: true }
  )

  function vec3ApproxEqual(a: Vec3, b: Vec3, epsilon = 1e-4): boolean {
    return (
      Math.abs(a[0] - b[0]) < epsilon &&
      Math.abs(a[1] - b[1]) < epsilon &&
      Math.abs(a[2] - b[2]) < epsilon
    )
  }

  function markOrbitRuntimeWriteNeeded() {
    if (controlMode.value === 'orbit') {
      hasPendingOrbitRuntimeWrite.value = true
      syncCameraLoopState()
    }
  }

  // 切回 Orbit 时，要求将当前 state 写回 runtime（处理视图切换 / controls 重挂载）
  watch(controlMode, (mode) => {
    if (mode === 'orbit') {
      hasPendingOrbitRuntimeWrite.value = true
    } else {
      orbitDragButton = null
      isOrbitDragging.value = false
    }
  })

  function flushOrbitRuntimeWrite() {
    if (controlMode.value !== 'orbit') return
    if (!hasPendingOrbitRuntimeWrite.value) return
    if (!deps.writeOrbitRuntimePose) return

    const ok = deps.writeOrbitRuntimePose({
      position: [...state.value.position],
      target: [...state.value.target],
      up: [...state.value.up],
      zoom: state.value.zoom,
    })

    if (ok !== false) {
      hasPendingOrbitRuntimeWrite.value = false
    }
  }

  function syncOrbitStateFromRuntime() {
    if (controlMode.value !== 'orbit') return
    if (!deps.readOrbitRuntimePose) return

    const runtimePose = deps.readOrbitRuntimePose()
    if (!runtimePose) return

    const posChanged = !vec3ApproxEqual(state.value.position, runtimePose.position)
    const targetChanged = !vec3ApproxEqual(state.value.target, runtimePose.target)
    const zoomChanged =
      typeof runtimePose.zoom === 'number' &&
      Math.abs((runtimePose.zoom ?? 0) - state.value.zoom) > 1e-5

    if (!posChanged && !targetChanged && !zoomChanged) return

    if (posChanged || targetChanged) {
      setPoseFromLookAt([...runtimePose.position], [...runtimePose.target], 'runtime')
    }
    if (zoomChanged && typeof runtimePose.zoom === 'number') {
      state.value.zoom = runtimePose.zoom
    }
  }

  function updateLookAtFromYawPitch() {
    const forward = getForwardVector(state.value.yaw, state.value.pitch)
    state.value.target = addScaled(state.value.position, forward, 2000)
  }

  function updateYawPitchFromDirection() {
    const dir: Vec3 = [
      state.value.target[0] - state.value.position[0],
      state.value.target[1] - state.value.position[1],
      state.value.target[2] - state.value.position[2],
    ]
    const { yaw, pitch } = calculateYawPitchFromDirection(dir, pitchMinRad.value, pitchMaxRad.value)
    state.value.yaw = yaw
    state.value.pitch = pitch
  }

  // ============================================================
  // 🎮 Mode Handlers
  // ============================================================

  function hasNavKeys(): boolean {
    if (input.held.has('Ctrl') || input.held.has('Alt')) return false
    return movementKeys.some((key) => input.held.has(key)) || ascending.value || descending.value
  }

  /**
   * 获取移动向量（根据锁定水平移动设置）
   * @param useLockHorizontal 是否锁定在水平面上移动
   * @returns 前进、右移、上下三个方向向量
   */
  function getMovementVectors(
    useLockHorizontal: boolean,
    yaw = state.value.yaw,
    pitch = state.value.pitch
  ) {
    if (useLockHorizontal) {
      // 锁定水平移动 - 忽略俯仰角，WASD 仅在水平面移动
      return {
        forward: [Math.sin(yaw), Math.cos(yaw), 0] as Vec3,
        right: [Math.cos(yaw), -Math.sin(yaw), 0] as Vec3,
        up: [0, 0, 1] as Vec3,
      }
    } else {
      // 跟随视角移动 - 包含俯仰角，WASD 跟随相机朝向
      return {
        forward: getForwardVector(yaw, pitch),
        right: getRightVector(yaw),
        up: [0, 0, 1] as Vec3,
      }
    }
  }

  // 通用移动向量计算函数
  function calculateMovementDelta(
    forward: Vec3,
    right: Vec3,
    up: Vec3,
    deltaSeconds: number,
    speedMultiplier: number
  ): Vec3 | null {
    let move: Vec3 = [0, 0, 0]
    const push = (dir: Vec3, sign: number) => {
      move = [move[0] + dir[0] * sign, move[1] + dir[1] * sign, move[2] + dir[2] * sign]
    }

    if (input.held.has(movement.forward)) push(forward, 1)
    if (input.held.has(movement.backward)) push(forward, -1)
    if (input.held.has(movement.left)) push(right, -1)
    if (input.held.has(movement.right)) push(right, 1)
    if (ascending.value) push(up, 1)
    if (descending.value) push(up, -1)

    const moveNorm = normalize(move)
    if (moveNorm[0] === 0 && moveNorm[1] === 0 && moveNorm[2] === 0) return null

    const distance = baseSpeed.value * deltaSeconds * speedMultiplier
    return scaleVec3(moveNorm, distance)
  }

  // 计算当前是否应该响应导航键
  const isNavKeyPressed = computed(() => {
    if (controlMode.value !== 'flight' || !isViewFocused.value || deps.isTransformDragging?.value) {
      return false
    }
    return hasNavKeys()
  })

  // 计算相机是否正在移动（用于性能优化：大量物品时跳过射线检测）
  const isCameraMoving = computed(() => {
    if (isWheelZooming.value) return true
    // Flight 模式：WASD 按下或鼠标视角拖拽
    if (controlMode.value === 'flight') {
      return isNavKeyPressed.value || isMouseLookActive.value
    }
    // Orbit 模式：鼠标拖拽或 WASD 平移
    return isOrbitDragging.value || hasNavKeys()
  })

  function writeCurrentFlightPose() {
    if (!deps.writeFlightRuntimePose) return
    const lookForward = getForwardVector(liveFlightYaw, liveFlightPitch)
    const target = addScaled(liveFlightPosition, lookForward, 2000)
    deps.writeFlightRuntimePose({
      position: liveFlightPosition,
      target,
      up: state.value.up,
    })
  }

  function syncLiveFlightFromState() {
    liveFlightPosition = [...state.value.position]
    liveFlightYaw = state.value.yaw
    liveFlightPitch = state.value.pitch
    flightLookDirty = false
    flightRuntimeDirty = false
    flightLookFrameArmed = false
    flightLookCoalescePending = false
  }

  function flushPendingFlightRuntime() {
    flightLookFrameArmed = false
    flightLookCoalescePending = false
    if (!flightLookDirty && !flightRuntimeDirty) return
    if (flightRuntimeDirty) {
      state.value.position = [...liveFlightPosition]
    }
    if (flightLookDirty) {
      state.value.yaw = liveFlightYaw
      state.value.pitch = liveFlightPitch
    }
    flightLookDirty = false
    flightRuntimeDirty = false
    updateLookAtFromYawPitch()
  }

  function syncOrbitRuntimeNow() {
    if (isOrbitDragging.value || hasNavKeys()) {
      orbitRuntimeDirty = true
      return
    }
    orbitRuntimeDirty = false
    syncOrbitStateFromRuntime()
  }

  // 2. Sync Internal State -> Store（拖拽/移动期间延后写回，静止时落库，避免高频响应式抖动）
  watch(
    state,
    (newVal) => {
      if (isCameraMoving.value) {
        pendingViewStateSync = true
        return
      }
      pendingViewStateSync = false
      writeSchemeViewState(newVal)
    },
    { deep: true }
  )

  watch(isCameraMoving, (moving) => {
    if (moving) return
    if (controlMode.value === 'orbit' && orbitRuntimeDirty) {
      orbitRuntimeDirty = false
      syncOrbitStateFromRuntime()
    } else if (controlMode.value === 'flight' && (flightLookDirty || flightRuntimeDirty)) {
      flushPendingFlightRuntime()
    }
    if (pendingViewStateSync) {
      pendingViewStateSync = false
      writeSchemeViewState(state.value)
    }
  })

  // Flight 模式更新
  function updateFlightMode(deltaSeconds: number): boolean {
    if (!hasNavKeys() || !isViewFocused.value || deps.isTransformDragging?.value) {
      return false
    }

    if (!flightLookDirty && !flightRuntimeDirty) {
      syncLiveFlightFromState()
    }

    // 根据实时 yaw/pitch 获取移动向量（避免鼠标旋转期间读到旧的 state.yaw/pitch）
    const { forward, right, up } = getMovementVectors(
      settingsStore.settings.cameraLockHorizontalMovement,
      liveFlightYaw,
      liveFlightPitch
    )

    // 应用速度
    const speedMultiplier = shift.value ? shiftSpeedMultiplier.value : 1
    const deltaVec = calculateMovementDelta(forward, right, up, deltaSeconds, speedMultiplier)

    if (!deltaVec) return false

    liveFlightPosition = [
      liveFlightPosition[0] + deltaVec[0],
      liveFlightPosition[1] + deltaVec[1],
      liveFlightPosition[2] + deltaVec[2],
    ]

    if (deps.writeFlightRuntimePose) {
      flightRuntimeDirty = true
      flightLookFrameArmed = true
      flightLookCoalescePending = false
      writeCurrentFlightPose()
      return true
    }

    state.value.position = [...liveFlightPosition]
    updateLookAtFromYawPitch()
    return true
  }

  // ============================================================
  // 🔄 Mode Transitions
  // ============================================================

  function applyLiveFlightLook(deltaX: number, deltaY: number) {
    if (!flightLookDirty && !flightRuntimeDirty) {
      syncLiveFlightFromState()
    }
    liveFlightYaw += deltaX * mouseSensitivity.value
    liveFlightPitch = clamp(
      liveFlightPitch - deltaY * mouseSensitivity.value,
      pitchMinRad.value,
      pitchMaxRad.value
    )
    if (deps.writeFlightRuntimePose) {
      flightLookDirty = true
      if (!flightLookFrameArmed) {
        flightLookFrameArmed = true
        flightLookCoalescePending = false
        writeCurrentFlightPose()
      } else {
        flightLookCoalescePending = true
      }
      syncCameraLoopState()
      return
    }
    state.value.yaw = liveFlightYaw
    state.value.pitch = liveFlightPitch
    updateLookAtFromYawPitch()
  }

  function toggleCameraMode() {
    // 只在透视模式下允许切换
    if (isOrthographic.value) return

    clearWheelZoomTimer()
    if (controlMode.value === 'orbit') {
      orbitDragButton = null
      isOrbitDragging.value = false
      orbitRuntimeDirty = false
      syncOrbitStateFromRuntime()
      syncLiveFlightFromState()
      controlMode.value = 'flight'
      // 保存到全局设置
      settingsStore.settings.perspectiveControlMode = 'flight'
    } else {
      flushPendingFlightRuntime()
      switchToOrbitMode()
      // 保存到全局设置
      settingsStore.settings.perspectiveControlMode = 'orbit'
    }
  }

  function switchToOrbitMode(): Vec3 | null {
    if (controlMode.value === 'orbit') return null
    isMouseLookActive.value = false
    touchLookPointerId.value = null
    touchLookLastPos.value = null

    let newTarget: Vec3

    // 1. 检查是否有选中的物品
    const scheme = editorStore.activeScheme
    const selectedIds = scheme?.selectedItemIds.value

    if (selectedIds && selectedIds.size > 0) {
      // Flight -> Orbit 时，如果存在选区，则直接看向选区的 frame center。
      const frameMetrics = getSelectedItemsFrameMetrics()

      if (frameMetrics) {
        newTarget = toVec3Tuple(frameMetrics.center)
      } else {
        // 包围盒计算失败，fallback 到原逻辑
        const forward = getForwardVector(state.value.yaw, state.value.pitch)
        newTarget = addScaled(state.value.position, forward, 2000)
      }
    } else {
      // 无选中物品：使用视线前方固定距离（原逻辑）
      const forward = getForwardVector(state.value.yaw, state.value.pitch)
      newTarget = addScaled(state.value.position, forward, 2000)
    }

    // 更新 state.target，watch 会自动同步到 OrbitControls
    state.value.target = [...newTarget]
    markOrbitRuntimeWriteNeeded()

    controlMode.value = 'orbit'

    return newTarget
  }

  // ============================================================
  // ⌨️ Input Processing
  // ============================================================

  function handleNavPointerDown(evt: PointerEvent) {
    if (deps.isTransformDragging?.value) return
    isViewFocused.value = true

    // Flight 模式下根据配置控制视角
    if (controlMode.value === 'flight') {
      if (!flightLookDirty && !flightRuntimeDirty) {
        syncLiveFlightFromState()
      }
      // 触屏下：单指导航会话直接进入视角拖拽
      if (evt.pointerType === 'touch') {
        touchLookPointerId.value = evt.pointerId
        touchLookLastPos.value = { x: evt.clientX, y: evt.clientY }
        isMouseLookActive.value = true
        return
      }

      if (cameraInput.shouldTriggerFlightLook(evt.button)) {
        mouseLookLastPos = { x: evt.clientX, y: evt.clientY }
        isMouseLookActive.value = true
        evt.preventDefault?.()
      }
    }

    // Orbit 模式下追踪鼠标拖拽（中键/右键，以及手形工具 / Alt+左键 / 正交空格+左键）
    if (controlMode.value === 'orbit') {
      const isLeftOrbitDrag =
        evt.button === 0 &&
        (cameraInput.currentTool.value === 'hand' ||
          cameraInput.isAltCameraActive.value ||
          (isOrthographic.value && cameraInput.isSpacePressed.value))
      if (evt.button === 1 || evt.button === 2 || isLeftOrbitDrag) {
        flushOrbitRuntimeWrite()
        orbitDragButton = evt.button
        isOrbitDragging.value = true
        if (evt.button === 1 || evt.button === 2) {
          evt.preventDefault?.()
        }
      }
    }
  }

  function handleNavPointerMove(evt: PointerEvent) {
    if (!isMouseLookActive.value || controlMode.value !== 'flight') return
    if (deps.isTransformDragging?.value) return

    // 触摸事件在多数浏览器没有 movementX/Y，改用 client 坐标差分
    if (evt.pointerType === 'touch') {
      if (touchLookPointerId.value !== evt.pointerId || !touchLookLastPos.value) return

      const deltaX = evt.clientX - touchLookLastPos.value.x
      const deltaY = evt.clientY - touchLookLastPos.value.y

      touchLookLastPos.value = { x: evt.clientX, y: evt.clientY }
      applyLiveFlightLook(deltaX, deltaY)
      return
    }

    const useLockedDelta = typeof document !== 'undefined' && Boolean(document.pointerLockElement)
    let deltaX = evt.movementX
    let deltaY = evt.movementY
    if (
      !useLockedDelta &&
      mouseLookLastPos &&
      Number.isFinite(evt.clientX) &&
      Number.isFinite(evt.clientY)
    ) {
      deltaX = evt.clientX - mouseLookLastPos.x
      deltaY = evt.clientY - mouseLookLastPos.y
      mouseLookLastPos = { x: evt.clientX, y: evt.clientY }
    }
    applyLiveFlightLook(deltaX, deltaY)
  }

  function handleNavPointerUp(evt: PointerEvent) {
    if (evt.pointerType === 'touch' && touchLookPointerId.value === evt.pointerId) {
      isMouseLookActive.value = false
      touchLookPointerId.value = null
      touchLookLastPos.value = null
      if (!hasNavKeys() && !isWheelZooming.value) {
        flushPendingFlightRuntime()
      }
      return
    }

    // 检查是否是当前配置的按键
    if (cameraInput.shouldReleaseFlightLook(evt.button)) {
      mouseLookLastPos = null
      isMouseLookActive.value = false
      if (!hasNavKeys() && !isWheelZooming.value) {
        flushPendingFlightRuntime()
      }
    }

    // Orbit 模式下释放拖拽状态并一次性回写最终相机姿态（若仍在按键平移则延后至松键）
    if (controlMode.value === 'orbit') {
      if (
        evt.button === 1 ||
        evt.button === 2 ||
        (orbitDragButton !== null && evt.button === orbitDragButton)
      ) {
        orbitDragButton = null
        isOrbitDragging.value = false
        if (!hasNavKeys()) {
          orbitRuntimeDirty = false
          syncOrbitStateFromRuntime()
        } else {
          orbitRuntimeDirty = true
        }
      }
    }
  }

  function moveFlightAlongForward(distance: number) {
    if (deps.writeFlightRuntimePose) {
      if (!flightLookDirty && !flightRuntimeDirty) {
        syncLiveFlightFromState()
      }
      const { forward } = getMovementVectors(
        settingsStore.settings.cameraLockHorizontalMovement,
        liveFlightYaw,
        liveFlightPitch
      )
      liveFlightPosition = [
        liveFlightPosition[0] + forward[0] * distance,
        liveFlightPosition[1] + forward[1] * distance,
        liveFlightPosition[2] + forward[2] * distance,
      ]
      flightRuntimeDirty = true
      flightLookCoalescePending = false
      writeCurrentFlightPose()
      markWheelZooming()
      return
    }

    flushPendingFlightRuntime()
    // 获取移动向量（尊重 lockHorizontalMovement 设置）
    const { forward } = getMovementVectors(settingsStore.settings.cameraLockHorizontalMovement)

    const newPos: Vec3 = [
      state.value.position[0] + forward[0] * distance,
      state.value.position[1] + forward[1] * distance,
      state.value.position[2] + forward[2] * distance,
    ]

    state.value.position = newPos
    updateLookAtFromYawPitch()
    syncLiveFlightFromState()
  }

  // Flight 模式下的滚轮前进/后退
  function handleFlightWheel(deltaY: number) {
    if (controlMode.value !== 'flight') return
    if (!isViewFocused.value || deps.isTransformDragging?.value) return

    // 方向：deltaY > 0 (向下滚) = 后退, deltaY < 0 (向上滚) = 前进
    const direction = deltaY > 0 ? -1 : 1

    // 固定步长 × 滚轮速度设置
    const stepDistance = 200 * settingsStore.settings.cameraZoomSpeed

    moveFlightAlongForward(stepDistance * direction)
  }

  // Flight 模式下的双指 pinch 前进/后退
  function handleFlightPinch(deltaDistance: number) {
    if (controlMode.value !== 'flight') return
    if (!isViewFocused.value || deps.isTransformDragging?.value) return
    if (Math.abs(deltaDistance) < 0.5) return

    // 双指间距增大（delta > 0）= 前进；间距减小（delta < 0）= 后退
    // 跟随“移动基础速度”设置，而非缩放速度，保证触摸前进/后退与飞行移动手感一致
    const pinchScaleByBaseSpeed = 0.01
    const moveDistance = deltaDistance * baseSpeed.value * pinchScaleByBaseSpeed
    moveFlightAlongForward(moveDistance)
  }

  // ============================================================
  // 🔌 Public API (Internal Implementation)
  // ============================================================

  function setPoseFromLookAt(position: Vec3, target: Vec3, source: 'state' | 'runtime' = 'state') {
    state.value.position = [...position]
    state.value.target = [...target]

    const dir: Vec3 = [target[0] - position[0], target[1] - position[1], target[2] - position[2]]
    const { yaw, pitch } = calculateYawPitchFromDirection(dir, pitchMinRad.value, pitchMaxRad.value)
    state.value.yaw = yaw
    state.value.pitch = pitch
    syncLiveFlightFromState()

    if (source === 'state') {
      orbitRuntimeDirty = false
      markOrbitRuntimeWriteNeeded()
    }
  }

  function lookAtTarget(target: Vec3) {
    setPoseFromLookAt(state.value.position, target)
  }

  /**
   * 切换视图预设（唯一公开 API）
   * 自动处理透视↔正交的 zoom/distance 转换
   */
  function switchToViewPreset(preset: ViewPreset) {
    flushPendingFlightRuntime()
    if (controlMode.value === 'orbit') {
      orbitRuntimeDirty = false
      syncOrbitStateFromRuntime()
    }
    // 调用 switchToOrbitMode() 自动确定合理的 target（选区中心或视线前方点）
    if (controlMode.value === 'flight' && preset !== 'perspective') {
      switchToOrbitMode()
    }

    const fromPreset = currentViewPreset.value

    // 1. 计算当前相机到目标的实际物理距离
    const dx = state.value.position[0] - state.value.target[0]
    const dy = state.value.position[1] - state.value.target[1]
    const dz = state.value.position[2] - state.value.target[2]
    const currentDistance = Math.sqrt(dx * dx + dy * dy + dz * dz)

    // 2. 计算 zoom/distance 转换
    const { newDistance, newZoom } = computeZoomConversion(
      fromPreset,
      preset,
      state.value.zoom,
      currentDistance,
      cameraDistance.value,
      FOV.value
    )

    // 3. 计算新姿态（含 WCS 旋转）
    const { position, up, yaw, pitch } = computeViewPose(
      preset,
      state.value.target,
      newDistance,
      uiStore.workingCoordinateSystem,
      { min: pitchMinRad.value, max: pitchMaxRad.value }
    )

    // 4. 更新状态（单次赋值）
    state.value.position = position
    state.value.up = up
    state.value.yaw = yaw
    state.value.pitch = pitch
    state.value.zoom = newZoom
    syncLiveFlightFromState()

    // 5. 更新 UI Store（唯一写入点）
    uiStore.setCurrentViewPreset(preset)
    orbitRuntimeDirty = false
    markOrbitRuntimeWriteNeeded()
  }

  /**
   * 恢复相机状态快照（从存储的 viewState 恢复）
   */
  function restoreSnapshot(snapshot: {
    position: Vec3
    target: Vec3
    preset: ViewPreset | null
    zoom?: number
  }) {
    const preset = snapshot.preset ?? 'perspective'

    // 1. 先设置视图预设（计算 up 向量等）
    const { up } = computeViewPose(
      preset,
      snapshot.target,
      1, // distance 不重要，因为我们会覆盖 position
      uiStore.workingCoordinateSystem,
      { min: pitchMinRad.value, max: pitchMaxRad.value }
    )

    // 2. 覆盖具体位置（保留快照中的精确位置）
    state.value.position = [...snapshot.position]
    state.value.target = [...snapshot.target]
    state.value.up = up
    state.value.zoom = snapshot.zoom ?? 1

    // 3. 重算 yaw/pitch（使用实际的 position 和 target）
    updateYawPitchFromDirection()
    syncLiveFlightFromState()

    // 4. 更新 UI Store
    uiStore.setCurrentViewPreset(preset)
    orbitRuntimeDirty = false
    markOrbitRuntimeWriteNeeded()

    // 5. 控制模式由 watch(currentViewPreset) 自动处理
    // target 同步由 watch 自动处理
  }

  // ============================================================
  // 🔁 Update Loop (idle-paused when no navigation / pending pose sync)
  // ============================================================

  function needsCameraLoop(): boolean {
    if (!isActive) return false
    if (controlMode.value === 'flight') {
      return (
        hasNavKeys() ||
        isMouseLookActive.value ||
        flightLookCoalescePending ||
        ((flightLookDirty || flightRuntimeDirty) && !isWheelZooming.value)
      )
    }
    return hasPendingOrbitRuntimeWrite.value || hasNavKeys() || orbitRuntimeDirty
  }

  const { pause, resume } = useRafFn(
    ({ delta }) => {
      if (!isActive) {
        pause()
        return
      }

      // 1. Flight 模式下更新移动
      if (controlMode.value === 'flight') {
        if (
          (flightLookDirty || flightRuntimeDirty) &&
          !isMouseLookActive.value &&
          !hasNavKeys() &&
          !isWheelZooming.value
        ) {
          flushPendingFlightRuntime()
        }
        const wroteMovement = updateFlightMode(delta / 1000)
        if (!wroteMovement) {
          if (flightLookCoalescePending && deps.writeFlightRuntimePose) {
            flightLookCoalescePending = false
            flightLookFrameArmed = true
            writeCurrentFlightPose()
          } else {
            flightLookFrameArmed = false
          }
        }
      }

      // Orbit 模式采用 runtime controls 作为权威源：
      // 鼠标拖拽或 WASD 平移期间不每帧反向回写 Vue state，避免异步组件重绘与平滑器重置导致抖动
      if (controlMode.value === 'orbit') {
        flushOrbitRuntimeWrite()
        if (!isOrbitDragging.value && !hasNavKeys()) {
          orbitRuntimeDirty = false
          syncOrbitStateFromRuntime()
        }
      }

      // 2. Orbit 模式下检测 WASD → 平移 (Pan)
      if (
        controlMode.value === 'orbit' &&
        !isOrthographic.value &&
        hasNavKeys() &&
        isViewFocused.value &&
        !deps.isTransformDragging?.value
      ) {
        let yaw = state.value.yaw
        let pitch = state.value.pitch
        const runtimePose = deps.readOrbitRuntimePose?.()
        if (runtimePose) {
          const dir: Vec3 = [
            runtimePose.target[0] - runtimePose.position[0],
            runtimePose.target[1] - runtimePose.position[1],
            runtimePose.target[2] - runtimePose.position[2],
          ]
          const angles = calculateYawPitchFromDirection(dir, pitchMinRad.value, pitchMaxRad.value)
          yaw = angles.yaw
          pitch = angles.pitch
        }

        const { forward, right, up } = getMovementVectors(
          settingsStore.settings.cameraLockHorizontalMovement,
          yaw,
          pitch
        )

        const speedMultiplier = shift.value ? shiftSpeedMultiplier.value : 1
        const deltaVec = calculateMovementDelta(forward, right, up, delta / 1000, speedMultiplier)

        if (deltaVec) {
          // 优先直接增量平移 runtime 相机、target 与球面平滑缓冲，不重置旋转平滑状态、不触发每帧 Vue prop 回写
          if (deps.translateOrbitRuntimePose?.(deltaVec)) {
            orbitRuntimeDirty = true
          } else {
            syncOrbitStateFromRuntime()
            state.value.position = [
              state.value.position[0] + deltaVec[0],
              state.value.position[1] + deltaVec[1],
              state.value.position[2] + deltaVec[2],
            ]
            state.value.target = [
              state.value.target[0] + deltaVec[0],
              state.value.target[1] + deltaVec[1],
              state.value.target[2] + deltaVec[2],
            ]
            hasPendingOrbitRuntimeWrite.value = true
            flushOrbitRuntimeWrite()
          }
        }
      }

      if (!needsCameraLoop()) {
        pause()
      }
    },
    { immediate: false }
  )

  function syncCameraLoopState() {
    if (!isActive) return
    if (needsCameraLoop()) {
      resume()
    } else {
      pause()
    }
  }

  watch(
    [
      controlMode,
      isNavKeyPressed,
      isOrbitDragging,
      isMouseLookActive,
      hasPendingOrbitRuntimeWrite,
      () => hasNavKeys(),
    ],
    syncCameraLoopState,
    { flush: 'sync' }
  )

  // ============================================================
  // 🔄 Lifecycle
  // ============================================================

  function activate() {
    if (isActive) return
    isActive = true
    syncCameraLoopState()
  }

  function deactivate() {
    if (!isActive) return
    isActive = false
    pause()
    clearWheelZoomTimer()
    flushPendingFlightRuntime()
    if (orbitRuntimeDirty) {
      orbitRuntimeDirty = false
      syncOrbitStateFromRuntime()
    }
    orbitDragButton = null
    isViewFocused.value = false
    isMouseLookActive.value = false
    isOrbitDragging.value = false
    mouseLookLastPos = null
    touchLookPointerId.value = null
    touchLookLastPos.value = null
  }

  if (getCurrentInstance()) {
    onMounted(activate)
    onUnmounted(deactivate)
    onActivated(activate)
    onDeactivated(deactivate)
  } else {
    activate()
    onScopeDispose(deactivate)
  }

  // ============================================================
  // 🔍 Focus & Fit Logic
  // ============================================================

  function fitCameraToScene() {
    // 1. 强制计算精确场景包围盒并更新基准距离
    const exactMetrics = computeExactSceneFrameMetrics()
    if ((editorStore.activeScheme?.items.value.length ?? 0) === 0) {
      cameraDistance.value = 40000
    } else if (!exactMetrics) {
      cameraDistance.value = 3000
    } else {
      cameraDistance.value = Math.max(exactMetrics.maxDim, 3000)
    }

    // 2. 确定目标参数（不依赖当前状态，确保重置行为一致）
    const preset = currentViewPreset.value
    const empty = (editorStore.activeScheme?.items.value.length ?? 0) === 0
    const targetCenter: Vec3 = empty
      ? (deps.defaultCenter?.value ?? [0, 0, 0])
      : exactMetrics
        ? toVec3Tuple(exactMetrics.center)
        : [0, 0, 0]

    let distance = cameraDistance.value
    let zoom =
      preset === 'perspective' ? 1 : computeOrthographicFramingZoom(exactMetrics?.maxDim ?? 1000)

    if (empty) {
      if (preset === 'perspective') {
        distance = EMPTY_SCHEME_PERSPECTIVE_DISTANCE
        zoom = 1
      } else {
        distance = EMPTY_SCHEME_TOP_CAMERA_DISTANCE
        zoom = computeOrthographicFramingZoom(EMPTY_SCHEME_SYNTHETIC_MAX_DIM)
      }
    }

    // 3. 直接使用 computeViewPose 计算相机姿态（纯函数，不依赖当前状态）
    //    绕过 switchToViewPreset 的 computeZoomConversion 复杂转换逻辑
    const { position, up, yaw, pitch } = computeViewPose(
      preset,
      targetCenter,
      distance,
      uiStore.workingCoordinateSystem,
      { min: pitchMinRad.value, max: pitchMaxRad.value }
    )

    // 4. 直接更新状态（确保完全重置到目标位置）
    state.value.position = position
    state.value.target = [...targetCenter]
    state.value.up = up
    state.value.yaw = yaw
    state.value.pitch = pitch
    state.value.zoom = zoom
    syncLiveFlightFromState()

    // 5. 同步 UI Store 与控制模式（透视视图保留用户偏好的 orbit / flight）
    uiStore.setCurrentViewPreset(preset)
    controlMode.value =
      preset === 'perspective' ? settingsStore.settings.perspectiveControlMode : 'orbit'
    orbitRuntimeDirty = false
    markOrbitRuntimeWriteNeeded()
  }

  function focusOnFrameMetrics(frameMetrics: WorldBoundsMetrics | null) {
    if (!frameMetrics) return

    // F 聚焦使用 frame center，而不是 Gizmo pivot，
    // 这样视觉上更接近主流 3D 编辑器的 Frame Selected 行为。
    const target = toVec3Tuple(frameMetrics.center)
    const maxDim = frameMetrics.maxDim

    // 特殊处理 Flight 模式：仅瞬移，不切换模式
    if (controlMode.value === 'flight') {
      // 计算理想距离 (复用透视视图计算)
      const requiredSize = Math.max(maxDim, 1000) * 1.2
      const dist = requiredSize / (2 * Math.tan((FOV.value * Math.PI) / 360))

      // 保持当前相机相对于物体的方向
      // 计算从物体指向相机的向量
      const currentPos = state.value.position
      let dx = currentPos[0] - target[0]
      let dy = currentPos[1] - target[1]
      let dz = currentPos[2] - target[2]
      let len = Math.sqrt(dx * dx + dy * dy + dz * dz)

      // 如果距离太近，使用默认方向 (南向北俯视)
      if (len < 1) {
        dx = 0.6
        dy = -0.6
        dz = 0.8
        len = Math.sqrt(dx * dx + dy * dy + dz * dz)
      }

      const dirX = dx / len
      const dirY = dy / len
      const dirZ = dz / len

      const newPos: Vec3 = [
        target[0] + dirX * dist,
        target[1] + dirY * dist,
        target[2] + dirZ * dist,
      ]

      setPoseFromLookAt(newPos, target)
      return
    }

    if (isOrthographic.value) {
      // === 正交视图处理 ===
      // 1. 平移相机：保持方向不变，移动位置使视线穿过新目标
      const currentPos = state.value.position
      const currentTarget = state.value.target

      const offsetX = target[0] - currentTarget[0]
      const offsetY = target[1] - currentTarget[1]
      const offsetZ = target[2] - currentTarget[2]

      const newPos: Vec3 = [
        currentPos[0] + offsetX,
        currentPos[1] + offsetY,
        currentPos[2] + offsetZ,
      ]

      setPoseFromLookAt(newPos, target)

      // 2. 调整 Zoom 适配包围盒（与 fitCameraToScene 正交分支共用公式，允许极小 zoom 以适配大地图）
      state.value.zoom = computeOrthographicFramingZoom(maxDim)
    } else {
      // === 透视视图处理 ===
      // 移动相机距离以包含包围盒
      const currentPos = state.value.position
      const currentTarget = state.value.target

      // 计算当前方向向量
      const dx = currentTarget[0] - currentPos[0]
      const dy = currentTarget[1] - currentPos[1]
      const dz = currentTarget[2] - currentPos[2]
      const len = Math.sqrt(dx * dx + dy * dy + dz * dz)

      // 归一化反向向量 (从目标指向相机)
      const backX = len > 0 ? -dx / len : 0
      const backY = len > 0 ? -dy / len : 0
      const backZ = len > 0 ? -dz / len : 1

      // 计算合适距离
      const requiredSize = Math.max(maxDim, 1000) * 1.2
      const dist = requiredSize / (2 * Math.tan((FOV.value * Math.PI) / 360))

      const newPos: Vec3 = [
        target[0] + backX * dist,
        target[1] + backY * dist,
        target[2] + backZ * dist,
      ]

      setPoseFromLookAt(newPos, target)
      state.value.zoom = 1 // 透视模式重置 Zoom
      markOrbitRuntimeWriteNeeded()
    }
  }

  function focusOnSelection() {
    flushPendingFlightRuntime()
    if (controlMode.value === 'orbit') {
      orbitRuntimeDirty = false
      syncOrbitStateFromRuntime()
    }
    const scheme = editorStore.activeScheme
    if (!scheme) return

    const selectedIds = scheme.selectedItemIds.value
    if (selectedIds.size === 0) return

    focusOnFrameMetrics(getSelectedItemsFrameMetrics())
  }

  /** 将相机聚焦到单个物品，不改动当前选区（保留多选或整组选择）。 */
  function focusOnItem(internalId: string) {
    flushPendingFlightRuntime()
    if (controlMode.value === 'orbit') {
      orbitRuntimeDirty = false
      syncOrbitStateFromRuntime()
    }
    const scheme = editorStore.activeScheme
    if (!scheme) return

    const targetItem =
      editorStore.itemsMap.get(internalId) ??
      scheme.items.value.find((item) => item.internalId === internalId)
    if (!targetItem) return

    focusOnFrameMetrics(getItemsWorldBoundsMetrics([targetItem], createWorldBoundsProvider()))
  }

  // ============================================================
  // 📤 Return API
  // ============================================================

  return {
    // 状态（只读）
    cameraPosition: computed(() => state.value.position),
    cameraLookAt: computed(() => state.value.target),
    cameraUp: computed(() => state.value.up),
    cameraZoom: computed(() => state.value.zoom),
    isViewFocused,
    isNavKeyPressed,
    isCameraMoving,
    controlMode,
    isOrthographic,
    sceneCenter,
    sceneBounds: sceneFrameMetrics,
    cameraDistance,
    syncOrbitRuntimeNow,
    notifyOrbitWheel: markWheelZooming,

    // 事件处理
    handleNavPointerDown,
    handleNavPointerMove,
    handleNavPointerUp,
    handleFlightWheel,
    handleFlightPinch,

    // 命令
    setPoseFromLookAt,
    setZoom: (zoom: number) => {
      state.value.zoom = zoom
    },
    lookAtTarget,
    toggleCameraMode,
    switchToOrbitMode,
    switchToViewPreset,
    restoreSnapshot,
    fitCameraToScene,
    focusOnSelection,
    focusOnItem,
  }
}
