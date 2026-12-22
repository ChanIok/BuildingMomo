import type { SceneEnvironmentLease } from '@/composables/environment/useRenderEnvironment'
import {
  Box3,
  BoxGeometry,
  Color,
  DirectionalLight,
  Group,
  InstancedMesh,
  Light,
  HalfFloatType,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  Object3D,
  PerspectiveCamera,
  Vector3,
  Vector4,
  WebGLRenderTarget,
  type Camera,
  type Scene,
  type WebGLRenderer,
} from 'three'
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js'
import { getActivePinia } from 'pinia'
import type {
  FurnitureLayer,
  RenderContext,
  WebGpuOffscreenRenderRequest,
  WebGpuOffscreenRenderResult,
} from '@nuan5-pro/render'
import { buildSlidePathSegmentLocalMatrix, resolveFurnitureSize } from '@/lib/geometry/slidePath'
import { resolveDisplayGeometryInfo } from '@/lib/transform/scaleRenderCompensation'
import { SceneAnalysisError } from '@/lib/sceneAnalysis/types'
import { homeOutputUniforms } from '@/composables/environment/homeOutput'
import type { GrassFlattenItemInfo, useHomeGrass } from '@/composables/environment/useHomeGrass'
import { useEditorStore } from '@/stores/editorStore'
import { useGameDataStore } from '@/stores/gameDataStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { createOffscreenSchemePool, type OffscreenSchemePool } from './offscreenSchemePool'
import {
  assertImageTask,
  canvasImage,
  createAnalysisCanvas,
  type AnalysisCaptureProvider,
  type AnalysisRenderSnapshot,
  type AnalysisCamera,
  type AnalysisViewRequest,
  type AnalysisImageTask,
  type CaptureWaitBudget,
  sceneSampleSize,
  resolveScenePixels,
  type ViewportCameraInfo,
} from '@/lib/sceneAnalysis/images'

const maxViewportCaptureSize = 1024

export function captureBoxCorners(box: Box3, matrix = new Matrix4()): Vector3[] {
  const corners: Vector3[] = []
  for (const x of [box.min.x, box.max.x])
    for (const y of [box.min.y, box.max.y])
      for (const z of [box.min.z, box.max.z]) {
        corners.push(new Vector3(x, y, z).applyMatrix4(matrix))
      }
  return corners
}

export function appendSlidePathSegments(
  group: Group,
  points: readonly { readonly x: number; readonly y: number; readonly z: number }[],
  geometry: BoxGeometry,
  material: MeshBasicMaterial
): boolean {
  let rendered = false
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!
    const b = points[i]!
    const matrix = buildSlidePathSegmentLocalMatrix(
      new Vector3(a.x, a.y, a.z),
      new Vector3(b.x, b.y, b.z)
    )
    if (!matrix) continue
    const segment = new Mesh(geometry, material)
    segment.matrixAutoUpdate = false
    segment.matrix.copy(matrix)
    group.add(segment)
    rendered = true
  }
  return rendered
}

export function drawSnapshotLabels(
  context: CanvasRenderingContext2D,
  snapshot: AnalysisRenderSnapshot,
  labels: Readonly<Record<string, string>>,
  rendered: ReadonlySet<string>,
  camera: Camera,
  width: number,
  height: number
): void {
  context.font = '14px sans-serif'
  for (const item of snapshot.items) {
    if (!labels[item.itemId] || !item.bounds || !rendered.has(item.itemId)) continue
    const point = new Vector3()
      .addVectors(
        new Vector3(item.bounds.min.x, item.bounds.min.y, item.bounds.min.z),
        new Vector3(item.bounds.max.x, item.bounds.max.y, item.bounds.max.z)
      )
      .multiplyScalar(0.5)
      .project(camera)
    const x = ((point.x + 1) * width) / 2
    const y = ((1 - point.y) * height) / 2
    if (point.z < -1 || point.z > 1 || Math.abs(point.x) > 1 || Math.abs(point.y) > 1) continue
    const label = labels[item.itemId]!
    context.fillStyle = '#ffffffdd'
    context.fillRect(x - 3, y - 15, context.measureText(label).width + 6, 19)
    context.fillStyle = '#172333'
    context.fillText(label, x, y)
  }
}

