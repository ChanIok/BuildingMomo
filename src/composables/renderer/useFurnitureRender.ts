import { markRaw } from 'vue'
import { getActivePinia } from 'pinia'
import type { Camera, Object3D } from 'three'
import {
  createRenderContext,
  createFurnitureLayer,
  type RenderContext,
  type RenderContextOptions,
  type FurnitureLayer,
  type FurnitureLayerOptions,
  type WebGpuOffscreenRenderRequest,
  type WebGpuOffscreenRenderResult,
} from '@nuan5-pro/render'
import type { HomeGrassPayload } from '@/composables/environment/useHomeGrass'
import { setFurnitureScaleFrames } from '@/lib/transform/furnitureScale'
import { useGameDataStore } from '@/stores/gameDataStore'
import type {
  ActiveRenderBackend,
  AntiAliasingPreference,
  LocalLightingTier,
  RenderBackendPreference,
  ShadowDistancePreference,
} from '@/stores/settingsStore'
import { furnitureRender } from './furnitureRenderState'

export type {
  ActiveRenderBackend,
  AntiAliasingPreference,
  LocalLightingTier,
  RenderBackendPreference,
  ShadowDistancePreference,
}

export interface WebGpuBackendBridge {
  readonly active: boolean
  mountCanvas(canvas: HTMLCanvasElement): Promise<boolean>
  unmountCanvas(): void
  setViewportSize(width: number, height: number, dpr: number): void
  syncSceneObjects(roots: readonly Object3D[]): void
  setQuality?(quality: 'original' | 'performance' | 'economy'): void
  setAntiAliasing?(mode: AntiAliasingPreference): void
  setShadowDistance?(tier: ShadowDistancePreference): void
  setLocalLighting?(tier: LocalLightingTier): void
  setAoEnabled?(enabled: boolean): void
  setHomeGrass?(payload: HomeGrassPayload | null): void
  setInteractiveDrag?(active: boolean): void
  renderFrame(camera: Camera): void
  invalidateShadow(): void
  getStats?(): { gpuFrameMs: number | null; gpuFrameSampledAt: number } | null
  setGpuFrameListener?(
    listener: ((milliseconds: number | null, sampledAt: number) => void) | null
  ): void
  captureCanvas(): Promise<HTMLCanvasElement | null>
  renderOffscreenFrame?(
    request: WebGpuOffscreenRenderRequest
  ): Promise<WebGpuOffscreenRenderResult | null>
  releaseOffscreenResources?(): void
}

export type WebGl2PreparePhase = 'network' | 'shaders' | 'shadows'

export type WebGl2PrepareProgress = (
  completed: number,
  total: number,
  phase: WebGl2PreparePhase
) => void

export interface WebGl2BackendSwitchOptions {
  isStale: () => boolean
  syncEnvironment?: () => void
  prepareForWebGl2: (stale: () => boolean, onProgress?: WebGl2PrepareProgress) => Promise<boolean>
  commitSwitch: () => Promise<void>
  startLoading: () => number | undefined
  onProgress: (
    completed: number,
    total: number,
    phase: WebGl2PreparePhase,
    session: number | undefined
  ) => void
  finishLoading: (session: number | undefined) => void
  cancelLoading: (session: number | undefined) => void
  failLoading: (error: unknown, session: number | undefined) => void
}

/** Prepare WebGL2 resources while keeping WebGPU mounted, then commit the backend switch. */
export async function runWebGl2BackendSwitch(
  options: WebGl2BackendSwitchOptions
): Promise<boolean> {
  if (options.isStale()) return false
  const session = options.startLoading()
  try {
    options.syncEnvironment?.()
    const ready = await options.prepareForWebGl2(options.isStale, (completed, total, phase) => {
      if (options.isStale()) return
      options.onProgress(completed, Math.max(1, total), phase, session)
    })
    if (!ready || options.isStale()) {
      options.cancelLoading(session)
      return false
    }
    await options.commitSwitch()
    if (options.isStale()) {
      options.cancelLoading(session)
      return false
    }
    options.finishLoading(session)
    return true
  } catch (error) {
    if (options.isStale()) {
      options.cancelLoading(session)
      return false
    }
    options.failLoading(error, session)
    await options.commitSwitch()
    return false
  }
}

export interface PrepareSceneObjectOptions {
  includeHidden?: boolean
  shadows?: boolean
  onProgress?: (completed: number, total: number) => void
}

export interface InstallFurnitureRenderOptions extends RenderContextOptions {
  isEnvironmentReady?: () => boolean
  renderBackend?: RenderBackendPreference
  antiAliasing?: AntiAliasingPreference
  shadowDistance?: ShadowDistancePreference
  localLighting?: LocalLightingTier
  aoEnabled?: boolean
}

