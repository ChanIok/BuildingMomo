import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Color,
  DataTexture,
  DoubleSide,
  Group,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  RepeatWrapping,
  RGBAFormat,
  SRGBColorSpace,
  Vector3,
  type Camera,
  type ColorRepresentation,
  type Object3D,
  type OrthographicCamera,
  type PerspectiveCamera,
} from 'three'

export interface DualCanvasSceneRoots {
  terrainEnabled: boolean
  terrainError: unknown
  terrainObject: Object3D | null
  terrainDecorObjects: readonly Object3D[]
  grassObject: Object3D | null
  skyRoot: Object3D | null
  furnitureRoot: Object3D | null
  /** Model-mode fallback InstancedMesh (unloaded or missing-model boxes) synced natively on WebGPU. */
  modelFallbackMesh?: Object3D | null
  /** Flat 2D background map plane shown when 3D terrain is disabled or errored. */
  backgroundMesh?: Object3D | null
  /** World-space origin marker mesh/group at (0, 0, 0). */
  originMarkerRoot?: Object3D | null
  /** WebGL2 AxesHelper (LineSegments) hidden during the WebGL2 overlay pass. */
  webglAxesHelper?: Object3D | null
  /** WebGL2 custom ShaderMaterial ground grid hidden during the WebGL2 overlay pass. */
  webglGridRoot?: Object3D | null
  /** Whether the ground grid is mounted and visible for the current scheme/settings. */
  gridEnabled?: boolean
  /** WebGPU-compatible mesh replacement for the ground grid (visible only during WebGPU draw). */
  webgpuGridRoot?: Object3D | null
  /** WebGPU-compatible mesh replacement for the world axes (visible only during WebGPU draw). */
  webgpuAxesRoot?: Object3D | null
}

function isWebGpuAxesEnabled(input: DualCanvasSceneRoots): boolean {
  if (!input.webgpuAxesRoot) return false
  if (input.webglAxesHelper && !input.webglAxesHelper.visible) return false
  return true
}

function isModelFallbackActive(mesh: Object3D | null | undefined): mesh is Object3D {
  if (!mesh || !mesh.visible) return false
  const count = (mesh as { count?: number }).count
  return count === undefined || count > 0
}

export function collectEnvironmentRoots(
  input: Pick<
    DualCanvasSceneRoots,
    | 'terrainEnabled'
    | 'terrainError'
    | 'terrainObject'
    | 'terrainDecorObjects'
    | 'grassObject'
    | 'skyRoot'
    | 'backgroundMesh'
  >
): Object3D[] {
  const roots: Object3D[] = []
  if (input.terrainEnabled && input.terrainObject) roots.push(input.terrainObject)
  if (input.terrainEnabled && !input.terrainError) {
    for (const decor of input.terrainDecorObjects) roots.push(decor)
  }
  if (input.grassObject) roots.push(input.grassObject)
  if (input.skyRoot && input.skyRoot.visible) roots.push(input.skyRoot)
  if (input.backgroundMesh && input.backgroundMesh.visible) roots.push(input.backgroundMesh)
  return roots
}

export function collectWebGpuSyncRoots(input: DualCanvasSceneRoots): Object3D[] {
  const roots = collectEnvironmentRoots(input)
  if (isModelFallbackActive(input.modelFallbackMesh)) roots.push(input.modelFallbackMesh)
  if (input.originMarkerRoot && input.originMarkerRoot.visible) roots.push(input.originMarkerRoot)
  if (isWebGpuAxesEnabled(input)) roots.push(input.webgpuAxesRoot!)
  if (input.gridEnabled && input.webgpuGridRoot) roots.push(input.webgpuGridRoot)
  return roots
}

/** WebGPU-only helper replacements kept hidden at rest and revealed strictly around WebGPU renderFrame. */
export function collectWebGpuHelperRoots(input: DualCanvasSceneRoots): Object3D[] {
  const roots: Object3D[] = []
  if (isWebGpuAxesEnabled(input)) roots.push(input.webgpuAxesRoot!)
  if (input.gridEnabled && input.webgpuGridRoot) roots.push(input.webgpuGridRoot)
  return roots
}

