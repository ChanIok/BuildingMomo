<script setup lang="ts">
import { useInputStore } from '@/stores/inputStore'
import { installFurnitureRender } from '@/composables/renderer/useFurnitureRender'
import { furnitureRender } from '@/composables/renderer/furnitureRenderState'
import { createSceneCapture } from '@/composables/viewport/sceneCapture'
import { analysisCaptureBridgeKey } from '@/lib/sceneAnalysis/captureBridge'
import { homeOutputUniforms } from '@/composables/environment/homeOutput'
import {
  ref,
  shallowRef,
  computed,
  markRaw,
  toRaw,
  onActivated,
  onDeactivated,
  onMounted,
  onUnmounted,
  toRef,
  watch,
  inject,
} from 'vue'
import { TresCanvas } from '@tresjs/core'
import { OrbitControls, TransformControls } from '@tresjs/cientos'
import {
  Object3D,
  PCFShadowMap,
  Raycaster,
  Vector2,
  Vector3,
  type WebGLRenderer,
  type Camera,
} from 'three'
import backgroundUrl from '@/assets/home.webp'
import { useEditorStore } from '@/stores/editorStore'
import { useCommandStore } from '@/stores/commandStore'
import { useSettingsStore, type HomeDockSelection } from '@/stores/settingsStore'
import { useLoadingStore } from '@/stores/loadingStore'
import { useUIStore } from '@/stores/uiStore'
import { useThreeSelection } from '@/composables/viewport/useThreeSelection'
import { useThreeTransformGizmo } from '@/composables/viewport/gizmo/useThreeTransformGizmo'
import {
  useThreeInstancedRenderer,
  type InteractionAdapter,
  type RaycastHit,
} from '@/composables/renderer'
import { selectRenderItems } from '@/composables/renderer/shared/renderItems'
import { useSlidePathRenderer } from '@/composables/renderer/useSlidePathRenderer'
import { useThreeTooltip } from '@/composables/viewport/useThreeTooltip'
import { useThreeCamera } from '@/composables/viewport/useThreeCamera'
import type { ViewPreset } from '@/types/editor'
import { useThreeGrid } from '@/composables/viewport/useThreeGrid'
import { useThreeBackground } from '@/composables/environment/useThreeBackground'
import { useHomeTerrain } from '@/composables/environment/useHomeTerrain'
import { useHomeGrass } from '@/composables/environment/useHomeGrass'
import { useI18n } from '@/composables/app/useI18n'
import { useEditorItemAdd } from '@/composables/editor/useEditorItemAdd'
import { useCameraInputConfig } from '@/composables/viewport/useCameraInputConfig'
import { createSceneEnvironment } from '@/composables/environment/useThreeEnvironment'
import { createEnvironmentTransition } from '@/composables/environment/environmentTransition'
import { useThreePointerRouter } from '@/composables/viewport/useThreePointerRouter'
import { useOrbitControlsInput } from '@/composables/viewport/useOrbitControlsInput'
import { setSceneInvalidate, invalidateScene } from '@/composables/viewport/useSceneInvalidate'
import { ORTHO_BASE_FRUSTUM_HEIGHT } from '@/lib/viewport/cameraUtils'
import { computeClipFarFromWorldBounds } from '@/lib/viewport/cameraClipRange'
import { useElementSize, useResizeObserver, useMediaQuery, watchOnce } from '@vueuse/core'
import ThreeEditorOverlays from './ThreeEditorOverlays.vue'
import LogDepthGrid from './LogDepthGrid.vue'
import { recordRenderFrame, recordGpuFrame } from '@/composables/viewport/useFpsMonitor'
import { createGpuFrameTimer } from '@/composables/viewport/gpuFrameTimer'
import { getRenderQuality } from '@/lib/viewport/renderQuality'
import { useDevicePixelRatio } from '@vueuse/core'
import { SceneAnalysisError } from '@/lib/sceneAnalysis/types'

// 设置 Three.js 全局 Z 轴向上
Object3D.DEFAULT_UP.set(0, 0, 1)

const input = useInputStore()
const editorStore = useEditorStore()
const commandStore = useCommandStore()
const settingsStore = useSettingsStore()
// The parent recreates this editor on a quality change so framebuffer sampling
// and geometry ownership switch together, without keeping a second renderer.
const renderQuality = getRenderQuality(settingsStore.settings.renderQuality)
const { pixelRatio } = useDevicePixelRatio()
const renderDpr = computed(() => (pixelRatio.value * settingsStore.settings.renderResolution) / 100)
const uiStore = useUIStore()
const { t } = useI18n()

// 相机输入配置（统一管理）
const cameraInput = useCameraInputConfig()
let sceneEnvironment: ReturnType<typeof createSceneEnvironment> | null = null

// 开发环境标志
const isDev = import.meta.env.DEV
const captureBridge = inject(analysisCaptureBridgeKey, null)
let releaseCapture: (() => void) | null = null
let captureActive = true
const captureRevision = ref(0)
let captureOwner: ReturnType<typeof createSceneCapture> | null = null
let captureCamera: Camera | null = null

function publishCapture() {
  releaseCapture?.()
  releaseCapture = null
  if (captureActive && captureOwner)
    releaseCapture = captureBridge?.publish(markRaw(captureOwner)) ?? null
}

function disposeCapture() {
  releaseCapture?.()
  releaseCapture = null
  captureOwner?.dispose()
  captureOwner = null
}

// 3D 选择 & gizmo 相关引用
const threeContainerRef = ref<HTMLElement | null>(null)
// 监听容器尺寸变化，用于更新正交相机视锥体
const { width: containerWidth, height: containerHeight } = useElementSize(threeContainerRef)

// 监听容器 Rect 变化并同步到 UI Store，供其他 Composable 使用（性能优化）
useResizeObserver(threeContainerRef, (entries) => {
  const entry = entries[0]
  if (entry && entry.target) {
    const rect = entry.target.getBoundingClientRect()
    uiStore.updateEditorContainerRect({
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    })
  }
})

// Tres 实例必须保留原始身份；深层代理会让 controls 的构造参数混入同一相机的 raw/proxy。
const cameraRef = shallowRef<any | null>(null) // 透视相机
const orthoCameraRef = shallowRef<any | null>(null) // 正交相机
const orbitControlsRef = shallowRef<any | null>(null)
const transformRef = shallowRef()
const axesRef = shallowRef()
const gizmoPivot = ref<Object3D | null>(markRaw(new Object3D()))
let isWritingOrbitRuntimePose = false

// 透视轨道视角 VSync 帧级指数平滑（消除 500–1000Hz 鼠标采样与显示器刷新率拍频锯齿）
const ORBIT_SMOOTH_LAMBDA = 36
const smoothOrbitPos = new Vector3()
const smoothOrbitTarget = new Vector3()
const savedGoalPos = new Vector3()
const savedGoalTarget = new Vector3()
const smoothOffsetScratch = new Vector3()
const goalOffsetScratch = new Vector3()
let smoothOrbitReady = false
let isOrbitInteracting = false
let orbitSmoothingPending = false
let lastOrbitFrameTime = 0

function unwrapTresInstance<T>(raw: any): T | null {
  if (!raw) return null
  return toRaw(raw.instance || raw.value || raw) as T
}

function getOrbitControlsInstance() {
  return orbitControlsRef.value?.instance || orbitControlsRef.value?.value || null
}

// Gizmo 尺寸：粗指针（触屏）时放大，便于移动端操作
const isCoarsePointer = useMediaQuery('(pointer: coarse)')
const gizmoSize = computed(() => (isCoarsePointer.value ? 1.8 : 1))