export interface DualCanvasSceneRoots {
  terrainEnabled: boolean
  terrainError: unknown
  terrainObject: Object3D | null
  terrainDecorObjects: readonly Object3D[]
  grassObject: Object3D | null
  skyRoot: Object3D | null
  furnitureRoot: Object3D | null
  modelFallbackMesh?: Object3D | null
}

type WebGl2PreparableLayer = FurnitureLayer & {
  prepareForWebGl2?: (stale: () => boolean, onProgress?: WebGl2PrepareProgress) => Promise<boolean>
}

type PreparableRenderContext = RenderContext & {
  prepareObject?: (
    root: Object3D,
    stale?: () => boolean,
    options?: PrepareSceneObjectOptions
  ) => Promise<boolean>
  webgpu?: WebGpuBackendBridge | null
  createWebGpuController?: () => WebGpuBackendBridge | null | undefined
}

function hasNavigatorGpu(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    'gpu' in navigator &&
    Boolean((navigator as Navigator & { gpu?: unknown }).gpu)
  )
}

function isModelFallbackActive(mesh: Object3D | null | undefined): mesh is Object3D {
  if (!mesh || !mesh.visible) return false
  const count = (mesh as { count?: number }).count
  return count === undefined || count > 0
}

/** Host-owned 3D world roots synced to the WebGPU backend. */
export function collectWebGpuSyncRoots(input: DualCanvasSceneRoots): Object3D[] {
  const roots: Object3D[] = []
  if (input.terrainEnabled && input.terrainObject) roots.push(input.terrainObject)
  if (input.terrainEnabled && !input.terrainError) {
    for (const decor of input.terrainDecorObjects) roots.push(decor)
  }
  if (input.grassObject) roots.push(input.grassObject)
  if (input.skyRoot && input.skyRoot.visible) roots.push(input.skyRoot)
  if (isModelFallbackActive(input.modelFallbackMesh)) roots.push(input.modelFallbackMesh)
  return roots
}

