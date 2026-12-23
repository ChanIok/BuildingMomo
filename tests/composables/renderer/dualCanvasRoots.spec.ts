import { describe, expect, it } from 'vitest'
import {
  AxesHelper,
  BoxGeometry,
  Color,
  DoubleSide,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  PlaneGeometry,
  RepeatWrapping,
  SphereGeometry,
  SRGBColorSpace,
} from 'three'
import {
  collectWebGlHiddenRoots,
  collectWebGpuHelperRoots,
  collectWebGpuSyncRoots,
  createWebGlOverlayDirtyTracker,
  createWebGpuAxesHelper,
  createWebGpuGridHelper,
  withWebGlWorldHidden,
  withWebGpuHelpersVisible,
  type DualCanvasSceneRoots,
  type WebGlOverlayFrameState,
} from '@/composables/renderer/dualCanvasRoots'

describe('dualCanvasRoots', () => {
  it('syncs depth-tested world roots/helpers to WebGPU and hides WebGL duplicates without hiding HUD overlays', () => {
    const terrain = new Group()
    const decorA = new Group()
    const decorB = new Group()
    const grass = new Group()
    const sky = new Group()
    const furniture = new Group()
    const backgroundMesh = new Mesh(new PlaneGeometry(100, 100), new MeshBasicMaterial())
    const originMarker = new Group()
    originMarker.add(new Mesh(new SphereGeometry(200), new MeshBasicMaterial({ color: 0xef4444 })))
    const webglAxes = new AxesHelper(5000)
    const webglGrid = new Group()
    const webgpuGrid = new Group()
    const webgpuAxes = new Group()
    const transformGizmo = new Group()

    const input: DualCanvasSceneRoots = {
      terrainEnabled: true,
      terrainError: null,
      terrainObject: terrain,
      terrainDecorObjects: [decorA, decorB],
      grassObject: grass,
      skyRoot: sky,
      furnitureRoot: furniture,
      backgroundMesh,
      originMarkerRoot: originMarker,
      webglAxesHelper: webglAxes,
      webglGridRoot: webglGrid,
      gridEnabled: true,
      webgpuGridRoot: webgpuGrid,
      webgpuAxesRoot: webgpuAxes,
    }

    expect(collectWebGpuSyncRoots(input)).toEqual([
      terrain,
      decorA,
      decorB,
      grass,
      sky,
      backgroundMesh,
      originMarker,
      webgpuAxes,
      webgpuGrid,
    ])
    expect(collectWebGpuHelperRoots(input)).toEqual([webgpuAxes, webgpuGrid])

    const hiddenInWebGl = collectWebGlHiddenRoots(input)
    expect(hiddenInWebGl).toEqual([
      terrain,
      decorA,
      decorB,
      grass,
      sky,
      backgroundMesh,
      originMarker,
      webgpuAxes,
      webgpuGrid,
      furniture,
      webglAxes,
      webglGrid,
    ])
    expect(hiddenInWebGl).not.toContain(transformGizmo)

    // Disabling the grid removes the WebGPU grid mesh from WebGPU sync/reveal while keeping WebGL grid hidden.
    expect(collectWebGpuSyncRoots({ ...input, gridEnabled: false })).not.toContain(webgpuGrid)
    expect(collectWebGpuHelperRoots({ ...input, gridEnabled: false })).toEqual([webgpuAxes])
    expect(collectWebGlHiddenRoots({ ...input, gridEnabled: false })).toContain(webglGrid)

    // Hiding the WebGL AxesHelper hides the WebGPU axes replacement as well.
    webglAxes.visible = false
    expect(collectWebGpuSyncRoots(input)).not.toContain(webgpuAxes)
    expect(collectWebGpuHelperRoots(input)).toEqual([webgpuGrid])
    expect(collectWebGlHiddenRoots(input)).toContain(webgpuAxes)
    expect(collectWebGlHiddenRoots(input)).toContain(webglAxes)
    webglAxes.visible = true

    // Hidden sky / background / origin or disabled terrain are excluded from WebGPU sync roots.
    sky.visible = false
    backgroundMesh.visible = false
    originMarker.visible = false
    expect(collectWebGpuSyncRoots({ ...input, terrainEnabled: false })).toEqual([
      grass,
      webgpuAxes,
      webgpuGrid,
    ])
    expect(collectWebGpuSyncRoots({ ...input, terrainError: 'failed' })).toEqual([
      terrain,
      grass,
      webgpuAxes,
      webgpuGrid,
    ])
  })

  it('toggles visibility cleanly and restores state even when draw throws', () => {
    const worldA = new Group()
    const worldB = new Group()
    const gizmo = new Group()
    worldA.visible = true
    worldB.visible = false
    gizmo.visible = true

    let hiddenStates: boolean[] = []
    expect(() =>
      withWebGlWorldHidden([worldA, worldB], () => {
        hiddenStates = [worldA.visible, worldB.visible, gizmo.visible]
        throw new Error('webgl overlay failed')
      })
    ).toThrow('webgl overlay failed')
    expect(hiddenStates).toEqual([false, false, true])
    expect([worldA.visible, worldB.visible, gizmo.visible]).toEqual([true, false, true])

    const helperA = new Group()
    const helperB = new Group()
    helperA.visible = false
    helperB.visible = true

    let revealedStates: boolean[] = []
    expect(() =>
      withWebGpuHelpersVisible([helperA, helperB], () => {
        revealedStates = [helperA.visible, helperB.visible]
        throw new Error('webgpu frame failed')
      })
    ).toThrow('webgpu frame failed')
    expect(revealedStates).toEqual([true, true])
    expect([helperA.visible, helperB.visible]).toEqual([false, true])
  })

  it('creates a depth-tested local-XZ WebGPU ground grid with cell-aligned repeating UVs and white-RGB alpha tile', () => {
    const grid = createWebGpuGridHelper({
      cellSize: 1000,
      color: '#cccccc',
      opacity: 0.85,
      tileResolution: 32,
    })

    const { mesh } = grid
    expect(mesh.visible).toBe(false)
    expect(mesh.castShadow).toBe(false)
    expect(mesh.receiveShadow).toBe(false)
    expect(mesh.material.transparent).toBe(true)
    expect(mesh.material.depthTest).toBe(true)
    expect(mesh.material.depthWrite).toBe(false)
    expect(mesh.material.toneMapped).toBe(false)
    expect(mesh.material.side).toBe(DoubleSide)
    expect(mesh.material.opacity).toBe(0.85)

    const map = mesh.material.map!
    expect(map.wrapS).toBe(RepeatWrapping)
    expect(map.wrapT).toBe(RepeatWrapping)
    expect(map.colorSpace).toBe(SRGBColorSpace)
    expect(map.generateMipmaps).toBe(true)

    const img = map.image as { width: number; height: number; data: Uint8Array }
    expect(img.width).toBe(32)
    expect(img.height).toBe(32)
    // Seam texels (0, 31) carry peak line alpha; center texel (16, 16) is fully transparent; RGB stays pure white.
    const seamOffset = 0
    const centerOffset = (16 * 32 + 16) * 4
    expect([
      img.data[seamOffset],
      img.data[seamOffset + 1],
      img.data[seamOffset + 2],
      img.data[seamOffset + 3],
    ]).toEqual([255, 255, 255, 255])
    expect([
      img.data[centerOffset],
      img.data[centerOffset + 1],
      img.data[centerOffset + 2],
      img.data[centerOffset + 3],
    ]).toEqual([255, 255, 255, 0])

    const posAttr = mesh.geometry.getAttribute('position')
    const uvAttr = mesh.geometry.getAttribute('uv')
    const prevPosVer = posAttr.version
    const prevUvVer = uvAttr.version

    grid.setSize(6000, 4000)
    expect(posAttr.version).toBeGreaterThan(prevPosVer)
    expect(uvAttr.version).toBeGreaterThan(prevUvVer)

    // Local XZ plane: y is strictly 0, corners span [-3000..3000] x [-2000..2000], UVs span [-3..3] x [-2..2].
    for (let i = 0; i < posAttr.count; i++) {
      expect(posAttr.getY(i)).toBe(0)
    }
    expect(posAttr.getX(0)).toBe(-3000)
    expect(posAttr.getZ(0)).toBe(-2000)
    expect(posAttr.getX(2)).toBe(3000)
    expect(posAttr.getZ(2)).toBe(2000)
    expect(uvAttr.getX(0)).toBe(-3)
    expect(uvAttr.getY(0)).toBe(-2)
    expect(uvAttr.getX(2)).toBe(3)
    expect(uvAttr.getY(2)).toBe(2)

    grid.setColor('#a3a3a3')
    expect(mesh.material.color.getHex()).toBe(new Color('#a3a3a3').getHex())

    grid.dispose()
  })

  it('creates WebGPU world axes that hide collinear axes and adapt thickness to camera zoom', () => {
    const axes = createWebGpuAxesHelper(5000)
    expect(axes.group.visible).toBe(false)
    expect(axes.group.children).toHaveLength(3)

    const [xMesh, yMesh, zMesh] = axes.group.children as Mesh[]
    expect(xMesh!.castShadow).toBe(false)
    expect(yMesh!.castShadow).toBe(false)
    expect(zMesh!.castShadow).toBe(false)
    expect((xMesh!.material as MeshBasicMaterial).toneMapped).toBe(false)
    expect((yMesh!.material as MeshBasicMaterial).toneMapped).toBe(false)
    expect((zMesh!.material as MeshBasicMaterial).toneMapped).toBe(false)

    // Top-down orthographic camera looks straight down -Z: Z axis must hide and X/Y stay flush at Z <= 0.
    const topOrtho = new OrthographicCamera(-5000, 5000, 4000, -4000, 10, 50000)
    topOrtho.up.set(0, 1, 0)
    topOrtho.position.set(0, 0, 10000)
    topOrtho.lookAt(0, 0, 0)
    topOrtho.updateMatrixWorld(true)

    axes.updateForCamera(topOrtho, 1000, 800)
    expect(xMesh!.visible).toBe(true)
    expect(yMesh!.visible).toBe(true)
    expect(zMesh!.visible).toBe(false)
    expect(xMesh!.scale.x).toBe(5000)
    expect(xMesh!.scale.y).toBeCloseTo(15, 3) // (8000 / 800) * 1.5px = 15cm
    expect(xMesh!.scale.z).toBeLessThanOrEqual(0.5)
    expect(xMesh!.position.z + xMesh!.scale.z * 0.5).toBeCloseTo(0, 5)

    // Side orthographic camera looking along +Y gives X axis vertical Z height and hides collinear Y.
    const frontOrtho = new OrthographicCamera(-5000, 5000, 4000, -4000, 10, 50000)
    frontOrtho.up.set(0, 0, 1)
    frontOrtho.position.set(0, -10000, 0)
    frontOrtho.lookAt(0, 0, 0)
    frontOrtho.updateMatrixWorld(true)

    axes.updateForCamera(frontOrtho, 1000, 800)
    expect(xMesh!.visible).toBe(true)
    expect(yMesh!.visible).toBe(false)
    expect(zMesh!.visible).toBe(true)
    expect(xMesh!.scale.z).toBeCloseTo(15, 3)

    // Oblique perspective camera shows all 3 axes, caps distant thickness, and keeps X/Y top faces <= Z = 0.
    const yFlippedParent = new Group()
    yFlippedParent.scale.set(1, -1, 1)
    yFlippedParent.add(axes.group)
    yFlippedParent.updateMatrixWorld(true)

    const persp = new PerspectiveCamera(50, 16 / 9, 10, 50000)
    persp.up.set(0, 0, 1)
    persp.position.set(2000, -2000, 2000)
    persp.lookAt(0, 0, 0)
    persp.updateMatrixWorld(true)

    axes.updateForCamera(persp, 1280, 720)
    expect(xMesh!.visible).toBe(true)
    expect(yMesh!.visible).toBe(true)
    expect(zMesh!.visible).toBe(true)
    expect(xMesh!.scale.y).toBeGreaterThanOrEqual(1.5)
    expect(xMesh!.scale.y).toBeLessThanOrEqual(12)
    expect(xMesh!.scale.z).toBeLessThanOrEqual(2)
    expect(xMesh!.position.z + xMesh!.scale.z * 0.5).toBeCloseTo(0, 5)

    // Far perspective horizon camera (e.g. lawn at X=11980) must never balloon Z thickness above terrain.
    persp.position.set(11980, -2680, 560)
    persp.lookAt(11040, -1560, 120)
    persp.updateMatrixWorld(true)

    axes.updateForCamera(persp, 1440, 900)
    expect(xMesh!.scale.y).toBeLessThanOrEqual(12)
    expect(xMesh!.scale.z).toBeLessThanOrEqual(2)
    expect(xMesh!.position.z + xMesh!.scale.z * 0.5).toBeCloseTo(0, 5)

    axes.dispose()
  })

  it('syncs visible non-empty modelFallbackMesh to WebGPU and always hides it from the WebGL2 overlay pass', () => {
    const fallbackGeo = new BoxGeometry(1, 1, 1)
    const fallbackMat = new MeshBasicMaterial()
    const fallbackMesh = new InstancedMesh(fallbackGeo, fallbackMat, 8)
    fallbackMesh.count = 3
    fallbackMesh.visible = true

    const baseInput: DualCanvasSceneRoots = {
      terrainEnabled: false,
      terrainError: null,
      terrainObject: null,
      terrainDecorObjects: [],
      grassObject: null,
      skyRoot: null,
      furnitureRoot: null,
      modelFallbackMesh: fallbackMesh,
    }

    expect(collectWebGpuSyncRoots(baseInput)).toEqual([fallbackMesh])
    expect(collectWebGlHiddenRoots(baseInput)).toEqual([fallbackMesh])

    // Empty fallback mesh (count === 0) is omitted from WebGPU sync while still guarded from WebGL overlay.
    fallbackMesh.count = 0
    expect(collectWebGpuSyncRoots(baseInput)).toEqual([])
    expect(collectWebGlHiddenRoots(baseInput)).toEqual([fallbackMesh])

    // Hidden non-empty fallback mesh is omitted from WebGPU sync as well.
    fallbackMesh.count = 2
    fallbackMesh.visible = false
    expect(collectWebGpuSyncRoots(baseInput)).toEqual([])
    expect(collectWebGlHiddenRoots(baseInput)).toEqual([fallbackMesh])

    fallbackMesh.dispose()
    fallbackGeo.dispose()
    fallbackMat.dispose()
  })

  it('skips stationary WebGL2 overlay redraws and clears once when overlay or hover outline disappears', () => {
    const tracker = createWebGlOverlayDirtyTracker()
    const camWorld = new Matrix4().makeTranslation(0, 0, 1000)
    const camProj = new Matrix4().makePerspective(-1, 1, 1, -1, 1, 10000)
    const pivot = new Matrix4().makeTranslation(100, 200, 0)

    const makeState = (
      overrides: Partial<WebGlOverlayFrameState> = {}
    ): WebGlOverlayFrameState => ({
      hasContent: true,
      cameraMatrixWorld: camWorld,
      cameraProjection: camProj,
      viewportWidth: 1600,
      viewportHeight: 900,
      gizmoActive: true,
      gizmoMounted: true,
      gizmoDragging: false,
      gizmoAxis: null,
      gizmoMode: 'translate',
      gizmoSpace: 'world',
      gizmoSize: 1,
      gizmoEnabled: true,
      gizmoPivotMatrixWorld: pivot,
      ...overrides,
    })

    // Initial selected frame renders Gizmo + outline, then stationary frames skip all WebGL2 work.
    expect(tracker.evaluate(makeState())).toEqual({ action: 'render', runOutlinePass: true })
    expect(tracker.evaluate(makeState())).toEqual({ action: 'skip', runOutlinePass: false })
    expect(tracker.evaluate(makeState())).toEqual({ action: 'skip', runOutlinePass: false })

    // Hovering a Gizmo axis redraws once, then skips while pointer remains on that axis.
    expect(tracker.evaluate(makeState({ gizmoAxis: 'X' }))).toEqual({
      action: 'render',
      runOutlinePass: true,
    })
    expect(tracker.evaluate(makeState({ gizmoAxis: 'X' }))).toEqual({
      action: 'skip',
      runOutlinePass: false,
    })

    // Dragging always renders each frame; releasing returns to stationary skip on the next frame.
    expect(tracker.evaluate(makeState({ gizmoAxis: 'X', gizmoDragging: true }))).toEqual({
      action: 'render',
      runOutlinePass: true,
    })
    expect(tracker.evaluate(makeState({ gizmoAxis: 'X', gizmoDragging: true }))).toEqual({
      action: 'render',
      runOutlinePass: true,
    })
    expect(tracker.evaluate(makeState({ gizmoAxis: 'X', gizmoDragging: false }))).toEqual({
      action: 'skip',
      runOutlinePass: false,
    })

    // Camera move, viewport resize, and Gizmo pivot movement each trigger a single redraw.
    const movedCam = camWorld.clone().setPosition(50, 0, 1000)
    expect(tracker.evaluate(makeState({ gizmoAxis: 'X', cameraMatrixWorld: movedCam }))).toEqual({
      action: 'render',
      runOutlinePass: true,
    })
    expect(tracker.evaluate(makeState({ gizmoAxis: 'X', cameraMatrixWorld: movedCam }))).toEqual({
      action: 'skip',
      runOutlinePass: false,
    })

    expect(
      tracker.evaluate(
        makeState({ gizmoAxis: 'X', cameraMatrixWorld: movedCam, viewportWidth: 1920 })
      )
    ).toEqual({ action: 'render', runOutlinePass: true })

    const movedPivot = pivot.clone().setPosition(150, 200, 0)
    expect(
      tracker.evaluate(
        makeState({
          gizmoAxis: 'X',
          cameraMatrixWorld: movedCam,
          viewportWidth: 1920,
          gizmoPivotMatrixWorld: movedPivot,
        })
      )
    ).toEqual({ action: 'render', runOutlinePass: true })

    // Deselecting clears the WebGL2 canvas once and skips thereafter (no ghost Gizmo/outline).
    const emptyState = makeState({
      hasContent: false,
      gizmoActive: false,
      gizmoMounted: false,
      gizmoAxis: null,
      gizmoPivotMatrixWorld: null,
      cameraMatrixWorld: movedCam,
      viewportWidth: 1920,
    })
    expect(tracker.evaluate(emptyState)).toEqual({ action: 'clear', runOutlinePass: true })
    expect(tracker.hasPaintedContent).toBe(false)
    expect(tracker.evaluate(emptyState)).toEqual({ action: 'skip', runOutlinePass: false })

    // Hovering an unselected item marks dirty -> runs outline pass without needless clear -> markPainted -> stationary skips.
    tracker.markDirty()
    expect(tracker.evaluate(emptyState)).toEqual({ action: 'skip', runOutlinePass: true })
    tracker.markPainted()
    expect(tracker.hasPaintedContent).toBe(true)
    expect(tracker.evaluate(emptyState)).toEqual({ action: 'skip', runOutlinePass: false })

    // Unhovering marks dirty -> clears painted hover outline once -> stationary skips cleanly.
    tracker.markDirty()
    expect(tracker.evaluate(emptyState)).toEqual({ action: 'clear', runOutlinePass: true })
    expect(tracker.hasPaintedContent).toBe(false)
    expect(tracker.evaluate(emptyState)).toEqual({ action: 'skip', runOutlinePass: false })

    // Reset forces a fresh clear on backend switch.
    tracker.reset()
    expect(tracker.evaluate(emptyState)).toEqual({ action: 'clear', runOutlinePass: true })
  })
})