// 背景图管理（使用新的 composable）
const {
  backgroundTexture,
  backgroundTodMaterial,
  backgroundSize,
  backgroundPosition,
  backgroundRotation,
  mapCenter,
  shouldShowBackground,
  isMapDepthDisabled,
} = useThreeBackground(backgroundUrl, {
  // Similarity fit to the overview's money-tree terrace, pavilion and like-button centers.
  scale: 11.12,
  offset: [-19752.35, -27276.3],
  rotationZ: (0.25 * Math.PI) / 180,
})

// 动态计算地图材质颜色（暗色模式下保留90%亮度）
const mapColor = computed(() => {
  const theme = settingsStore.settings.theme
  const isDark =
    theme === 'dark' ||
    (theme === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches)
  return isDark ? 0xd9d9d9 : 0xffffff
})

// 动态计算网格线颜色
const gridColor = computed(() => {
  const theme = settingsStore.settings.theme
  const isDark =
    theme === 'dark' ||
    (theme === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches)
  return isDark ? '#a3a3a3' : '#cccccc'
})

// 动态计算背景颜色
const canvasClearColor = computed(() => {
  const theme = settingsStore.settings.theme
  const isDark =
    theme === 'dark' ||
    (theme === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches)
  return isDark ? '#1F1F1F' : '#FFFFFF'
})

const isCtrlPressed = computed(() => input.held.has('Ctrl'))
const snapTemporarilyDisabled = computed(() => input.active('transform.disableSnap'))
const effectiveTranslationSnap = computed(() =>
  snapTemporarilyDisabled.value ? undefined : settingsStore.settings.translationSnap || undefined
)
const effectiveRotationSnap = computed(() =>
  snapTemporarilyDisabled.value ? undefined : settingsStore.settings.rotationSnap || undefined
)

// 创建共享的 isTransformDragging ref
const isTransformDragging = ref(false)

// Gizmo hover 状态（用于在 Gizmo 上时屏蔽物品 hover 拾取）
const isPointerOverGizmo = ref(false)

// 从 UI Store 获取当前视图预设
const currentViewPreset = computed(() => uiStore.currentViewPreset)
const isWorldBuildScheme = computed(
  () => editorStore.activeScheme?.filePath.value?.startsWith('WORLDBUILD_') === true
)
const terrainEnabled = computed(
  () =>
    settingsStore.settings.homeTerrainEnabled &&
    settingsStore.settings.showBackground &&
    !isWorldBuildScheme.value
)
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
  baseObject: terrainObject,
  baseBounds: terrainBounds,
  baseError: terrainError,
  decorObjects: terrainDecorObjects,
  decorError: terrainDecorError,
  decorRevision: terrainDecorRevision,
  combinedBounds: terrainCombinedBounds,
} = useHomeTerrain(terrainEnabled, dockSelection, renderQuality.shadingQuality)

const grassEnabled = computed(
  () =>
    settingsStore.canUseExperimentalFeatures &&
    settingsStore.settings.threeDisplayMode === 'model' &&
    renderQuality.shadingQuality !== 'economy'
)
const grassShadingQuality = computed(() => renderQuality.shadingQuality)
const grassAntialias = computed(() => renderQuality.antialias)
const visibleSchemeItems = computed(() =>
  selectRenderItems(editorStore.activeScheme?.items.value ?? [], editorStore.renderItemIds ?? null)
)
const { grassObject } = useHomeGrass({
  enabled: grassEnabled,
  shadingQuality: grassShadingQuality,
  antialias: grassAntialias,
  items: visibleSchemeItems,
  invalidate: invalidateScene,
})

const activeCameraComponentRef = computed(() => {
  return currentViewPreset.value !== 'perspective' ? orthoCameraRef.value : cameraRef.value
})

// 统一解包真实 Three 相机，避免组件 ref / instance 形态差异
const activeCameraRef = computed<Camera | null>(() => {
  return unwrapTresInstance<Camera>(activeCameraComponentRef.value)
})
const activeCameraForTransform = computed<Camera | undefined>(
  () => activeCameraRef.value ?? undefined
)

function readOrbitRuntimePose() {
  if (isWritingOrbitRuntimePose) return null
  const controls: any = getOrbitControlsInstance()
  const cam = (controls?.object as Camera | undefined) || activeCameraRef.value
  if (!controls?.target || !cam) return null

  return {
    position: [cam.position.x, cam.position.y, cam.position.z] as [number, number, number],
    target: [controls.target.x, controls.target.y, controls.target.z] as [number, number, number],
    zoom: typeof (cam as any).zoom === 'number' ? (cam as any).zoom : undefined,
  }
}

function writeOrbitRuntimePose(pose: {
  position: [number, number, number]
  target: [number, number, number]
  up: [number, number, number]
  zoom?: number
}): boolean {
  const controls: any = getOrbitControlsInstance()
  if (!controls?.target) return false

  const cam = (controls.object as Camera | undefined) || activeCameraRef.value
  if (!cam) return false

  isWritingOrbitRuntimePose = true
  try {
    cam.position.set(...pose.position)
    cam.up.set(...pose.up)

    if (typeof pose.zoom === 'number' && typeof (cam as any).zoom === 'number') {
      ;(cam as any).zoom = pose.zoom
      if (typeof (cam as any).updateProjectionMatrix === 'function') {
        ;(cam as any).updateProjectionMatrix()
      }
    }

    controls.target.set(...pose.target)
    controls.update()
    smoothOrbitPos.set(...pose.position)
    smoothOrbitTarget.set(...pose.target)
    smoothOrbitReady = true
    orbitSmoothingPending = false
    return true
  } finally {
    isWritingOrbitRuntimePose = false
  }
}

function translateOrbitRuntimePose(delta: [number, number, number]): boolean {
  const controls: any = getOrbitControlsInstance()
  if (!controls?.target) return false

  const cam = (controls.object as Camera | undefined) || activeCameraRef.value
  if (!cam) return false

  const [dx, dy, dz] = delta
  cam.position.x += dx
  cam.position.y += dy
  cam.position.z += dz
  controls.target.x += dx
  controls.target.y += dy
  controls.target.z += dz
  if (smoothOrbitReady) {
    smoothOrbitPos.x += dx
    smoothOrbitPos.y += dy
    smoothOrbitPos.z += dz
    smoothOrbitTarget.x += dx
    smoothOrbitTarget.y += dy
    smoothOrbitTarget.z += dz
  }
  cam.updateMatrixWorld()
  syncDynamicCameraFar(cam)
  invalidateScene()
  return true
}

function writeFlightRuntimePose(pose: {
  position: [number, number, number]
  target: [number, number, number]
  up: [number, number, number]
}) {
  const cam = activeCameraRef.value
  if (!cam) return
  cam.position.set(...pose.position)
  cam.up.set(...pose.up)
  cam.lookAt(...pose.target)
  cam.updateMatrixWorld()
  syncDynamicCameraFar(cam)
  invalidateScene()
}

function handleOrbitStart() {
  if (!isOrbitInteracting && !orbitSmoothingPending) {
    lastOrbitFrameTime = performance.now()
  }
  isOrbitInteracting = true
  if (!smoothOrbitReady) {
    const controls: any = getOrbitControlsInstance()
    const cam = (controls?.object as Camera | undefined) || activeCameraRef.value
    if (cam && controls?.target) {
      smoothOrbitPos.copy(cam.position)
      smoothOrbitTarget.copy(controls.target)
      smoothOrbitReady = true
    }
  }
}