/** 3D world roots temporarily hidden from Three's WebGL overlay pass while WebGPU is active. */
export function collectWebGlHiddenRoots(input: DualCanvasSceneRoots): Object3D[] {
  const roots = collectWebGpuSyncRoots(input)
  if (input.modelFallbackMesh && !roots.includes(input.modelFallbackMesh)) {
    roots.push(input.modelFallbackMesh)
  }
  if (input.furnitureRoot) roots.push(input.furnitureRoot)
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

let initialize: (() => Promise<FurnitureLayer>) | null = null
let activeContext: PreparableRenderContext | null = null
const waiters = new Set<() => void>()

export function syncFurnitureCatalogFromLayer(layer: FurnitureLayer): void {
  const configs = layer.getSharedAssets?.()?.configs
  if (!configs?.length) return

  const pinia = getActivePinia()
  if (pinia) {
    const gameDataStore = useGameDataStore(pinia)
    if (typeof gameDataStore.syncFurnitureModels === 'function') {
      gameDataStore.syncFurnitureModels(configs)
      return
    }
  }

  setFurnitureScaleFrames(new Map(configs.map((config) => [config.id, config])))
}

export function installFurnitureRender(
  options: InstallFurnitureRenderOptions,
  display?: Pick<FurnitureLayerOptions, 'shadingQuality'>
) {
  const context: PreparableRenderContext = createRenderContext(options)
  const webgpuBridge: WebGpuBackendBridge | null =
    context.webgpu ?? context.createWebGpuController?.() ?? null
  if (display?.shadingQuality) {
    webgpuBridge?.setQuality?.(display.shadingQuality)
  }
  if (options.antiAliasing) {
    webgpuBridge?.setAntiAliasing?.(options.antiAliasing)
  }
  if (options.shadowDistance) {
    webgpuBridge?.setShadowDistance?.(options.shadowDistance)
  }
  if (options.localLighting) {
    webgpuBridge?.setLocalLighting?.(options.localLighting)
  }
  if (options.aoEnabled !== undefined) {
    webgpuBridge?.setAoEnabled?.(options.aoEnabled)
  }
  const layerOptions: FurnitureLayerOptions = {
    decoderPath: import.meta.env.BASE_URL + 'draco/',
    shadingQuality: display?.shadingQuality,
  }
  const layer = markRaw(createFurnitureLayer(context, layerOptions))
  let pending: Promise<FurnitureLayer> | null = null
  let disposed = false
  let backendGeneration = 0
  let webgpuMounted = false
  let webgpuMountedCanvas: HTMLCanvasElement | null = null
  let activeBackend: ActiveRenderBackend = 'webgl2'

  function unmountWebGpu(): void {
    if (webgpuBridge && webgpuMounted) {
      webgpuBridge.releaseOffscreenResources?.()
      webgpuBridge.unmountCanvas()
    }
    webgpuMounted = false
    webgpuMountedCanvas = null
    activeBackend = 'webgl2'
  }

  async function activateWebGpu(
    preference: RenderBackendPreference,
    canvas: HTMLCanvasElement | null
  ): Promise<ActiveRenderBackend> {
    const generation = ++backendGeneration
    if (disposed || preference === 'webgl2' || !canvas || !webgpuBridge || !hasNavigatorGpu()) {
      unmountWebGpu()
      return 'webgl2'
    }

    if (webgpuMounted && webgpuMountedCanvas === canvas && webgpuBridge.active) {
      activeBackend = 'webgpu'
      return 'webgpu'
    }

    if (webgpuMounted && webgpuMountedCanvas !== canvas) {
      unmountWebGpu()
    }

    let mounted = false
    try {
      mounted = await webgpuBridge.mountCanvas(canvas)
    } catch (error) {
      console.warn('[FurnitureRender] WebGPU mount failed, falling back to WebGL2:', error)
      mounted = false
    }

    if (disposed || generation !== backendGeneration) {
      if (mounted) webgpuBridge.unmountCanvas()
      return activeBackend
    }

    if (!mounted || !webgpuBridge.active) {
      if (mounted) webgpuBridge.unmountCanvas()
      unmountWebGpu()
      return 'webgl2'
    }

    webgpuMounted = true
    webgpuMountedCanvas = canvas
    activeBackend = 'webgpu'
    return 'webgpu'
  }

  function deactivateWebGpu(): void {
    backendGeneration++
    unmountWebGpu()
  }

  function getActiveBackend(): ActiveRenderBackend {
    if (activeBackend === 'webgpu' && (!webgpuBridge || !webgpuBridge.active)) {
      unmountWebGpu()
    }
    return activeBackend
  }

  function setup(): Promise<FurnitureLayer> {
    if (disposed) return Promise.reject(new Error('Furniture render context disposed'))
    return (pending ??= layer
      .setup(import.meta.env.BASE_URL + 'assets/furniture-v3/')
      .then(() => {
        if (disposed) throw new Error('Furniture render context disposed')
        syncFurnitureCatalogFromLayer(layer)
        furnitureRender.value = layer
        return layer
      })
      .catch((error) => {
        // Retry only when a subsequent rebuild asks for readiness.
        pending = null
        throw error
      }))
  }

  async function prepareForWebGl2(
    stale: () => boolean = () => false,
    onProgress?: WebGl2PrepareProgress
  ): Promise<boolean> {
    const isStale = () => disposed || stale()
    if (isStale()) return false
    if (pending || furnitureRender.value === layer) {
      await setup().catch(() => null)
      if (isStale()) return false
    }
    const preparable = layer as WebGl2PreparableLayer
    if (typeof preparable.prepareForWebGl2 === 'function') {
      return preparable.prepareForWebGl2(isStale, onProgress)
    }
    return context.prepareScene(isStale, onProgress)
  }

  initialize = setup
  activeContext = context
  // The renderer rebuild reports setup failures through the normal loading UI.
  void setup().catch(() => {})
  for (const wake of waiters) wake()
  waiters.clear()
  return {
    beforeRender: context.beforeRender,
    setMaterialAnimation: context.setMaterialAnimation,
    prepareScene: context.prepareScene,
    prepareForWebGl2,
    webgpu: webgpuBridge,
    getRenderContext: () => (disposed || context.disposed ? null : context),
    activateWebGpu,
    deactivateWebGpu,
    getActiveBackend,
    prepareObject(
      root: Object3D,
      stale: () => boolean = () => false,
      prepareOptions?: PrepareSceneObjectOptions
    ): Promise<boolean> {
      if (stale()) return Promise.resolve(false)
      if (disposed || !context.prepareObject) return Promise.resolve(true)
      return context.prepareObject(root, stale, prepareOptions)
    },
    dispose() {
      disposed = true
      backendGeneration++
      unmountWebGpu()
      layer.dispose()
      context.dispose()
      if (furnitureRender.value === layer) furnitureRender.value = null
      if (initialize === setup) initialize = null
      if (activeContext === context) activeContext = null
    },
  }
}

export function hasActiveRenderContext(): boolean {
  return activeContext !== null && !activeContext.disposed
}

export function prepareSceneObject(
  root: Object3D,
  stale: () => boolean = () => false,
  options?: PrepareSceneObjectOptions
): Promise<boolean> {
  if (stale()) return Promise.resolve(false)
  const context = activeContext
  if (!context || context.disposed || !context.prepareObject) return Promise.resolve(true)
  return context.prepareObject(root, stale, options)
}

export async function readyFurnitureRender(): Promise<FurnitureLayer> {
  if (!initialize)
    await new Promise<void>((resolve) => {
      waiters.add(resolve)
    })
  if (!initialize) throw new Error('Furniture render context unavailable')
  return initialize()
}