/** 3D world roots and depth-tested helpers temporarily hidden from Three's WebGL overlay pass while WebGPU is active. */
export function collectWebGlHiddenRoots(input: DualCanvasSceneRoots): Object3D[] {
  const roots = collectWebGpuSyncRoots(input)
  if (input.webgpuAxesRoot && !roots.includes(input.webgpuAxesRoot)) {
    roots.push(input.webgpuAxesRoot)
  }
  if (input.modelFallbackMesh && !roots.includes(input.modelFallbackMesh)) {
    roots.push(input.modelFallbackMesh)
  }
  if (input.furnitureRoot) roots.push(input.furnitureRoot)
  if (input.webglAxesHelper) roots.push(input.webglAxesHelper)
  if (input.webglGridRoot) roots.push(input.webglGridRoot)
  return roots
}

/** Hide currently visible 3D world roots for a single WebGL overlay draw and restore them in finally. */
export function withWebGlWorldHidden<T>(roots: readonly Object3D[], draw: () => T): T {
  const hidden: Object3D[] = []
  for (const root of roots) {
    if (!root.visible) continue
    root.visible = false
    hidden.push(root)
  }
  try {
    return draw()
  } finally {
    for (const root of hidden) root.visible = true
  }
}

/** Temporarily reveal WebGPU-only helper meshes for a single WebGPU frame and restore them in finally. */
export function withWebGpuHelpersVisible<T>(roots: readonly Object3D[], draw: () => T): T {
  const revealed: Object3D[] = []
  for (const root of roots) {
    if (root.visible) continue
    root.visible = true
    revealed.push(root)
  }
  try {
    return draw()
  } finally {
    for (const root of revealed) root.visible = false
  }
}

const DEFAULT_GRID_TILE_RESOLUTION = 256
const DEFAULT_GRID_CELL_SIZE = 1000
const DEFAULT_GRID_OPACITY = 0.85

const WORLD_AXIS_COLORS = {
  x: 0xef4444,
  y: 0x84cc16,
  z: 0x3b82f6,
} as const

const MIN_AXIS_THICKNESS_CM = 1.5
const MAX_ORTHO_AXIS_THICKNESS_CM = 80
const MAX_PERSP_AXIS_THICKNESS_CM = 12
const AXIS_ORTHO_PIXEL_WIDTH = 1.5
const AXIS_PERSP_PIXEL_WIDTH = 1.0
const FLAT_GROUND_AXIS_DEPTH_CM = 0.25
const MAX_PERSP_GROUND_Z_THICKNESS_CM = 2.0
const COLLINEAR_AXIS_DOT_THRESHOLD = 0.998
const SIDE_ORTHO_Z_THRESHOLD = 0.15

function createGridTileTexture(size: number): DataTexture {
  const data = new Uint8Array(size * size * 4)
  for (let y = 0; y < size; y++) {
    const dy = Math.min(y, size - 1 - y)
    const ay = dy === 0 ? 255 : dy === 1 ? 140 : 0
    for (let x = 0; x < size; x++) {
      const dx = Math.min(x, size - 1 - x)
      const ax = dx === 0 ? 255 : dx === 1 ? 140 : 0
      const idx = (y * size + x) * 4
      // Pure white RGB across all pixels avoids dark mipmap fringes along alpha edges.
      data[idx] = 255
      data[idx + 1] = 255
      data[idx + 2] = 255
      data[idx + 3] = Math.max(ax, ay)
    }
  }

  const texture = new DataTexture(data, size, size, RGBAFormat)
  texture.wrapS = RepeatWrapping
  texture.wrapT = RepeatWrapping
  texture.colorSpace = SRGBColorSpace
  texture.generateMipmaps = true
  texture.needsUpdate = true
  return texture
}

export interface WebGpuGridHelperOptions {
  cellSize?: number
  color?: ColorRepresentation
  opacity?: number
  tileResolution?: number
}

export interface WebGpuGridHelper {
  readonly mesh: Mesh<BufferGeometry, MeshBasicMaterial>
  setSize(width: number, height: number): void
  setColor(color: ColorRepresentation): void
  dispose(): void
}

/**
 * Depth-tested ground grid mesh compatible with the WebGPU standard translucent pass.
 * Built directly in the local XZ plane to match LogDepthGrid's `position.xzy` transform.
 */