function handleOrbitChange() {
  if (isWritingOrbitRuntimePose || isOrthographic.value || controlMode.value !== 'orbit') return
  if (!smoothOrbitReady) {
    const controls: any = getOrbitControlsInstance()
    const cam = (controls?.object as Camera | undefined) || activeCameraRef.value
    if (cam && controls?.target) {
      smoothOrbitPos.copy(cam.position)
      smoothOrbitTarget.copy(controls.target)
      smoothOrbitReady = true
    }
  }
  if (!orbitSmoothingPending && !isOrbitInteracting) {
    lastOrbitFrameTime = performance.now()
  }
  orbitSmoothingPending = true
}

function handleOrbitEnd() {
  isOrbitInteracting = false
  if (!orbitSmoothingPending) {
    syncOrbitRuntimeNow()
  }
}

// 监听 OrbitControls 挂载，确保初始化时 target 同步
watchOnce(orbitControlsRef, (ref) => {
  if (!ref) return

  // 等待下一帧，确保 OrbitControls 完全初始化
  requestAnimationFrame(() => {
    const controls: any = ref.instance || ref.value
    controls?.target.set(...cameraLookAt.value)
    controls?.update()
  })
})

// 相机导航
const cameraOptions = computed(() => ({
  baseSpeed: settingsStore.settings.cameraBaseSpeed,
  shiftSpeedMultiplier: settingsStore.settings.cameraShiftMultiplier,
  mouseSensitivity: settingsStore.settings.cameraMouseSensitivity,
  pitchLimits: { min: -89, max: 89 },
}))

const {
  cameraPosition,
  sceneBounds: sceneWorldBoundsMetrics,
  cameraLookAt,
  cameraUp,
  cameraZoom,
  controlMode,
  isOrthographic,
  isViewFocused,
  isNavKeyPressed,
  isCameraMoving,
  syncOrbitRuntimeNow,
  handleNavPointerDown,
  handleNavPointerMove,
  handleNavPointerUp,
  handleFlightWheel,
  handleFlightPinch,
  toggleCameraMode,
  switchToViewPreset,
  fitCameraToScene,
  focusOnSelection,
} = useThreeCamera(cameraOptions, {
  isTransformDragging,
  readOrbitRuntimePose,
  writeOrbitRuntimePose,
  translateOrbitRuntimePose,
  writeFlightRuntimePose,
  defaultCenter: mapCenter,
})

watch([controlMode, isOrthographic], () => {
  smoothOrbitReady = false
  isOrbitInteracting = false
  orbitSmoothingPending = false
})

// TresJS 的 look-at 是方法型属性，不会自动请求重绘；在相机绑定更新后通知按需渲染器。
watch(cameraLookAt, () => invalidateScene(), { flush: 'post' })

const { orbitMouseButtons, orbitEnableRotate, orbitEnablePan, orbitTouches } =
  useOrbitControlsInput(cameraInput, {
    isOrthographic,
    isCoarsePointer,
  })

// 监听 FOV 变化并更新相机
watch(
  () => settingsStore.settings.cameraFov,
  (newFov) => {
    if (cameraRef.value && !isOrthographic.value) {
      const camera = unwrapTresInstance<any>(cameraRef.value)
      if (camera && 'fov' in camera) {
        camera.fov = newFov
        camera.updateProjectionMatrix()
      }
    }
  }
)

// 对数深度缓冲下 near 无需随场景切换；固定较小值便于贴近视口编辑
const cameraNearPlane = 10

function computeClipFarAt(x: number, y: number, z: number): number {
  let far = computeClipFarFromWorldBounds([x, y, z], sceneWorldBoundsMetrics.value)
  const bounds = terrainCombinedBounds.value
  if (bounds) {
    far = Math.max(
      far,
      Math.hypot(
        Math.max(Math.abs(x - bounds.min.x), Math.abs(x - bounds.max.x)),
        Math.max(Math.abs(y - bounds.min.y), Math.abs(y - bounds.max.y)),
        Math.max(Math.abs(z - bounds.min.z), Math.abs(z - bounds.max.z))
      ) * 1.1
    )
  }
  return far
}

function syncDynamicCameraFar(camera: Camera) {
  const cam = camera as Camera & { far?: number; updateProjectionMatrix?: () => void }
  if (typeof cam.far !== 'number' || typeof cam.updateProjectionMatrix !== 'function') return
  const desiredFar = computeClipFarAt(camera.position.x, camera.position.y, camera.position.z)
  if (Math.abs(cam.far - desiredFar) > cam.far * 0.12) {
    cam.far = desiredFar
    cam.updateProjectionMatrix()
  }
}

const clipFar = computed(() => {
  const [x, y, z] = cameraPosition.value
  return computeClipFarAt(x, y, z)
})

// 先初始化 renderer 获取 updateSelectedInstancesMatrix 和 interactionAdapter
const {
  instancedMesh,
  iconInstancedMesh,
  simpleBoxInstancedMesh,
  modelMeshMap,
  modelFallbackMesh,
  updateSelectedInstancesMatrix,
  interactionAdapter: standardInteractionAdapter,
  isInteractionReady,
  isViewportCaptureReady,
  isModelCaptureReady,
  waitUntilCaptureReady: waitUntilRendererCaptureReady,
  setHoveredItemId: setStandardHoveredItemId,
  setupIconFacing,
  renderSelectionOutlineMaskPass,
  renderSelectionOutlineOverlay,
  syncOutlineSceneTransform,
} = useThreeInstancedRenderer(isTransformDragging)

function isCaptureReady(mode: 'scene' | 'viewport') {
  return (
    !environmentTransition?.pending &&
    (sceneEnvironment?.isEnvironmentReady() ?? true) &&
    (mode === 'scene' ? isModelCaptureReady() : isViewportCaptureReady())
  )
}

async function waitUntilCaptureReady(mode: 'scene' | 'viewport', signal: AbortSignal) {
  const deadline = performance.now() + 10_000
  while (!isCaptureReady(mode)) {
    if (signal.aborted) throw new SceneAnalysisError('cancelled', 'Image request was cancelled')
    if (mode === 'scene' && settingsStore.settings.threeDisplayMode !== 'model')
      throw new SceneAnalysisError('unavailable', 'Switch to model view before scene rendering')
    if (performance.now() >= deadline)
      throw new SceneAnalysisError(
        'unavailable',
        mode === 'scene'
          ? 'Model viewport did not finish preparing before capture timed out'
          : 'The model viewport did not become ready before capture timed out'
      )
    if (!environmentTransition?.pending && (sceneEnvironment?.isEnvironmentReady() ?? true))
      await waitUntilRendererCaptureReady(
        mode === 'scene' ? 'model' : 'viewport',
        signal,
        Math.max(1, deadline - performance.now())
      )
    else await new Promise((resolve) => setTimeout(resolve, 16))
  }
}

// Progressive model loading changes capture evidence. Compare borrowed resources,
// not mesh-map identity: ordinary group edits may republish the same projection.
let captureResources: unknown[] = []
watch(
  modelMeshMap,
  (meshes) => {
    const next = [...meshes]
      .sort(([a], [b]) => a.localeCompare(b))
      .flatMap(([id, mesh]) => [id, mesh.geometry, mesh.material])
    if (
      next.length !== captureResources.length ||
      next.some((value, index) => value !== captureResources[index])
    ) {
      captureResources = next
      captureRevision.value++
    }
  },
  { flush: 'sync' }
)

const {
  segmentMesh: slidePathSegmentMesh,
  pointMesh: slidePathPointMesh,
  interactionAdapter: slidePathInteractionAdapter,
  setHoveredHit: setSlidePathHoveredHit,
  updateItemWorldMatrices: updateSlidePathItemWorldMatrices,
  previewPoint: previewSlidePathPoint,
  clearPreview: clearSlidePathPreview,
} = useSlidePathRenderer()