export function frameAnalysisCamera(
  corners: readonly Vector3[],
  settings: AnalysisCamera = {},
  aspect = 1,
  visibleBounds = corners.reduce((box, point) => box.expandByPoint(point), new Box3())
) {
  const fov = settings.fov ?? 45
  const tanVertical = Math.tan((fov * Math.PI) / 360),
    tanHorizontal = tanVertical * aspect
  const azimuth = ((settings.azimuth ?? 45) * Math.PI) / 180,
    elevation = ((settings.elevation ?? 25) * Math.PI) / 180
  const direction = new Vector3(
    Math.cos(elevation) * Math.cos(azimuth),
    Math.cos(elevation) * Math.sin(azimuth),
    Math.sin(elevation)
  )
  const camera = new PerspectiveCamera(fov, aspect)
  camera.up.set(0, 0, 1)
  if (Math.abs(Math.cos(elevation)) < 1e-8) camera.up.set(-Math.cos(azimuth), -Math.sin(azimuth), 0)
  camera.position.copy(direction)
  camera.lookAt(new Vector3())
  const right = new Vector3(1, 0, 0).applyQuaternion(camera.quaternion)
  const up = new Vector3(0, 1, 0).applyQuaternion(camera.quaternion)
  // Center in this viewing direction, not at the union's world-axis center.
  const viewBounds = new Box3()
  for (const point of corners)
    viewBounds.expandByPoint(new Vector3(point.dot(right), point.dot(up), point.dot(direction)))
  const center = viewBounds.getCenter(new Vector3())
  const target = settings.target
    ? new Vector3(settings.target.x, settings.target.y, settings.target.z)
    : right
        .clone()
        .multiplyScalar(center.x)
        .addScaledVector(up, center.y)
        .addScaledVector(direction, center.z)
  let fit = 0.01
  // Fit actual instance corners; union AABB corners can describe large empty regions.
  for (const point of corners) {
    const delta = point.clone().sub(target)
    fit = Math.max(
      fit,
      delta.dot(direction) +
        Math.max(Math.abs(delta.dot(right)) / tanHorizontal, Math.abs(delta.dot(up)) / tanVertical)
    )
  }
  const distance = settings.distance ?? fit * 1.08
  camera.near = Math.min(0.1, distance / 100)
  camera.far =
    distance +
    visibleBounds.getSize(new Vector3()).length() +
    target.distanceTo(visibleBounds.getCenter(new Vector3())) +
    1
  camera.position.copy(target).addScaledVector(direction, distance)
  camera.updateProjectionMatrix()
  camera.updateMatrixWorld(true)
  camera.userData.analysis = {
    target: { x: target.x, y: target.y, z: target.z },
    azimuth: settings.azimuth ?? 45,
    elevation: settings.elevation ?? 25,
    distance,
    fov,
  }
  return camera
}

/** Temporary instance slots retain original indexes: dye uniforms reference the
 * source batch's per-instance texture. Compacting the subset would miscolour it.
 * Geometry/material are borrowed; only instance buffers/helpers are owned here.
 */
export function buildAnalysisCaptureGroup(
  layer: Pick<FurnitureLayer, 'getInstance'>,
  snapshot: AnalysisRenderSnapshot,
  request: AnalysisViewRequest
) {
  const group = new Group()
  const meshes = new Map<InstancedMesh, InstancedMesh>()
  const owned: { dispose(): void }[] = []
  const bounds = new Box3()
  const framingPoints = new Map<string, Vector3[]>()
  const renderedItemIds: string[] = [],
    missingItemIds: string[] = []
  const wanted = new Set(request.itemIds)
  const zero = new Matrix4().makeScale(0, 0, 0)
  let pathGeometry: BoxGeometry | undefined, pathMaterial: MeshBasicMaterial | undefined
  try {
    for (const item of snapshot.items) {
      if (!wanted.has(item.itemId)) continue
      let rendered = false
      let corners: Vector3[] | undefined
      if (item.points && item.points.length > 1) {
        if (!pathGeometry) {
          pathGeometry = new BoxGeometry(1, 1, 1)
          owned.push(pathGeometry)
        }
        if (!pathMaterial) {
          pathMaterial = new MeshBasicMaterial({ color: request.color ?? '#a7b9cf' })
          owned.push(pathMaterial)
        }
        rendered = appendSlidePathSegments(group, item.points, pathGeometry, pathMaterial)
      } else if (item.worldMatrix) {
        const source = layer.getInstance(item.itemId)
        if (source && source.index >= 0 && source.index < source.mesh.count) {
          let mesh = meshes.get(source.mesh)
          if (!mesh) {
            source.mesh.updateWorldMatrix(true, false)
            mesh = new InstancedMesh(source.mesh.geometry, source.mesh.material, source.mesh.count)
            owned.push(mesh)
            mesh.matrixAutoUpdate = false
            mesh.matrix.copy(source.mesh.matrixWorld)
            mesh.frustumCulled = false
            mesh.renderOrder = source.mesh.renderOrder
            mesh.castShadow = source.mesh.castShadow
            mesh.receiveShadow = source.mesh.receiveShadow
            // Keep the layer's per-slot cutouts: default depth treats foliage cards as solid.
            mesh.customDepthMaterial = source.mesh.customDepthMaterial
            mesh.customDistanceMaterial = source.mesh.customDistanceMaterial
            mesh.onBeforeShadow = source.mesh.onBeforeShadow
            for (let i = 0; i < source.mesh.count; i++) {
              mesh.setMatrixAt(i, zero)
              mesh.setColorAt(i, new Color(1, 1, 1))
            }
            meshes.set(source.mesh, mesh)
            group.add(mesh)
          }
          if (request.color) mesh.setColorAt(source.index, new Color(request.color))
          mesh.setMatrixAt(
            source.index,
            new Matrix4()
              .copy(mesh.matrix)
              .invert()
              .multiply(new Matrix4().fromArray(item.worldMatrix))
          )
          mesh.instanceMatrix.needsUpdate = true
          // Use the loaded geometry's local box and the exact display matrix;
          // a rotated world AABB adds another layer of empty space.
          if (source.mesh.geometry.boundingBox)
            corners = captureBoxCorners(
              source.mesh.geometry.boundingBox,
              new Matrix4().fromArray(item.worldMatrix)
            )
          rendered = true
        }
      }
      if (!rendered || !item.bounds) {
        missingItemIds.push(item.itemId)
        continue
      }
      renderedItemIds.push(item.itemId)
      const box = new Box3(
        new Vector3(item.bounds.min.x, item.bounds.min.y, item.bounds.min.z),
        new Vector3(item.bounds.max.x, item.bounds.max.y, item.bounds.max.z)
      )
      bounds.union(box)
      framingPoints.set(item.itemId, corners ?? captureBoxCorners(box))
    }
    return {
      group,
      bounds,
      framingPoints,
      renderedItemIds,
      missingItemIds,
      dispose() {
        for (const resource of owned) resource.dispose()
      },
    }
  } catch (error) {
    for (const resource of owned) resource.dispose()
    throw error
  }
}