export function createWebGpuGridHelper(options: WebGpuGridHelperOptions = {}): WebGpuGridHelper {
  const cellSize = Math.max(options.cellSize ?? DEFAULT_GRID_CELL_SIZE, 1)
  const tileResolution = Math.max(options.tileResolution ?? DEFAULT_GRID_TILE_RESOLUTION, 16)
  const opacity = options.opacity ?? DEFAULT_GRID_OPACITY

  const positions = new Float32Array(12)
  const normals = new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0])
  const uvs = new Float32Array(8)

  const geometry = new BufferGeometry()
  const posAttr = new BufferAttribute(positions, 3)
  const normAttr = new BufferAttribute(normals, 3)
  const uvAttr = new BufferAttribute(uvs, 2)
  geometry.setAttribute('position', posAttr)
  geometry.setAttribute('normal', normAttr)
  geometry.setAttribute('uv', uvAttr)
  geometry.setIndex([0, 1, 2, 0, 2, 3])

  const texture = createGridTileTexture(tileResolution)
  const material = new MeshBasicMaterial({
    color: new Color(options.color ?? '#cccccc'),
    map: texture,
    transparent: true,
    opacity,
    side: DoubleSide,
    depthTest: true,
    depthWrite: false,
    toneMapped: false,
  })

  const mesh = new Mesh(geometry, material)
  mesh.name = 'webgpu-ground-grid'
  mesh.visible = false
  mesh.castShadow = false
  mesh.receiveShadow = false
  mesh.frustumCulled = false
  mesh.renderOrder = -1

  let currentWidth = -1
  let currentHeight = -1

  function setSize(width: number, height: number): void {
    const safeWidth = Number.isFinite(width) ? Math.max(width, 1) : 1
    const safeHeight = Number.isFinite(height) ? Math.max(height, 1) : 1
    if (safeWidth === currentWidth && safeHeight === currentHeight) return

    currentWidth = safeWidth
    currentHeight = safeHeight

    const hw = safeWidth * 0.5
    const hh = safeHeight * 0.5
    const hu = hw / cellSize
    const hv = hh / cellSize

    positions[0] = -hw
    positions[1] = 0
    positions[2] = -hh
    positions[3] = hw
    positions[4] = 0
    positions[5] = -hh
    positions[6] = hw
    positions[7] = 0
    positions[8] = hh
    positions[9] = -hw
    positions[10] = 0
    positions[11] = hh

    uvs[0] = -hu
    uvs[1] = -hv
    uvs[2] = hu
    uvs[3] = -hv
    uvs[4] = hu
    uvs[5] = hv
    uvs[6] = -hu
    uvs[7] = hv

    posAttr.needsUpdate = true
    uvAttr.needsUpdate = true
    geometry.computeBoundingBox()
    geometry.computeBoundingSphere()
  }

  function setColor(color: ColorRepresentation): void {
    material.color.set(color)
  }

  function dispose(): void {
    geometry.dispose()
    material.dispose()
    texture.dispose()
  }

  setSize(cellSize, cellSize)

  return {
    mesh,
    setSize,
    setColor,
    dispose,
  }
}

export interface WebGpuAxesHelper {
  readonly group: Group
  updateForCamera(camera: Camera, viewportWidth: number, viewportHeight: number): void
  dispose(): void
}

/**
 * Depth-tested world axes mesh replacement for WebGPU (WebGPU renders Mesh only, not LineSegments).
 * Keeps axis bars near 1.5px screen width and hides any axis collinear with the view ray.
 */