// 合并标准 renderer 和飞花道 renderer 的交互适配器：raycast 取最近命中，框选合并两者候选集
const interactionAdapter = ref<InteractionAdapter>({
  pick: (raycaster) => {
    if (!isInteractionReady.value) return null
    const sHit = slidePathInteractionAdapter.value.pick(raycaster)
    const nHit = standardInteractionAdapter.value.pick(raycaster)
    if (!sHit) return nHit
    if (!nHit) return sHit
    return sHit.distance <= nHit.distance ? sHit : nHit
  },
  pickAsync: async (raycaster) => {
    if (!isInteractionReady.value) return null
    const scheme = editorStore.activeScheme
    const scope = editorStore.renderItemIds
    const [sHit, nHit] = await Promise.all([
      slidePathInteractionAdapter.value.pickAsync(raycaster),
      standardInteractionAdapter.value.pickAsync(raycaster),
    ])
    if (
      !isInteractionReady.value ||
      editorStore.activeScheme !== scheme ||
      editorStore.renderItemIds !== scope
    )
      return null
    if (!sHit) return nHit
    if (!nHit) return sHit
    return sHit.distance <= nHit.distance ? sHit : nHit
  },
  cancelPick: () => {
    slidePathInteractionAdapter.value.cancelPick()
    standardInteractionAdapter.value.cancelPick()
  },
  forEachRegionCenterCandidate: (camera, viewport, visitor) => {
    if (!isInteractionReady.value) return
    standardInteractionAdapter.value.forEachRegionCenterCandidate(camera, viewport, visitor)
    slidePathInteractionAdapter.value.forEachRegionCenterCandidate(camera, viewport, visitor)
  },
})

// hover 路由：标准物品和飞花道分别处理，飞花道需要额外传 hit 信息以区分 segment/point
function setHoveredItemId(id: string | null, hit?: RaycastHit | null) {
  setStandardHoveredItemId(id)
  setSlidePathHoveredHit(
    hit && (hit.kind === 'slide-path-segment' || hit.kind === 'slide-path-point') ? hit : null
  )
}

// 自动管理 Icon facing（一次性调用）
setupIconFacing(cameraPosition, cameraLookAt, cameraUp, currentViewPreset)

// 当前 3D 显示模式（完全由用户设置决定）
const currentDisplayMode = computed(() => {
  return settingsStore.settings.threeDisplayMode
})

// 是否显示各种 mesh
const shouldShowBoxMesh = computed(() => currentDisplayMode.value === 'box')
const shouldShowIconMesh = computed(() => currentDisplayMode.value === 'icon')
const shouldShowSimpleBoxMesh = computed(() => currentDisplayMode.value === 'simple-box')
const shouldShowModelMesh = computed(() => currentDisplayMode.value === 'model')

// 然后初始化 gizmo，传入 updateSelectedInstancesMatrix
const {
  shouldShowGizmo: shouldShowSelectionGizmo,
  handleGizmoDragging,
  handleGizmoMouseDown: handleGizmoMouseDownInternal,
  handleGizmoMouseUp,
  handleGizmoChange,
  transformSpace,
  setupGizmoAppearance,
} = useThreeTransformGizmo(
  gizmoPivot,
  updateSelectedInstancesMatrix,
  isTransformDragging,
  orbitControlsRef,
  activeCameraRef,
  transformRef,
  {
    updateItemWorldMatrices: updateSlidePathItemWorldMatrices,
    previewPoint: previewSlidePathPoint,
    clearPreview: clearSlidePathPreview,
  }
)

const shouldShowGizmo = computed(() => isInteractionReady.value && shouldShowSelectionGizmo.value)

// 自动管理 Gizmo 外观：外观应用完成后精确触发一次重渲染
setupGizmoAppearance(transformRef, axesRef, () => {
  invalidateScene()
})

// 同步 maskScene 的 Y 轴翻转（因为主场景用了 scale=[1,-1,1]）
onMounted(() => {
  syncOutlineSceneTransform(-1)
})

// 从 TresCanvas ready 事件初始化
let isEditorDisposed = false
let restoreRenderFunction: (() => void) | null = null
let furnitureContext: ReturnType<typeof installFurnitureRender> | null = null
let environmentTransition: ReturnType<typeof createEnvironmentTransition> | null = null
let gpuFrameTimer: ReturnType<typeof createGpuFrameTimer> | null = null
onUnmounted(() => {
  isEditorDisposed = true
  disposeCapture()
  gpuFrameTimer?.dispose()
  gpuFrameTimer = null
  setSceneInvalidate(null)
  environmentTransition?.dispose()
  environmentTransition = null
  sceneEnvironment?.dispose()
  sceneEnvironment = null
  furnitureContext?.dispose()
  furnitureContext = null
  restoreRenderFunction?.()
  restoreRenderFunction = null
})