/** A synchronous draw/readback lease on the existing scene/context. Native
 * materials require that exact scene identity. Restore the scene children and
 * framebuffer in finally, BEFORE any asynchronous PNG encoding can yield.
 */
export function readAnalysisPixels(
  renderer: WebGLRenderer,
  scene: Scene,
  camera: Camera,
  group: Group,
  beforeRender: (captureSun?: DirectionalLight) => void,
  size = { width: 1024, height: 1024 },
  environment?: Pick<SceneEnvironmentLease, 'roots' | 'clearColor' | 'shadows'>
) {
  const { width, height } = size
  // Three disables tone mapping/output transfer on ordinary render targets.
  // Keep HDR linear until the standard OutputPass applies the viewport curve
  // and sRGB transfer (including our existing home film uniforms).
  const hdr = new WebGLRenderTarget(width, height, {
    type: HalfFloatType,
    depthBuffer: true,
    resolveDepthBuffer: false, // OutputPass only reads the resolved color.
  })
  const target = new WebGLRenderTarget(width, height, { depthBuffer: false })
  const output = new OutputPass()
  Object.assign(output.uniforms, homeOutputUniforms(renderer))
  const state = {
    target: renderer.getRenderTarget(),
    face: renderer.getActiveCubeFace(),
    level: renderer.getActiveMipmapLevel(),
    viewport: renderer.getViewport(new Vector4()),
    scissor: renderer.getScissor(new Vector4()),
    scissorTest: renderer.getScissorTest(),
    clear: renderer.getClearColor(new Color()),
    alpha: renderer.getClearAlpha(),
    autoClear: renderer.autoClear,
    xr: renderer.xr.enabled,
    shadows: renderer.shadowMap.enabled,
    shadowAuto: renderer.shadowMap.autoUpdate,
    shadowNeeds: renderer.shadowMap.needsUpdate,
    checkShaderErrors: renderer.debug.checkShaderErrors,
    onShaderError: renderer.debug.onShaderError,
    children: scene.children,
    background: scene.background,
    fog: scene.fog,
    override: scene.overrideMaterial,
  }
  const pixels = new Uint8Array(width * height * 4)
  const lights: Light[] = []
  let captureSun: DirectionalLight | undefined
  let shaderError: SceneAnalysisError | null = null
  try {
    // Three normally logs failed programs and continues drawing. A tool must
    // reject instead of publishing an apparently successful blank PNG.
    renderer.debug.checkShaderErrors = true
    renderer.debug.onShaderError = (gl, program, vertexShader, fragmentShader) => {
      const log = [
        gl.getProgramInfoLog(program),
        gl.getShaderInfoLog(vertexShader),
        gl.getShaderInfoLog(fragmentShader),
      ]
        .filter(Boolean)
        .join('\n')
      shaderError = new SceneAnalysisError(
        'unavailable',
        `Scene capture shader compilation failed:\n${log}`
      )
      state.onShaderError?.(gl, program, vertexShader, fragmentShader)
    }
    scene.updateMatrixWorld(true)
    // Clone lights so the capture cannot overwrite the live shadow maps.
    scene.traverseVisible((object) => {
      if (!(object instanceof Light)) return
      const light = object.clone() as Light
      light.matrixAutoUpdate = false
      light.matrix.copy(object.matrixWorld)
      lights.push(light)
      light.castShadow = Boolean(environment?.shadows && object.castShadow)
      if (object instanceof DirectionalLight && light instanceof DirectionalLight) {
        if (object.name === 'editor-environment-sun') {
          captureSun = light
          light.matrixAutoUpdate = true
          light.position.setFromMatrixPosition(object.matrixWorld)
        }
        const position = object.target.getWorldPosition(new Vector3())
        light.target = new Object3D()
        light.target.position.copy(position)
        group.add(light.target)
      }
      group.add(light)
    })
    const clearHex = environment?.clearColor ?? state.clear
    group.matrixAutoUpdate = false
    group.matrix.copy(scene.matrixWorld).invert()
    group.parent = scene
    scene.children = [group, ...(environment?.roots ?? [])]
    scene.background = state.background ?? new Color(clearHex)
    scene.overrideMaterial = null
    renderer.xr.enabled = false
    renderer.autoClear = true
    renderer.setRenderTarget(hdr)
    renderer.setScissorTest(false)
    renderer.setClearColor(clearHex, 1)
    beforeRender(captureSun)
    renderer.shadowMap.enabled = Boolean(environment?.shadows)
    renderer.shadowMap.needsUpdate = renderer.shadowMap.enabled
    renderer.render(scene, camera)
    // Let Three finish its render-stack cleanup before rejecting a failed draw.
    if (shaderError) throw shaderError
    output.render(renderer, target, hdr, 0, false)
    if (shaderError) throw shaderError
    renderer.readRenderTargetPixels(target, 0, 0, width, height, pixels)
    return pixels
  } finally {
    scene.children = state.children
    for (const light of lights) light.dispose()
    scene.background = state.background
    scene.fog = state.fog
    scene.overrideMaterial = state.override
    group.parent = null
    renderer.xr.enabled = state.xr
    renderer.shadowMap.enabled = state.shadows
    renderer.shadowMap.autoUpdate = state.shadowAuto
    renderer.shadowMap.needsUpdate = state.shadowNeeds
    renderer.autoClear = state.autoClear
    renderer.debug.checkShaderErrors = state.checkShaderErrors
    renderer.debug.onShaderError = state.onShaderError
    renderer.setRenderTarget(state.target, state.face, state.level)
    renderer.setViewport(state.viewport)
    renderer.setScissor(state.scissor)
    renderer.setScissorTest(state.scissorTest)
    renderer.setClearColor(state.clear, state.alpha)
    target.dispose()
    hdr.dispose()
    output.dispose()
  }
}