export function createWebGpuAxesHelper(length = 5000): WebGpuAxesHelper {
  const safeLength = Math.max(length, 1)

  const xGeo = new BoxGeometry(1, 1, 1)
  xGeo.translate(0.5, 0, 0)
  const yGeo = new BoxGeometry(1, 1, 1)
  yGeo.translate(0, 0.5, 0)
  const zGeo = new BoxGeometry(1, 1, 1)
  zGeo.translate(0, 0, 0.5)

  const xMat = new MeshBasicMaterial({
    color: WORLD_AXIS_COLORS.x,
    side: DoubleSide,
    toneMapped: false,
  })
  const yMat = new MeshBasicMaterial({
    color: WORLD_AXIS_COLORS.y,
    side: DoubleSide,
    toneMapped: false,
  })
  const zMat = new MeshBasicMaterial({
    color: WORLD_AXIS_COLORS.z,
    side: DoubleSide,
    toneMapped: false,
  })

  const xMesh = new Mesh(xGeo, xMat)
  const yMesh = new Mesh(yGeo, yMat)
  const zMesh = new Mesh(zGeo, zMat)
  xMesh.name = 'webgpu-axis-x'
  yMesh.name = 'webgpu-axis-y'
  zMesh.name = 'webgpu-axis-z'

  for (const axisMesh of [xMesh, yMesh, zMesh]) {
    axisMesh.castShadow = false
    axisMesh.receiveShadow = false
    axisMesh.frustumCulled = false
  }

  const group = new Group()
  group.name = 'webgpu-world-axes'
  group.visible = false
  group.add(xMesh, yMesh, zMesh)

  const scratchCamPos = new Vector3()
  const scratchLocalCamPos = new Vector3()
  const scratchRayDir = new Vector3()
  const scratchInvParent = new Matrix4()

  function updateForCamera(camera: Camera, viewportWidth: number, viewportHeight: number): void {
    const safeWidth = Math.max(viewportWidth, 1)
    const safeHeight = Math.max(viewportHeight, 1)
    const isOrtho = Boolean((camera as OrthographicCamera).isOrthographicCamera)

    scratchCamPos.setFromMatrixPosition(camera.matrixWorld)
    if (group.parent) {
      group.parent.updateWorldMatrix(true, false)
      scratchInvParent.copy(group.parent.matrixWorld).invert()
      scratchLocalCamPos.copy(scratchCamPos).applyMatrix4(scratchInvParent)
    } else {
      scratchLocalCamPos.copy(scratchCamPos)
    }

    if (isOrtho) {
      const ortho = camera as OrthographicCamera
      const zoom = Math.max(ortho.zoom || 1, 1e-4)
      const frustumHeight = Math.abs(ortho.top - ortho.bottom) / zoom
      const frustumWidth = Math.abs(ortho.right - ortho.left) / zoom
      const unitsPerPx = Math.max(frustumHeight / safeHeight, frustumWidth / safeWidth)
      const thickness = Math.min(
        Math.max(unitsPerPx * AXIS_ORTHO_PIXEL_WIDTH, MIN_AXIS_THICKNESS_CM),
        MAX_ORTHO_AXIS_THICKNESS_CM
      )

      camera.getWorldDirection(scratchRayDir)
      xMesh.visible = Math.abs(scratchRayDir.x) < COLLINEAR_AXIS_DOT_THRESHOLD
      yMesh.visible = Math.abs(scratchRayDir.y) < COLLINEAR_AXIS_DOT_THRESHOLD
      zMesh.visible = Math.abs(scratchRayDir.z) < COLLINEAR_AXIS_DOT_THRESHOLD

      if (Math.abs(scratchRayDir.z) < SIDE_ORTHO_Z_THRESHOLD) {
        xMesh.position.set(0, 0, 0)
        yMesh.position.set(0, 0, 0)
        zMesh.position.set(0, 0, 0)
        xMesh.scale.set(safeLength, FLAT_GROUND_AXIS_DEPTH_CM, thickness)
        yMesh.scale.set(FLAT_GROUND_AXIS_DEPTH_CM, safeLength, thickness)
        zMesh.scale.set(thickness, thickness, safeLength)
      } else {
        // Keep horizontal ground axes flush against Z = 0 so they do not protrude above terrain.
        const zOffset =
          scratchLocalCamPos.z >= 0
            ? -0.5 * FLAT_GROUND_AXIS_DEPTH_CM
            : 0.5 * FLAT_GROUND_AXIS_DEPTH_CM
        xMesh.position.set(0, 0, zOffset)
        yMesh.position.set(0, 0, zOffset)
        zMesh.position.set(0, 0, 0)
        xMesh.scale.set(safeLength, thickness, FLAT_GROUND_AXIS_DEPTH_CM)
        yMesh.scale.set(thickness, safeLength, FLAT_GROUND_AXIS_DEPTH_CM)
        zMesh.scale.set(thickness, thickness, safeLength)
      }
    } else {
      const persp = camera as PerspectiveCamera
      const zoom = Math.max(persp.zoom || 1, 1e-4)
      const fovRad = ((persp.fov || 50) * Math.PI) / 180
      const fovScale = (2 * Math.tan(fovRad * 0.5)) / (zoom * safeHeight)

      // Measure distance to the nearest point on each [0..safeLength] half-axis segment.
      const nearX = Math.min(Math.max(scratchLocalCamPos.x, 0), safeLength)
      const nearY = Math.min(Math.max(scratchLocalCamPos.y, 0), safeLength)
      const nearZ = Math.min(Math.max(scratchLocalCamPos.z, 0), safeLength)

      const distX = Math.max(
        Math.hypot(scratchLocalCamPos.x - nearX, scratchLocalCamPos.y, scratchLocalCamPos.z),
        100
      )
      const distY = Math.max(
        Math.hypot(scratchLocalCamPos.x, scratchLocalCamPos.y - nearY, scratchLocalCamPos.z),
        100
      )
      const distZ = Math.max(
        Math.hypot(scratchLocalCamPos.x, scratchLocalCamPos.y, scratchLocalCamPos.z - nearZ),
        100
      )

      const thickX = Math.min(
        Math.max(distX * fovScale * AXIS_PERSP_PIXEL_WIDTH, MIN_AXIS_THICKNESS_CM),
        MAX_PERSP_AXIS_THICKNESS_CM
      )
      const thickY = Math.min(
        Math.max(distY * fovScale * AXIS_PERSP_PIXEL_WIDTH, MIN_AXIS_THICKNESS_CM),
        MAX_PERSP_AXIS_THICKNESS_CM
      )
      const thickZ = Math.min(
        Math.max(distZ * fovScale * AXIS_PERSP_PIXEL_WIDTH, MIN_AXIS_THICKNESS_CM),
        MAX_PERSP_AXIS_THICKNESS_CM
      )

      if (scratchLocalCamPos.lengthSq() > 1e-4) {
        scratchRayDir.copy(scratchLocalCamPos).normalize()
      } else {
        camera.getWorldDirection(scratchRayDir)
      }

      xMesh.visible = Math.abs(scratchRayDir.x) < COLLINEAR_AXIS_DOT_THRESHOLD
      yMesh.visible = Math.abs(scratchRayDir.y) < COLLINEAR_AXIS_DOT_THRESHOLD
      zMesh.visible = Math.abs(scratchRayDir.z) < COLLINEAR_AXIS_DOT_THRESHOLD

      // Cap Z height and anchor top face flush at Z = 0 when viewing from above so distant axes
      // never stick up through undulating terrain as a solid bar on the horizon.
      const zThickX = Math.min(thickX, MAX_PERSP_GROUND_Z_THICKNESS_CM)
      const zThickY = Math.min(thickY, MAX_PERSP_GROUND_Z_THICKNESS_CM)
      const zSign = scratchLocalCamPos.z >= 0 ? -0.5 : 0.5

      xMesh.position.set(0, 0, zSign * zThickX)
      yMesh.position.set(0, 0, zSign * zThickY)
      zMesh.position.set(0, 0, 0)
      xMesh.scale.set(safeLength, thickX, zThickX)
      yMesh.scale.set(thickY, safeLength, zThickY)
      zMesh.scale.set(thickZ, thickZ, safeLength)
    }

    group.updateWorldMatrix(true, true)
  }

  function dispose(): void {
    xGeo.dispose()
    yGeo.dispose()
    zGeo.dispose()
    xMat.dispose()
    yMat.dispose()
    zMat.dispose()
  }

  return {
    group,
    updateForCamera,
    dispose,
  }
}