function handleTresReady(context: any) {
  disposeCapture()
  gpuFrameTimer?.dispose()
  gpuFrameTimer = null
  environmentTransition?.dispose()
  environmentTransition = null
  sceneEnvironment?.dispose()
  sceneEnvironment = null
  furnitureContext?.dispose()
  furnitureContext = null
  console.log('[ThreeEditor] TresCanvas ready')

  // 配置渲染器
  const renderer = toRaw(context.renderer?.instance)
  const scene = toRaw(context.scene.value)

  if (renderer && scene) {
    const timer = createGpuFrameTimer(
      renderer.getContext(),
      () => settingsStore.settings.showFpsMonitor,
      recordGpuFrame
    )
    gpuFrameTimer = timer
    // 2. 色调映射
    renderer.toneMapping = 3
    renderer.toneMappingExposure = 0.8

    // 确保输出色彩空间正确
    renderer.outputColorSpace = 'srgb'
    renderer.shadowMap.enabled = settingsStore.settings.shadowsEnabled
    // 按光源/投影物变化更新阴影；仅视角变化时复用静态阴影贴图
    renderer.shadowMap.autoUpdate = false
    renderer.shadowMap.needsUpdate = true
    const warmCurrentScene = () => {
      if (
        isEditorDisposed ||
        environmentTransition?.pending ||
        !furnitureContext ||
        !sceneEnvironment
      )
        return
      const activeFurniture = furnitureContext
      activeFurniture.beforeRender()
      sceneEnvironment.beforeRender()
      void activeFurniture
        .prepareScene(
          () =>
            isEditorDisposed ||
            furnitureContext !== activeFurniture ||
            Boolean(environmentTransition?.pending)
        )
        .catch(() => {})
    }

    sceneEnvironment = createSceneEnvironment(
      renderer,
      scene,
      () => context.renderer.invalidate(),
      renderQuality.shadingQuality,
      {
        prepareObject: (root, stale) =>
          furnitureContext?.prepareObject(root, stale, { shadows: false }) ?? Promise.resolve(true),
        onEnvironmentReady: warmCurrentScene,
      }
    )
    sceneEnvironment.update(settingsStore.settings.lightingMode, settingsStore.settings.todMinute)
    furnitureContext = installFurnitureRender(
      {
        renderer,
        scene,
        getCamera: () => captureCamera ?? toRaw(context.camera.activeCamera.value),
        invalidate: () => context.renderer.invalidate(),
        materialAnimation: !settingsStore.settings.onDemandRendering,
        isEnvironmentReady: () => sceneEnvironment?.isEnvironmentReady() ?? true,
        onContextRestored: () => {
          captureRevision.value++
          sceneEnvironment?.reset()
          return environmentTransition?.request()
        },
        outputUniforms: homeOutputUniforms(renderer),
        lighting: () => {
          if (!sceneEnvironment) throw new Error('Furniture environment owner missing')
          return sceneEnvironment.materialLighting()
        },
      },
      renderQuality
    )
    const environment = sceneEnvironment
    const furniture = furnitureContext
    captureOwner = createSceneCapture({
      renderer,
      scene,
      getLayer: () => furnitureRender.value,
      isReady: () => isCaptureReady('scene'),
      waitUntilReady: (signal) => waitUntilCaptureReady('scene', signal),
      beforeRender: () => {
        furniture.beforeRender()
        environment.beforeRender()
      },
      invalidate: () => context.renderer.invalidate(),
      getRevision: () => captureRevision.value,
      getViewportCamera: () => activeCameraRef.value,
      isViewportReady: () => isCaptureReady('viewport'),
      waitUntilViewportReady: (signal) => waitUntilCaptureReady('viewport', signal),
      withCamera(camera, draw) {
        const previous = captureCamera
        captureCamera = camera
        try {
          return draw()
        } finally {
          captureCamera = previous
        }
      },
    })
    publishCapture()
    const loading = useLoadingStore()
    let session: number | undefined
    environmentTransition = createEnvironmentTransition({
      async apply() {
        await environment.prepare(
          settingsStore.settings.lightingMode,
          settingsStore.settings.todMinute
        )
        environment.setShadowsEnabled(settingsStore.settings.shadowsEnabled)
        environment.update(settingsStore.settings.lightingMode, settingsStore.settings.todMinute)
      },
      prepare(stale, progress) {
        furniture.beforeRender()
        environment.beforeRender()
        return furniture.prepareScene(stale, progress)
      },
      start() {
        captureRevision.value++
        session = loading.startLoading('environment', 1, 'staged', { showDelayMs: 150 })
      },
      progress(completed, total, phase = 'shaders') {
        if (loading.phase !== phase || loading.total !== Math.max(1, total))
          loading.setPhase(phase, Math.max(1, total), session)
        loading.updateProgress(completed, 0, session)
      },
      finish() {
        captureRevision.value++
        loading.finishLoading(session)
      },
      cancel() {
        captureRevision.value++
        loading.cancelLoading(session)
      },
      fail(error) {
        captureRevision.value++
        loading.failLoading(error, session)
      },
      invalidate: () => context.renderer.invalidate(),
    })

    // Prewarm static scene helpers (AxesHelper, origin marker, grid) when studio mode
    // is already ready synchronously; home mode warms them via onEnvironmentReady.
    if (environment.isEnvironmentReady()) {
      requestAnimationFrame(warmCurrentScene)
    }

    // Reuse Tres' direct render loop and the independently dirty shadow pass.
    restoreRenderFunction?.()
    const renderMainScene = (notifyFrameRendered: () => void) => {
      // Tres stores registered cameras in a deep ref; keep matrix/uniform reads
      // in Three's draw loop off that proxy without caching the active camera.
      const camera = toRaw(context.camera.activeCamera.value)
      if (!camera) return

      syncDynamicCameraFar(camera)

      let appliedSmoothedPose = false
      const controls: any = getOrbitControlsInstance()
      if (
        !captureCamera &&
        controlMode.value === 'orbit' &&
        !isOrthographic.value &&
        controls?.target &&
        (isOrbitInteracting || orbitSmoothingPending)
      ) {
        const now = performance.now()
        const rawDt = lastOrbitFrameTime > 0 ? (now - lastOrbitFrameTime) / 1000 : 1 / 60
        lastOrbitFrameTime = now
        const dt = Math.min(0.1, Math.max(1 / 240, rawDt))
        const alpha = 1 - Math.exp(-ORBIT_SMOOTH_LAMBDA * dt)

        savedGoalPos.copy(camera.position)
        savedGoalTarget.copy(controls.target)

        if (!smoothOrbitReady) {
          smoothOrbitPos.copy(savedGoalPos)
          smoothOrbitTarget.copy(savedGoalTarget)
          smoothOrbitReady = true
        }

        // 先提取旧相对球面向量，再推进 target，保证纯平移与环绕旋转完全解耦（不发生切弦缩进或伪俯仰）
        smoothOffsetScratch.subVectors(smoothOrbitPos, smoothOrbitTarget)
        goalOffsetScratch.subVectors(savedGoalPos, savedGoalTarget)
        smoothOrbitTarget.lerp(savedGoalTarget, alpha)

        const prevRadius = smoothOffsetScratch.length()
        const goalRadius = goalOffsetScratch.length()
        if (prevRadius > 1e-3 && goalRadius > 1e-3) {
          const nextRadius = prevRadius + (goalRadius - prevRadius) * alpha
          smoothOffsetScratch.multiplyScalar(1 / prevRadius)
          goalOffsetScratch.multiplyScalar(1 / goalRadius)
          smoothOffsetScratch.lerp(goalOffsetScratch, alpha)
          const dirLen = smoothOffsetScratch.length()
          if (dirLen > 1e-5) {
            smoothOrbitPos
              .copy(smoothOrbitTarget)
              .addScaledVector(smoothOffsetScratch, nextRadius / dirLen)
          } else {
            smoothOrbitPos.lerp(savedGoalPos, alpha)
          }
        } else {
          smoothOrbitPos.lerp(savedGoalPos, alpha)
        }

        if (
          smoothOrbitPos.distanceToSquared(savedGoalPos) <= 0.04 &&
          smoothOrbitTarget.distanceToSquared(savedGoalTarget) <= 0.04
        ) {
          smoothOrbitPos.copy(savedGoalPos)
          smoothOrbitTarget.copy(savedGoalTarget)
          if (!isOrbitInteracting) {
            orbitSmoothingPending = false
            syncOrbitRuntimeNow()
          }
        }

        camera.position.copy(smoothOrbitPos)
        camera.lookAt(smoothOrbitTarget)
        camera.updateMatrixWorld()
        appliedSmoothedPose = true
      }

      try {
        renderer.render(context.scene.value, camera)
        notifyFrameRendered()
      } finally {
        if (appliedSmoothedPose) {
          camera.position.copy(savedGoalPos)
          camera.lookAt(savedGoalTarget)
          camera.updateMatrixWorld()
          if (orbitSmoothingPending) {
            invalidateScene()
          }
        }
      }
    }
    restoreRenderFunction = () => context.renderer.replaceRenderFunction(renderMainScene)
    context.renderer.replaceRenderFunction((notifyFrameRendered: () => void) => {
      if (environmentTransition?.pending) {
        notifyFrameRendered()
        return
      }
      const camera = toRaw(context.camera.activeCamera.value)
      if (!camera) return
      const endGpuFrame = timer.beginFrame()
      try {
        furnitureContext?.beforeRender()
        sceneEnvironment?.beforeRender()
        renderMainScene(notifyFrameRendered)
      } finally {
        // Post-render selection overlays are queued as microtasks. End after
        // those draws so the query covers shadows, scene, mask and overlay.
        if (endGpuFrame) queueMicrotask(endGpuFrame)
      }
    })
  }

  // 连接场景的 invalidate 函数
  if (context.renderer?.invalidate) {
    setSceneInvalidate((shadows) => {
      if (shadows) renderer.shadowMap.needsUpdate = true
      context.renderer.invalidate()
    })
  }
}