function viewportCameraDetails(camera: Camera): ViewportCameraInfo {
  camera.updateMatrixWorld(true)
  const forward = camera.getWorldDirection(new Vector3())
  const elevation = (Math.asin(Math.max(-1, Math.min(1, -forward.z))) * 180) / Math.PI
  const azimuth =
    Math.hypot(forward.x, forward.y) < 1e-8
      ? 0
      : ((Math.atan2(-forward.y, -forward.x) * 180) / Math.PI + 360) % 360
  return {
    projection: 'fov' in camera ? 'perspective' : 'orthographic',
    position: { x: camera.position.x, y: camera.position.y, z: camera.position.z },
    forward: { x: forward.x, y: forward.y, z: forward.z },
    azimuth,
    elevation,
    ...('fov' in camera && typeof camera.fov === 'number' ? { fov: camera.fov } : {}),
    viewMatrix: camera.matrixWorldInverse.toArray(),
    projectionMatrix: camera.projectionMatrix.toArray(),
  }
}

export interface SceneCaptureWebGpuOptions {
  isActive: () => boolean
  renderFrame: (camera: Camera) => void
  captureCanvas: () => Promise<HTMLCanvasElement | null>
  renderOffscreenFrame?: (
    request: WebGpuOffscreenRenderRequest
  ) => Promise<WebGpuOffscreenRenderResult | null>
  releaseOffscreenResources?: () => void
  /** Temporarily hide 3D world roots so the WebGL pass renders overlays only. */
  withOverlayPass?: <T>(draw: () => T) => T
  /** Optional check to skip the WebGL overlay pass when overlays are hidden. */
  hasOverlay?: () => boolean
  /** Mark the live WebGL overlay canvas dirty after a fallback full-scene draw. */
  markOverlayDirty?: () => void
}