export type WebGlOverlayAction = 'render' | 'clear' | 'skip'

export interface WebGlOverlayFrameState {
  hasContent: boolean
  cameraMatrixWorld: Matrix4
  cameraProjection: Matrix4
  viewportWidth: number
  viewportHeight: number
  gizmoActive: boolean
  gizmoMounted: boolean
  gizmoDragging: boolean
  gizmoAxis: string | null
  gizmoMode: string
  gizmoSpace: string
  gizmoSize: number
  gizmoEnabled: boolean
  gizmoPivotMatrixWorld: Matrix4 | null
}

export interface WebGlOverlayDecision {
  action: WebGlOverlayAction
  runOutlinePass: boolean
}

export interface WebGlOverlayDirtyTracker {
  markDirty(): void
  markPainted(): void
  reset(): void
  evaluate(state: WebGlOverlayFrameState): WebGlOverlayDecision
  readonly hasPaintedContent: boolean
}

function matricesApproxEqual(a: Matrix4, b: Matrix4, eps = 1e-6): boolean {
  const ea = a.elements
  const eb = b.elements
  for (let i = 0; i < 16; i++) {
    if (Math.abs(ea[i]! - eb[i]!) > eps) return false
  }
  return true
}

/**
 * Tracks whether the top WebGL2 overlay canvas (Gizmo + selection/hover outline + slide path)
 * needs to redraw or clear on a WebGPU frame. Skipping all WebGL2 draw/clear calls when clean
 * preserves the last composited overlay image at zero CPU/WebGL cost on stationary frames.
 */