watch(
  [terrainEnabled, terrainObject, terrainDecorObjects, terrainDecorRevision],
  () => invalidateScene({ shadows: true }),
  { flush: 'post' }
)
watch(grassObject, () => invalidateScene(), { flush: 'post' })
watch(
  () => settingsStore.settings.onDemandRendering,
  (onDemand) => furnitureContext?.setMaterialAnimation(!onDemand),
  { flush: 'post' }
)
// 网格只切换 visible，场景图不变；按需渲染下需要显式请求重绘。
watch(
  () => settingsStore.settings.showGrid,
  () => invalidateScene(),
  { flush: 'post' }
)

watch(
  () => [settingsStore.settings.lightingMode, settingsStore.settings.shadowsEnabled] as const,
  () => {
    void environmentTransition?.request()
  }
)
watch(
  () => settingsStore.settings.todMinute,
  (minute) => {
    if (environmentTransition?.pending) void environmentTransition.request()
    else sceneEnvironment?.update(settingsStore.settings.lightingMode, minute)
  }
)

// 相机模式切换包装函数（仅在透视模式下生效）
function handleToggleCameraMode() {
  // 只在透视模式下允许切换 orbit/flight
  if (!isOrthographic.value) {
    toggleCameraMode()
  }
}

// 逐帧相机位置缓存（用于检测帧间移动）
// NaN 作初始值：首帧会视为"已移动"，以便后续补渲一帧应用静止态效果
let _prevCamX = NaN,
  _prevCamY = NaN,
  _prevCamZ = NaN

// 渲染后回调（仅在 TresJS 实际渲染主场景后触发）
function handlePostRender(context: any) {
  if (environmentTransition?.pending) return
  recordRenderFrame()

  const renderer = context.renderer?.instance as WebGLRenderer | undefined
  const camera = activeCameraRef.value

  if (!renderer || !camera) return

  // 检测帧间相机位移
  const cam = camera as any
  const cx = cam.position.x,
    cy = cam.position.y,
    cz = cam.position.z
  const moved = cx !== _prevCamX || cy !== _prevCamY || cz !== _prevCamZ
  _prevCamX = cx
  _prevCamY = cy
  _prevCamZ = cz

  if (moved) {
    // 移动中：继续请求下一帧，阴影由光源/投影物的脏状态独立更新
    invalidateScene()
  }

  if (currentDisplayMode.value !== 'model') return

  const size = renderer.getSize(new Vector2())

  // 1. 渲染 mask pass 到离屏 RT（主场景已由 TresJS 渲染完成）
  const hasMask = renderSelectionOutlineMaskPass(renderer, camera as Camera, size.x, size.y)

  // 2. 叠加 outline overlay 到主帧缓冲
  if (hasMask) {
    queueMicrotask(() => {
      if (isEditorDisposed) return
      renderSelectionOutlineOverlay(renderer)
    })
  }
}

const {
  selectionRect,
  lassoPoints,
  handlePointerDown,
  handlePointerMove,
  handlePointerUp,
  cancelSelectionSession,
} = useThreeSelection(activeCameraRef, interactionAdapter, isTransformDragging)

// 3D Tooltip 系统（与 2D 复用同一开关）
const {
  tooltipVisible,
  tooltipData,
  handlePointerMove: handleTooltipPointerMove,
  hideTooltip,
} = useThreeTooltip(
  activeCameraRef,
  threeContainerRef,
  interactionAdapter,
  toRef(settingsStore.settings, 'showFurnitureTooltip'),
  isTransformDragging,
  setHoveredItemId,
  isCameraMoving
)

function handlePointerMoveWithTooltip(evt: PointerEvent) {
  // 触控下禁用 hover tooltip（触摸交互由 pointer route 管理）
  if (evt.pointerType === 'touch') {
    hideTooltip()
    return
  }

  // 如果应该禁用框选，跳过选择逻辑
  if (cameraInput.shouldDisableSelection.value || !isInteractionReady.value) {
    hideTooltip()
    return
  }

  handlePointerMove(evt)
  // 3D 中没有拖动选框以外的拖拽逻辑，这里直接用 selectionRect 是否存在来判断是否在框选
  const isSelecting = !!selectionRect.value || lassoPoints.value.length > 0
  // 仅在 Gizmo 显示时，使用 TransformControls 自身的 axis 状态判断是否 hover 在 Gizmo 上
  if (shouldShowGizmo.value) {
    // TresJS 组件通常通过 .instance 或 .value 暴露底层 Three 对象，这里统一做一次兼容处理
    const controls: any =
      (transformRef.value && (transformRef.value.instance || transformRef.value.value)) ||
      transformRef.value

    // TransformControls 在 hover 某个轴/平面时会将 axis 设置为对应字符串；未 hover 时为 null
    isPointerOverGizmo.value = !!controls?.axis
  } else {
    isPointerOverGizmo.value = false
  }

  if (isPointerOverGizmo.value) {
    // 在 Gizmo 上时：隐藏 Tooltip，并保持物品 hover 为空（冻结）
    hideTooltip()
    return
  }

  handleTooltipPointerMove(evt, isSelecting)
}

// 处理容器滚轮事件
function handleContainerWheel(evt: WheelEvent) {
  // 飞行模式下：滚轮前进后退
  if (controlMode.value === 'flight') {
    evt.preventDefault()
    handleFlightWheel(evt.deltaY)
    return
  }

  // 仅在图标或简化方块模式下且按下 Ctrl 键时生效
  if ((shouldShowIconMesh.value || shouldShowSimpleBoxMesh.value) && evt.ctrlKey) {
    evt.preventDefault()
    evt.stopPropagation()

    // 计算新的缩放值
    const delta = evt.deltaY > 0 ? -0.1 : 0.1
    const current = settingsStore.settings.threeSymbolScale
    const next = Math.min(Math.max(current + delta, 0.1), 3.0)

    // 保留一位小数
    settingsStore.settings.threeSymbolScale = Number(next.toFixed(1))
  }
}

function isPointerOnGizmoAxis(): boolean {
  if (!shouldShowGizmo.value) return false

  const controls: any =
    (transformRef.value && (transformRef.value.instance || transformRef.value.value)) ||
    transformRef.value

  return !!controls?.axis
}

const {
  orbitControlsEnabled,
  contextMenuState,
  handleContainerMouseDown,
  handleContainerAuxClick,
  handleContainerTouchStartCapture,
  handleContainerPointerDownCapture,
  handleContainerPointerDown,
  handleContainerPointerMove,
  handleContainerPointerUp,
  handleContainerPointerCancel,
  handleContainerPointerLeave,
  handleNativeContextMenu,
  handleGizmoTouchPreempt,
  clearTouchPointers,
  clearPointerRoute,
} = useThreePointerRouter({
  controlMode,
  isTransformDragging,
  isPointerOverGizmo,
  isSelectionDisabled: computed(
    () => cameraInput.shouldDisableSelection.value || !isInteractionReady.value
  ),
  isPointerOnGizmoAxis,
  handleSelectionPointerDown: handlePointerDown,
  handleSelectionPointerMove: handlePointerMove,
  handleSelectionPointerUp: handlePointerUp,
  cancelSelectionSession,
  handleNavPointerDown,
  handleNavPointerMove,
  handleNavPointerUp,
  handleFlightPinch,
  handlePointerMoveWithTooltip,
  hideTooltip,
})

function handleGizmoMouseDown(event?: any) {
  handleGizmoTouchPreempt(event)
  handleGizmoMouseDownInternal(event)
}

// 计算正交相机的视锥体参数
const orthoFrustum = computed(() => {
  // 正交视图使用固定视锥体高度，避免 framing 受场景整体大小影响
  const size = ORTHO_BASE_FRUSTUM_HEIGHT

  // 获取容器宽高比（默认 16:9，实际会由 TresCanvas 自动适配）
  const w = containerWidth.value
  const h = containerHeight.value
  const aspect = h > 0 ? w / h : 16 / 9

  return {
    left: (-size * aspect) / 2,
    right: (size * aspect) / 2,
    top: size / 2,
    bottom: -size / 2,
  }
})