export function createSceneCapture(options: {
  acquireCaptureMounds?: ReturnType<typeof useHomeGrass>['acquireCaptureMounds']
  acquireEnvironment: (
    worldBuild: boolean,
    task: AnalysisImageTask,
    todMinute?: number
  ) => Promise<SceneEnvironmentLease>
  renderer: WebGLRenderer
  scene: Scene
  getLayer: () => FurnitureLayer | null
  getRenderContext?: () => RenderContext | null
  getActiveSchemeId?: () => string | null
  offscreenPool?: OffscreenSchemePool
  isReady: () => boolean
  withCamera: <T>(camera: Camera, draw: () => T) => T
  beforeRender: (captureSun?: DirectionalLight) => void
  invalidate: () => void
  getRevision: () => number
  offscreenRevision?: () => number
  getViewportCamera?: () => Camera | null
  isViewportReady?: () => boolean
  waitUntilViewportReady?: (signal: AbortSignal, budget?: CaptureWaitBudget) => Promise<void>
  waitUntilReady?: (signal: AbortSignal, budget?: CaptureWaitBudget) => Promise<void>
  webgpu?: SceneCaptureWebGpuOptions
}): AnalysisCaptureProvider & { dispose(): void } {
  let disposed = false
  let queue = Promise.resolve()

  const hasPinia = () => Boolean(getActivePinia())
  const grassScratchItem = {
    internalId: '',
    gameId: 0,
    instanceId: 0,
    x: 0,
    y: 0,
    z: 0,
    rotation: { x: 0, y: 0, z: 0 },
    groupId: 0,
    extra: { Scale: { X: 1, Y: 1, Z: 1 }, AttachID: 0 },
  }
  const defaultGetGrassItemInfo = (gameId: number): GrassFlattenItemInfo | null => {
    if (!hasPinia()) return null
    const gameDataStore = useGameDataStore()
    const furniture = gameDataStore.getFurniture(gameId)
    if (!furniture) return null
    const size = resolveFurnitureSize(gameId, furniture.size)
    grassScratchItem.gameId = gameId
    const display = resolveDisplayGeometryInfo(grassScratchItem, {
      currentMode: 'model',
      getFurnitureSize: () => size,
      getModelConfig: (id) => gameDataStore.getFurnitureModelConfig(id),
      getModelBoundingBox: (id) => pool.getModelBounds(id),
    })
    return {
      size,
      categoryId: furniture.categoryId,
      compensationSizes: { sizeX: display.sizeX, sizeY: display.sizeY },
    }
  }
  const ownedPool = options.offscreenPool
    ? null
    : createOffscreenSchemePool({
        getForegroundLayer: () => options.getLayer(),
        getRenderContext: options.getRenderContext,
        getWebGpuBridge: () => options.webgpu ?? null,
        getPoolLimit: () => (hasPinia() ? useSettingsStore().settings.aiOffscreenPoolLimit : 2),
        getOpenSchemeIds: () => (hasPinia() ? useEditorStore().schemes.map((s) => s.id) : []),
        getTiers: () => {
          if (!hasPinia()) return { model: 'full', material: 'full' }
          const settings = useSettingsStore().settings
          return {
            model: settings.modelAssetProfile,
            material: settings.materialAssetProfile,
          }
        },
        getShadingQuality: () =>
          hasPinia() ? useSettingsStore().settings.renderQuality : 'original',
        getFurnitureSize: (gameId) =>
          hasPinia() ? useGameDataStore().getFurnitureSize(gameId) : null,
        getFurnitureModelConfig: (gameId) =>
          hasPinia() ? useGameDataStore().getFurnitureModelConfig(gameId) : null,
        getGrassItemInfo: defaultGetGrassItemInfo,
        frameCamera: (corners, settings, aspect, visibleBounds) =>
          frameAnalysisCamera(corners, settings, aspect, visibleBounds),
      })
  const pool = options.offscreenPool ?? ownedPool!

  function isBackgroundSchemeRequest(request: AnalysisViewRequest): boolean {
    if (!request.schemeId) return false
    const activeId =
      options.getActiveSchemeId?.() ?? (hasPinia() ? useEditorStore().activeSchemeId : null)
    return activeId !== null && request.schemeId !== activeId
  }

  async function captureImage(
    snapshot: AnalysisRenderSnapshot,
    request: AnalysisViewRequest,
    task: AnalysisImageTask,
    environment: SceneEnvironmentLease
  ) {
    assertImageTask(task)
    if (disposed) throw new SceneAnalysisError('cancelled', 'Viewport capture owner was disposed')
    const width = request.width ?? 1024
    const height = request.height ?? 1024

    if (options.webgpu?.isActive() && options.webgpu.renderOffscreenFrame && request.schemeItems) {
      const needsForegroundReady = !isBackgroundSchemeRequest(request)
      if (
        (!options.getLayer() || (needsForegroundReady && !options.isReady())) &&
        options.waitUntilReady
      ) {
        await options.waitUntilReady(task.signal, task.waitBudget)
        assertImageTask(task)
        if (disposed)
          throw new SceneAnalysisError('cancelled', 'Viewport capture owner was disposed')
      }
      const webgpuResult = await pool.renderWebGpuOffscreen(snapshot, request, task, environment)
      assertImageTask(task)
      if (!webgpuResult) throw new SceneAnalysisError('unavailable', 'WebGPU scene capture failed')
      return webgpuResult
    }

    if (options.renderer.getContext().isContextLost()) {
      throw new SceneAnalysisError(
        'unavailable',
        '3D viewport is not ready; wait for loading and end dragging before capturing'
      )
    }
    if ((!options.getLayer() || !options.isReady()) && options.waitUntilReady) {
      await options.waitUntilReady(task.signal, task.waitBudget)
      assertImageTask(task)
      if (disposed) throw new SceneAnalysisError('cancelled', 'Viewport capture owner was disposed')
    }
    const foregroundLayer = options.getLayer()
    if (!foregroundLayer || !options.isReady()) {
      throw new SceneAnalysisError(
        'unavailable',
        '3D viewport is not ready; wait for loading and end dragging before capturing'
      )
    }
    if (
      !options.renderer.extensions.has('EXT_color_buffer_float') &&
      !options.renderer.extensions.has('EXT_color_buffer_half_float')
    ) {
      throw new SceneAnalysisError(
        'unavailable',
        'This GPU does not support the HDR capture target'
      )
    }
    const size = sceneSampleSize(width, height, environment.antiAliasing)
    const gpuLimit = options.renderer.capabilities?.maxTextureSize
    if (gpuLimit && (size.width > gpuLimit || size.height > gpuLimit))
      throw new SceneAnalysisError(
        'unavailable',
        `Requested ${size.width}×${size.height} capture exceeds this GPU's ${gpuLimit}px texture limit`
      )

    let renderLayer: Pick<FurnitureLayer, 'getInstance'> = foregroundLayer
    let releaseGrass: (() => void) | undefined
    let releaseLayer: (() => void) | null = null
    let capture: ReturnType<typeof buildAnalysisCaptureGroup> | null = null
    let rendered: Set<string>
    let pixels: Uint8Array
    let camera: PerspectiveCamera
    try {
      if (request.schemeId && request.schemeItems) {
        const wanted = new Set(request.itemIds)
        const panelItems = request.schemeItems.filter((item) => wanted.has(item.internalId))
        const acquired = await pool.acquireSyncedLayer(request.schemeId, panelItems, task.signal)
        releaseLayer = acquired.release
        assertImageTask(task)
        acquired.layer.setLampStateOverride?.(environment.lampMode)
        acquired.layer.flush?.()
        renderLayer = acquired.layer
        if (environment.grassEnabled && options.acquireCaptureMounds) {
          const grass = await options.acquireCaptureMounds(panelItems, task.signal)
          releaseGrass = grass?.release
          assertImageTask(task)
          if (grass) environment.roots.push(grass.root)
        }
      }

      capture = buildAnalysisCaptureGroup(renderLayer, snapshot, request)
      rendered = new Set(capture.renderedItemIds)

      if (capture.bounds.isEmpty())
        throw new SceneAnalysisError(
          'unavailable',
          'No captured models available; switch to model mode, wait for loading, then start a new snapshot'
        )
      const focus = request.focusItemIds ? new Set(request.focusItemIds) : null
      const focusPoints = [...capture.framingPoints].flatMap(([id, points]) =>
        !focus || focus.has(id) ? points : []
      )
      if (!focusPoints.length)
        throw new SceneAnalysisError('invalid_input', 'Focus has no available bounds')
      const clipBounds = environment.bounds
        ? capture.bounds.clone().union(environment.bounds)
        : capture.bounds
      camera = frameAnalysisCamera(focusPoints, request.camera, width / height, clipBounds)
      const draw = () =>
        options.withCamera(camera, () =>
          readAnalysisPixels(
            options.renderer,
            options.scene,
            camera,
            capture!.group,
            options.beforeRender,
            size,
            environment
          )
        )
      pixels = environment.override ? environment.override.drawWebGl(draw) : draw()
    } finally {
      capture?.dispose()
      releaseGrass?.()
      releaseLayer?.()
      options.invalidate()
    }
    assertImageTask(task)
    const { canvas, context } = resolveScenePixels(pixels, size, width, height, true)
    if (request.labels) {
      drawSnapshotLabels(context, snapshot, request.labels, rendered, camera, width, height)
    }
    const blob = await canvasImage(canvas)
    assertImageTask(task)
    if (disposed) throw new SceneAnalysisError('cancelled', 'Viewport capture owner was disposed')
    return {
      blob,
      width,
      height,
      details: {
        camera: {
          ...camera.userData.analysis,
          projection: 'perspective',
          position: camera.position.toArray(),
          near: camera.near,
          far: camera.far,
        },
        itemIds: request.itemIds,
        renderedItemIds: capture.renderedItemIds,
        missingItemIds: capture.missingItemIds,
        backend: 'webgl2',
        slidePaths: 'schematic',
      },
    }
  }
  const captureViewport: NonNullable<AnalysisCaptureProvider['captureViewport']> = async (task) => {
    assertImageTask(task)
    if (disposed) throw new SceneAnalysisError('cancelled', 'Viewport capture owner was disposed')
    if (options.renderer.getContext().isContextLost())
      throw new SceneAnalysisError(
        'unavailable',
        '3D viewport is not ready; wait for loading and end dragging before capturing'
      )
    const viewportReady = options.isViewportReady ?? options.isReady
    if (!viewportReady() && options.waitUntilViewportReady) {
      await options.waitUntilViewportReady(task.signal, task.waitBudget)
      assertImageTask(task)
      if (disposed) throw new SceneAnalysisError('cancelled', 'Viewport capture owner was disposed')
    }
    if (!viewportReady())
      throw new SceneAnalysisError(
        'unavailable',
        '3D viewport is not ready; wait for loading and end dragging before capturing'
      )
    const sourceCamera = options.getViewportCamera?.()
    if (!sourceCamera)
      throw new SceneAnalysisError('unavailable', 'The active model viewport camera is unavailable')
    const source = options.renderer.domElement
    const sourceWidth = source.width,
      sourceHeight = source.height
    const webgpu = options.webgpu
    const webgpuActive = Boolean(webgpu?.isActive())
    if (!webgpuActive && (!sourceWidth || !sourceHeight))
      throw new SceneAnalysisError('unavailable', 'The model viewport has no drawable pixels')
    sourceCamera.updateMatrixWorld(true)
    const camera = typeof sourceCamera.clone === 'function' ? sourceCamera.clone() : sourceCamera
    if (camera !== sourceCamera) {
      sourceCamera.matrixWorld.decompose(camera.position, camera.quaternion, camera.scale)
      camera.matrixWorld.copy(sourceCamera.matrixWorld)
      camera.matrixWorldInverse.copy(sourceCamera.matrixWorldInverse)
      camera.projectionMatrix.copy(sourceCamera.projectionMatrix)
      camera.projectionMatrixInverse.copy(sourceCamera.projectionMatrixInverse)
    }

    let webgpuCanvas: HTMLCanvasElement | null = null
    if (webgpuActive && webgpu) {
      options.withCamera(camera, () => {
        options.beforeRender()
        webgpu.renderFrame(camera)
      })
      webgpuCanvas = await webgpu.captureCanvas()
      assertImageTask(task)
      if (disposed) throw new SceneAnalysisError('cancelled', 'Viewport capture owner was disposed')
    }

    const useWebGpuBase = Boolean(webgpuCanvas && webgpuCanvas.width > 0 && webgpuCanvas.height > 0)
    const baseWidth = useWebGpuBase ? sourceWidth || webgpuCanvas!.width : sourceWidth
    const baseHeight = useWebGpuBase ? sourceHeight || webgpuCanvas!.height : sourceHeight
    if (!baseWidth || !baseHeight)
      throw new SceneAnalysisError('unavailable', 'The model viewport has no drawable pixels')

    const scale = Math.min(1, maxViewportCaptureSize / Math.max(baseWidth, baseHeight))
    const width = Math.max(1, Math.round(baseWidth * scale))
    const height = Math.max(1, Math.round(baseHeight * scale))
    const { canvas, context } = createAnalysisCanvas(width, height)

    if (useWebGpuBase && webgpuCanvas) {
      context.drawImage(webgpuCanvas, 0, 0, width, height)
    }

    const shouldDrawWebGl =
      !useWebGpuBase || ((webgpu?.hasOverlay?.() ?? true) && sourceWidth > 0 && sourceHeight > 0)
    if (shouldDrawWebGl) {
      const state = {
        target: options.renderer.getRenderTarget(),
        face: options.renderer.getActiveCubeFace(),
        level: options.renderer.getActiveMipmapLevel(),
        viewport: options.renderer.getViewport(new Vector4()),
        scissor: options.renderer.getScissor(new Vector4()),
        scissorTest: options.renderer.getScissorTest(),
        clear: options.renderer.getClearColor(new Color()),
        alpha: options.renderer.getClearAlpha(),
        autoClear: options.renderer.autoClear,
        shadows: options.renderer.shadowMap?.enabled,
      }
      const pixelRatio = options.renderer.getPixelRatio?.() || 1
      try {
        options.renderer.setRenderTarget(null)
        // Three.js scales setViewport() by pixelRatio; pass logical CSS dimensions.
        options.renderer.setViewport(0, 0, sourceWidth / pixelRatio, sourceHeight / pixelRatio)
        options.renderer.setScissorTest(false)
        if (useWebGpuBase) {
          options.renderer.setClearColor(0x000000, 0)
          options.renderer.autoClear = true
          if (options.renderer.shadowMap) options.renderer.shadowMap.enabled = false
          options.withCamera(camera, () => {
            const drawOverlay = () => options.renderer.render(options.scene, camera)
            if (webgpu?.withOverlayPass) webgpu.withOverlayPass(drawOverlay)
            else drawOverlay()
          })
        } else {
          if (webgpuActive && state.alpha === 0) {
            options.renderer.setClearColor(state.clear, 1)
          }
          options.withCamera(camera, () => {
            options.beforeRender()
            options.renderer.render(options.scene, camera)
          })
        }
        assertImageTask(task)
        context.drawImage(source, 0, 0, width, height)
      } finally {
        options.renderer.setRenderTarget(state.target, state.face, state.level)
        options.renderer.setViewport(state.viewport)
        options.renderer.setScissor(state.scissor)
        options.renderer.setScissorTest(state.scissorTest)
        options.renderer.setClearColor(state.clear, state.alpha)
        options.renderer.autoClear = state.autoClear
        if (options.renderer.shadowMap && state.shadows !== undefined) {
          options.renderer.shadowMap.enabled = state.shadows
        }
        if (webgpuActive && !useWebGpuBase) {
          options.renderer.setRenderTarget(null)
          options.renderer.setClearColor(0x000000, 0)
          options.renderer.clear?.()
          options.renderer.setClearColor(state.clear, state.alpha)
          options.renderer.setRenderTarget(state.target, state.face, state.level)
          webgpu?.markOverlayDirty?.()
        }
        options.invalidate()
      }
    } else {
      options.invalidate()
    }

    const blob = await canvasImage(canvas, 'image/webp')
    assertImageTask(task)
    if (disposed) throw new SceneAnalysisError('cancelled', 'Viewport capture owner was disposed')
    return {
      blob,
      width,
      height,
      details: {
        viewport: { width, height },
        camera: viewportCameraDetails(camera),
      },
    }
  }
  return {
    revision: options.getRevision,
    offscreenRevision: options.offscreenRevision,
    getCamera() {
      if (disposed) return null
      const camera = options.getViewportCamera?.()
      return camera ? viewportCameraDetails(camera) : null
    },
    getModelBounds(gameId: number) {
      if (disposed) return null
      return pool.getModelBounds(gameId)
    },
    async ensureModelBounds(assetIds: readonly number[], signal: AbortSignal, schemeId?: string) {
      if (signal.aborted) throw new SceneAnalysisError('cancelled', 'Image request was cancelled')
      if (disposed) throw new SceneAnalysisError('cancelled', 'Viewport capture owner was disposed')
      await pool.ensureModelBounds(assetIds, signal, schemeId)
      if (signal.aborted) throw new SceneAnalysisError('cancelled', 'Image request was cancelled')
      if (disposed) throw new SceneAnalysisError('cancelled', 'Viewport capture owner was disposed')
    },
    async waitUntilReady(mode, signal, budget) {
      if (signal.aborted) throw new SceneAnalysisError('cancelled', 'Image request was cancelled')
      if (disposed) throw new SceneAnalysisError('cancelled', 'Viewport capture owner was disposed')
      if (options.renderer.getContext().isContextLost()) {
        throw new SceneAnalysisError(
          'unavailable',
          '3D viewport is not ready; wait for loading and end dragging before capturing'
        )
      }
      if (mode === 'scene') {
        const hasOffscreenWebGpu =
          Boolean(options.webgpu?.isActive()) &&
          typeof options.webgpu?.renderOffscreenFrame === 'function' &&
          Boolean(options.getLayer())
        if (
          !hasOffscreenWebGpu &&
          (!options.getLayer() || !options.isReady()) &&
          options.waitUntilReady
        )
          await options.waitUntilReady(signal, budget)
      } else {
        const viewportReady = options.isViewportReady ?? options.isReady
        if (!viewportReady() && options.waitUntilViewportReady)
          await options.waitUntilViewportReady(signal, budget)
      }
      if (signal.aborted) throw new SceneAnalysisError('cancelled', 'Image request was cancelled')
      if (disposed) throw new SceneAnalysisError('cancelled', 'Viewport capture owner was disposed')
    },
    render(snapshot, request, task) {
      // Serialize encoding as well as draws to bound transient framebuffer memory.
      const result = queue.then(async () => {
        assertImageTask(task)
        if (disposed)
          throw new SceneAnalysisError('cancelled', 'Viewport capture owner was disposed')
        const environment = await options.acquireEnvironment(
          Boolean(request.worldBuild),
          task,
          request.todMinute
        )
        try {
          const image = await captureImage(snapshot, request, task, environment)
          return {
            ...image,
            details: {
              ...image.details,
              environment: {
                lightingMode: environment.lightingMode,
                todMinute: environment.todMinute,
                shadows: environment.shadows,
                furnitureLighting: environment.localLightingTier,
              },
            },
          }
        } finally {
          environment.release()
        }
      })
      queue = result.then(
        () => {},
        () => {}
      )
      return result
    },
    captureViewport(task) {
      // The current canvas and its camera are shared with the live editor; serialize
      // the draw/readback with framed captures to avoid interleaving renderer state.
      const result = queue.then(() => captureViewport(task))
      queue = result.then(
        () => {},
        () => {}
      )
      return result
    },
    dispose() {
      disposed = true
      ownedPool?.dispose()
    },
  }
}