export function createWebGlOverlayDirtyTracker(): WebGlOverlayDirtyTracker {
  let dirty = true
  let hasPainted = true
  let initialized = false
  let lastHasContent = false
  const lastCamWorld = new Matrix4()
  const lastCamProj = new Matrix4()
  let lastViewportWidth = 0
  let lastViewportHeight = 0
  let lastGizmoActive = false
  let lastGizmoMounted = false
  let lastGizmoAxis: string | null = null
  let lastGizmoMode = ''
  let lastGizmoSpace = ''
  let lastGizmoSize = 0
  let lastGizmoEnabled = false
  const lastGizmoPivot = new Matrix4()
  let hasLastGizmoPivot = false

  return {
    markDirty() {
      dirty = true
    },
    markPainted() {
      hasPainted = true
    },
    reset() {
      dirty = true
      hasPainted = true
      initialized = false
    },
    get hasPaintedContent() {
      return hasPainted
    },
    evaluate(state: WebGlOverlayFrameState): WebGlOverlayDecision {
      const gizmoPivotChanged =
        (state.gizmoPivotMatrixWorld !== null) !== hasLastGizmoPivot ||
        (state.gizmoPivotMatrixWorld !== null &&
          !matricesApproxEqual(state.gizmoPivotMatrixWorld, lastGizmoPivot))

      const gizmoChanged =
        state.gizmoActive !== lastGizmoActive ||
        (state.gizmoActive &&
          (state.gizmoDragging ||
            state.gizmoMounted !== lastGizmoMounted ||
            state.gizmoAxis !== lastGizmoAxis ||
            state.gizmoMode !== lastGizmoMode ||
            state.gizmoSpace !== lastGizmoSpace ||
            state.gizmoSize !== lastGizmoSize ||
            state.gizmoEnabled !== lastGizmoEnabled ||
            gizmoPivotChanged))

      const needsUpdate =
        dirty ||
        !initialized ||
        state.hasContent !== lastHasContent ||
        state.viewportWidth !== lastViewportWidth ||
        state.viewportHeight !== lastViewportHeight ||
        !matricesApproxEqual(state.cameraMatrixWorld, lastCamWorld) ||
        !matricesApproxEqual(state.cameraProjection, lastCamProj) ||
        gizmoChanged

      if (!needsUpdate) {
        return { action: 'skip', runOutlinePass: false }
      }

      initialized = true
      dirty = false
      lastHasContent = state.hasContent
      lastCamWorld.copy(state.cameraMatrixWorld)
      lastCamProj.copy(state.cameraProjection)
      lastViewportWidth = state.viewportWidth
      lastViewportHeight = state.viewportHeight
      lastGizmoActive = state.gizmoActive
      lastGizmoMounted = state.gizmoMounted
      lastGizmoAxis = state.gizmoAxis
      lastGizmoMode = state.gizmoMode
      lastGizmoSpace = state.gizmoSpace
      lastGizmoSize = state.gizmoSize
      lastGizmoEnabled = state.gizmoEnabled
      if (state.gizmoPivotMatrixWorld) {
        lastGizmoPivot.copy(state.gizmoPivotMatrixWorld)
        hasLastGizmoPivot = true
      } else {
        hasLastGizmoPivot = false
      }

      if (state.hasContent) {
        hasPainted = true
        return { action: 'render', runOutlinePass: true }
      }

      if (hasPainted) {
        hasPainted = false
        return { action: 'clear', runOutlinePass: true }
      }

      return { action: 'skip', runOutlinePass: true }
    },
  }
}