// 网格控制逻辑
const gridBase = computed<[number, number, number]>(() => {
  if (terrainEnabled.value && terrainBounds.value) {
    const { min, max } = terrainBounds.value
    return [(min.x + max.x) / 2, -(min.y + max.y) / 2, -2]
  }
  return backgroundPosition.value
})
const gridSize = computed(() => {
  if (terrainEnabled.value && terrainBounds.value) {
    const { min, max } = terrainBounds.value
    return { width: max.x - min.x, height: max.y - min.y }
  }
  return backgroundSize.value
})
const { containerRotation, innerRotation, gridPosition } = useThreeGrid(gridBase)

// 视图切换函数（供命令系统调用）
function switchToView(preset: ViewPreset) {
  switchToViewPreset(preset)
}

// 添加物品位置获取函数（屏幕中心射线检测）
const { getAddPositionFn } = useEditorItemAdd()

// 未命中任何支撑面时，才退回到前方固定距离的“空中摆放”点。
const ADD_AIR_FALLBACK_DISTANCE = 1000
// 当屏幕中心射线有足够明显的向下分量时，认为用户是在朝地面/楼板看。
const GROUND_LOOK_DIRECTION_Z_THRESHOLD = -0.5

// Three.js 世界坐标 → 游戏数据坐标（Y 轴翻转）。
function worldPointToDataPosition(point: {
  x: number
  y: number
  z: number
}): [number, number, number] {
  return [point.x, -point.y, point.z]
}

// 当射线未命中物体时，尝试把落点投到 z=fallbackHeight 的水平平面。
// 这样高空俯视时会优先“落地”，而不是落在半空中。
function tryProjectRayToGround(
  raycaster: Raycaster,
  fallbackHeight = 0
): [number, number, number] | null {
  const { origin, direction } = raycaster.ray

  if (direction.z >= GROUND_LOOK_DIRECTION_Z_THRESHOLD) {
    return null
  }

  const distanceToGround = (fallbackHeight - origin.z) / direction.z
  if (distanceToGround < 0 || !Number.isFinite(distanceToGround)) {
    return null
  }

  const groundPoint = markRaw(new Vector3())
  groundPoint.copy(origin)
  groundPoint.addScaledVector(direction, distanceToGround)

  return worldPointToDataPosition(groundPoint)
}

function getAddPosition(): [number, number, number] | null {
  const camera = activeCameraRef.value
  if (!camera) {
    // 兜底：使用视野中心，Z=0
    return [cameraLookAt.value[0], cameraLookAt.value[1], 0]
  }

  const raycaster = markRaw(new Raycaster())
  const ndc = markRaw(new Vector2(0, 0)) // 屏幕中心 NDC 坐标
  raycaster.setFromCamera(ndc, camera)

  // 根据当前显示模式检测不同的 mesh
  const mode = currentDisplayMode.value

  if (mode === 'model') {
    // Model 模式下可能拆成多个 instanced mesh，需手动取最近交点。
    let closestHit: { point: { x: number; y: number; z: number }; distance: number } | null = null

    for (const [, mesh] of modelMeshMap.value.entries()) {
      if (!mesh || mesh.count === 0) continue
      const intersects = raycaster.intersectObject(mesh, false)
      const hit = intersects[0]
      if (hit && (!closestHit || hit.distance < closestHit.distance)) {
        closestHit = {
          point: hit.point,
          distance: hit.distance,
        }
      }
    }

    // fallback mesh 承载没有专属模型配置的物品，也要参与放置命中。
    const fallbackMesh = modelFallbackMesh.value
    if (fallbackMesh && fallbackMesh.count > 0) {
      const intersects = raycaster.intersectObject(fallbackMesh, false)
      const hit = intersects[0]
      if (hit && (!closestHit || hit.distance < closestHit.distance)) {
        closestHit = {
          point: hit.point,
          distance: hit.distance,
        }
      }
    }

    if (closestHit) {
      return worldPointToDataPosition(closestHit.point)
    }
  } else {
    // Box/Icon/SimpleBox 模式：检测单个 mesh
    let targetMesh = null
    if (mode === 'icon') targetMesh = iconInstancedMesh.value
    else if (mode === 'simple-box') targetMesh = simpleBoxInstancedMesh.value
    else targetMesh = instancedMesh.value

    if (targetMesh && targetMesh.count > 0) {
      const intersects = raycaster.intersectObject(targetMesh, false)
      const hit = intersects[0]
      if (hit) {
        return worldPointToDataPosition(hit.point)
      }
    }
  }

  // 命中已有物体表面优先；只有完全 miss 时才考虑“落地”。
  const groundPoint = tryProjectRayToGround(raycaster)
  if (groundPoint) {
    return groundPoint
  }

  // 没有命中任何物体，且相机不是朝地面时：使用射线方向上固定距离的位置（支持空中摆放）
  const fallbackPoint = markRaw(new Vector3())
  fallbackPoint.copy(raycaster.ray.origin)
  fallbackPoint.addScaledVector(raycaster.ray.direction, ADD_AIR_FALLBACK_DISTANCE)

  return worldPointToDataPosition(fallbackPoint)
}

// 当 3D 视图激活时，注册视图函数和位置获取函数
onActivated(() => {
  captureActive = true
  publishCapture()
  commandStore.setZoomFunctions(fitCameraToScene, focusOnSelection)
  commandStore.setViewPresetFunction(switchToView)
  commandStore.setToggleCameraModeFunction(handleToggleCameraMode)
  getAddPositionFn.value = getAddPosition
})

// 当 3D 视图停用时，清除函数
onDeactivated(() => {
  captureActive = false
  publishCapture()
  commandStore.setZoomFunctions(null, null)
  commandStore.setViewPresetFunction(null)
  commandStore.setToggleCameraModeFunction(null)
  getAddPositionFn.value = null
  clearTouchPointers()
  clearPointerRoute()
  isPointerOverGizmo.value = false
})
</script>

<template>
  <div class="absolute inset-0 bg-background">
    <!-- Three.js 场景 + 选择层 -->
    <div
      ref="threeContainerRef"
      class="absolute inset-0 touch-none overflow-hidden"
      @mousedown="handleContainerMouseDown"
      @auxclick="handleContainerAuxClick"
      @touchstart.capture="handleContainerTouchStartCapture"
      @pointerdown.capture="handleContainerPointerDownCapture"
      @pointerdown="handleContainerPointerDown"
      @pointermove="handleContainerPointerMove"
      @pointerup="handleContainerPointerUp"
      @pointercancel="handleContainerPointerCancel"
      @pointerleave="handleContainerPointerLeave"
      @contextmenu="handleNativeContextMenu"
      @wheel="handleContainerWheel"
    >
      <TresCanvas
        :antialias="renderQuality.antialias"
        :dpr="renderDpr"
        :clear-color="canvasClearColor"
        :shadow-map-type="PCFShadowMap"
        :render-mode="settingsStore.settings.onDemandRendering ? 'on-demand' : 'always'"
        :fps-limit="settingsStore.settings.fpsLimit || undefined"
        logarithmic-depth-buffer
        power-preference="high-performance"
        @ready="handleTresReady"
        @render="handlePostRender"
      >
        <!-- 透视相机 - perspective 视图 -->
        <TresPerspectiveCamera
          v-if="!isOrthographic"
          ref="cameraRef"
          :position="cameraPosition"
          :look-at="cameraLookAt"
          :up="cameraUp"
          :zoom="cameraZoom"
          :fov="settingsStore.settings.cameraFov"
          :near="cameraNearPlane"
          :far="clipFar"
        />

        <!-- 正交相机 - 六个方向视图 -->
        <TresOrthographicCamera
          v-if="isOrthographic"
          ref="orthoCameraRef"
          :position="cameraPosition"
          :look-at="cameraLookAt"
          :up="cameraUp"
          :zoom="cameraZoom"
          :left="orthoFrustum.left"
          :right="orthoFrustum.right"
          :top="orthoFrustum.top"
          :bottom="orthoFrustum.bottom"
          :near="cameraNearPlane"
          :far="clipFar"
        />

        <!-- 轨道控制器：透视视图下使用中键旋转，正交视图下使用中键平移 -->
        <!-- 使用 v-if 而非 :enabled，确保 flight 模式下完全移除控制器，避免事件竞态 -->
        <OrbitControls
          v-if="controlMode === 'orbit'"
          ref="orbitControlsRef"
          :target="cameraLookAt"
          :enabled="orbitControlsEnabled"
          :enableDamping="false"
          :rotateSpeed="settingsStore.settings.cameraOrbitRotateSpeed"
          :enableRotate="orbitEnableRotate"
          :enablePan="orbitEnablePan"
          :enable-zoom="!isCtrlPressed"
          :zoomSpeed="settingsStore.settings.cameraZoomSpeed"
          :mouseButtons="orbitMouseButtons"
          :touches="orbitTouches"
          @start="handleOrbitStart"
          @change="handleOrbitChange"
          @end="handleOrbitEnd"
        />

        <!-- Standalone exports already contain world-space Z-up cm transforms. -->
        <primitive
          v-if="terrainEnabled && terrainObject"
          :object="terrainObject"
          :dispose="false"
        />
        <primitive v-if="grassObject" :object="grassObject" :dispose="false" />
        <template v-if="terrainEnabled && !terrainError">
          <primitive
            v-for="decor in terrainDecorObjects"
            :key="decor.uuid"
            :object="decor"
            :dispose="false"
          />
        </template>

        <!-- 场景内容容器：Y轴翻转以实现左手坐标系视觉（Y轴朝南） -->
        <TresGroup :scale="[1, -1, 1]">
          <!-- 背景地图 -->
          <!-- 由于父级 Group 翻转了 Y 轴，这里再次翻转 Y 轴以保持地图图片方向正确（北朝上） -->
          <TresMesh
            v-if="
              backgroundTexture &&
              shouldShowBackground &&
              !isWorldBuildScheme &&
              (!terrainEnabled || terrainError)
            "
            :position="backgroundPosition"
            :rotation="backgroundRotation"
            :scale="[1, -1, 1]"
            :render-order="isMapDepthDisabled ? -1 : 0"
          >
            <TresPlaneGeometry :args="[backgroundSize.width, backgroundSize.height]" />
            <primitive
              v-if="settingsStore.settings.lightingMode === 'home'"
              :object="backgroundTodMaterial"
              attach="material"
              :dispose="false"
            />
            <TresMeshBasicMaterial
              v-else
              :map="backgroundTexture"
              :color="mapColor"
              :tone-mapped="false"
              :side="2"
              :depth-write="!isMapDepthDisabled"
            />
          </TresMesh>

          <TresAxesHelper ref="axesRef" :args="[5000]" />

          <!-- 原点标记 - 放大以适应大场景 -->
          <TresGroup :position="[0, 0, 0]">
            <TresMesh>
              <TresSphereGeometry :args="[200, 16, 16]" />
              <TresMeshBasicMaterial :color="0xef4444" />
            </TresMesh>
          </TresGroup>

          <!-- Instanced 渲染：按显示模式切换 -->
          <primitive v-if="shouldShowBoxMesh && instancedMesh" :object="instancedMesh" />
          <primitive v-if="shouldShowIconMesh && iconInstancedMesh" :object="iconInstancedMesh" />
          <primitive
            v-if="shouldShowSimpleBoxMesh && simpleBoxInstancedMesh"
            :object="simpleBoxInstancedMesh"
          />
          <!-- Model 模式：渲染所有模型 Mesh -->
          <template v-if="shouldShowModelMesh">
            <!-- 渲染回退 Mesh（用于缺少模型数据的物品，count=0 时 GPU 不渲染） -->
            <primitive v-if="modelFallbackMesh" :object="modelFallbackMesh" />
          </template>

          <primitive v-if="slidePathSegmentMesh" :object="slidePathSegmentMesh" />
          <primitive v-if="slidePathPointMesh" :object="slidePathPointMesh" />
        </TresGroup>

        <!-- 辅助元素 - 适配大场景 - 移至世界空间 -->
        <TresGroup
          v-if="(backgroundTexture || terrainObject) && !isWorldBuildScheme"
          :visible="settingsStore.settings.showGrid"
          :position="gridPosition"
          :rotation="containerRotation"
        >
          <TresGroup :rotation="innerRotation">
            <!-- Grid 组件 -->
            <LogDepthGrid
              :args="[gridSize.width, gridSize.height]"
              :cell-size="1000"
              :section-size="1000"
              :cell-color="gridColor"
              :section-color="gridColor"
              :fade-distance="50000"
              :fade-strength="0.5"
              :infinite-grid="false"
            />
          </TresGroup>
        </TresGroup>

        <!-- 选中物品的 Transform Gizmo 的锚点 - 移至世界空间 -->
        <primitive v-if="shouldShowGizmo && gizmoPivot" :object="gizmoPivot" />

        <!-- TransformControls 放在世界空间 -->
        <TransformControls
          v-if="shouldShowGizmo && gizmoPivot"
          ref="transformRef"
          :object="gizmoPivot"
          :camera="activeCameraForTransform"
          :enabled="!isCameraMoving"
          :mode="editorStore.gizmoMode || 'translate'"
          :space="transformSpace"
          :size="gizmoSize"
          :translationSnap="effectiveTranslationSnap"
          :rotationSnap="effectiveRotationSnap"
          @dragging="handleGizmoDragging"
          @mouseDown="handleGizmoMouseDown"
          @mouseUp="handleGizmoMouseUp"
          @change="handleGizmoChange"
        />
      </TresCanvas>
    </div>

    <!-- 所有 UI 叠加层 (统一子组件) -->
    <div
      v-if="terrainEnabled && (terrainError || terrainDecorError)"
      class="pointer-events-none absolute bottom-3 left-3 flex max-w-md flex-col gap-1 rounded bg-background/90 px-3 py-2 text-xs text-destructive"
    >
      <div v-if="terrainError">
        {{ t('sidebar.environment.terrainError', { message: terrainError }) }}
      </div>
      <div v-if="terrainDecorError">
        {{ t('sidebar.environment.decorError', { message: terrainDecorError }) }}
      </div>
    </div>
    <ThreeEditorOverlays
      :context-menu="contextMenuState"
      :tooltip="{ visible: tooltipVisible, data: tooltipData }"
      :selection="{ rect: selectionRect, lasso: lassoPoints }"
      :view-info="{ isOrthographic, controlMode, currentViewPreset }"
      :camera-debug-data="
        isDev
          ? {
              cameraPosition,
              cameraLookAt,
              controlMode,
              currentViewPreset,
              isOrthographic,
              isViewFocused,
              isNavKeyPressed,
              cameraZoom,
            }
          : null
      "
      :is-dev="isDev"
      :command-store="commandStore"
      @update:context-menu="(v) => (contextMenuState = v)"
    />
  </div>
</template>
