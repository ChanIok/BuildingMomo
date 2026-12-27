import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { Group } from 'three'
import type { RenderContextOptions } from '@nuan5-pro/render'
import {
  collectWebGlHiddenRoots,
  collectWebGpuSyncRoots,
  hasActiveRenderContext,
  installFurnitureRender,
  prepareSceneObject,
  readyFurnitureRender,
  runWebGl2BackendSwitch,
  withWebGlWorldHidden,
  type WebGl2PreparePhase,
  type WebGpuBackendBridge,
} from '@/composables/renderer/useFurnitureRender'
import {
  getScalePivot,
  setFurnitureScaleFrames,
  usesDirectScale,
} from '@/lib/transform/furnitureScale'
import { useGameDataStore } from '@/stores/gameDataStore'
import {
  furnitureRender,
  offscreenRenderPoolCount,
  registerOffscreenRenderReleaser,
  releaseOffscreenRenderCache,
} from '@/composables/renderer/furnitureRenderState'

const state = vi.hoisted(() => ({
  createRenderContext: vi.fn(),
  createLayer: vi.fn(),
  prepareScene: vi.fn(async () => true),
  prepareObject: vi.fn(async () => true),
  webgpu: null as WebGpuBackendBridge | null,
  createWebGpuController: null as (() => WebGpuBackendBridge | null) | null,
}))
vi.mock('@nuan5-pro/render', () => ({
  createRenderContext: (options: RenderContextOptions) => {
    state.createRenderContext(options)
    return {
      disposed: false,
      beforeRender: vi.fn(),
      prepareScene: state.prepareScene,
      prepareObject: state.prepareObject,
      ...(state.webgpu ? { webgpu: state.webgpu } : {}),
      ...(state.createWebGpuController
        ? { createWebGpuController: state.createWebGpuController }
        : {}),
      dispose: vi.fn(),
    }
  },
  createFurnitureLayer: () => state.createLayer(),
}))

const owners: ReturnType<typeof installFurnitureRender>[] = []
function install() {
  const owner = installFurnitureRender({} as RenderContextOptions)
  owners.push(owner)
  return owner
}

beforeEach(() => {
  state.createRenderContext.mockReset()
  state.createLayer.mockReset()
  state.prepareScene.mockReset().mockResolvedValue(true)
  state.prepareObject.mockReset().mockResolvedValue(true)
  state.webgpu = null
  state.createWebGpuController = null
})
afterEach(() => {
  for (const owner of owners.splice(0)) owner.dispose()
  setFurnitureScaleFrames(new Map())
  setActivePinia(undefined)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('shares setup work and retries a failed manifest only when readiness is requested again', async () => {
  const layer = {
    setup: vi
      .fn()
      .mockRejectedValueOnce(new Error('manifest unavailable'))
      .mockResolvedValue(undefined),
    dispose: vi.fn(),
  }
  state.createLayer.mockReturnValue(layer)
  install()
  const results = await Promise.allSettled([readyFurnitureRender(), readyFurnitureRender()])
  expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected'])
  expect(layer.setup).toHaveBeenCalledTimes(1)
  expect(furnitureRender.value).toBeNull()
  await Promise.resolve()
  expect(layer.setup).toHaveBeenCalledTimes(1)

  expect(await readyFurnitureRender()).toBe(layer)
  expect(furnitureRender.value).toBe(layer)
  expect(await readyFurnitureRender()).toBe(layer)
  expect(layer.setup).toHaveBeenCalledTimes(2)
})

it('does not publish a disposed owner or clear its replacement when old setup settles late', async () => {
  let finish!: () => void
  const oldLayer = {
    setup: vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    ),
    dispose: vi.fn(),
  }
  const newLayer = { setup: vi.fn().mockResolvedValue(undefined), dispose: vi.fn() }
  state.createLayer.mockReturnValueOnce(oldLayer).mockReturnValueOnce(newLayer)
  const oldOwner = install()
  const pending = readyFurnitureRender()
  oldOwner.dispose()
  install()
  expect(await readyFurnitureRender()).toBe(newLayer)
  finish()
  await expect(pending).rejects.toThrow('Furniture render context disposed')
  oldOwner.dispose()
  expect(furnitureRender.value).toBe(newLayer)
  expect(await readyFurnitureRender()).toBe(newLayer)
})

it('routes prepareSceneObject to the active render context and degrades cleanly when unmounted', async () => {
  const root = new Group()
  expect(hasActiveRenderContext()).toBe(false)
  expect(await prepareSceneObject(root)).toBe(true)
  expect(state.prepareObject).not.toHaveBeenCalled()

  const layer = { setup: vi.fn().mockResolvedValue(undefined), dispose: vi.fn() }
  state.createLayer.mockReturnValue(layer)
  const owner = install()
  expect(hasActiveRenderContext()).toBe(true)

  const stale = () => false
  expect(await prepareSceneObject(root, stale, { shadows: false })).toBe(true)
  expect(state.prepareObject).toHaveBeenCalledWith(root, stale, { shadows: false })

  expect(await prepareSceneObject(root, () => true)).toBe(false)
  expect(state.prepareObject).toHaveBeenCalledTimes(1)

  owner.dispose()
  expect(hasActiveRenderContext()).toBe(false)
  expect(await prepareSceneObject(root)).toBe(true)
})

function createBridgeMock(mountResult: boolean | (() => Promise<boolean>) = true) {
  let active = false
  const mountCanvas = vi.fn(async (_canvas: HTMLCanvasElement) => {
    const ok = typeof mountResult === 'function' ? await mountResult() : mountResult
    active = ok
    return ok
  })
  const unmountCanvas = vi.fn(() => {
    active = false
  })
  const bridge: WebGpuBackendBridge = {
    get active() {
      return active
    },
    mountCanvas,
    unmountCanvas,
    setViewportSize: vi.fn(),
    syncSceneObjects: vi.fn(),
    setQuality: vi.fn(),
    setAntiAliasing: vi.fn(),
    setShadowDistance: vi.fn(),
    setLocalLighting: vi.fn(),
    renderFrame: vi.fn(),
    invalidateShadow: vi.fn(),
    getStats: vi.fn(() => ({ gpuFrameMs: 2.5, gpuFrameSampledAt: 100 })),
    setGpuFrameListener: vi.fn(),
    captureCanvas: vi.fn(async () => null),
  }
  return {
    bridge,
    mountCanvas,
    unmountCanvas,
    setActive(value: boolean) {
      active = value
    },
  }
}

it('activates WebGPU when navigator.gpu and bridge succeed, reuses mounted canvas, and unmounts cleanly', async () => {
  vi.stubGlobal('navigator', { gpu: { requestAdapter: vi.fn() } })
  const mock = createBridgeMock(true)
  state.webgpu = mock.bridge
  state.createLayer.mockReturnValue({
    setup: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn(),
  })
  const owner = install()
  const canvas = {} as HTMLCanvasElement

  expect(await owner.activateWebGpu('auto', canvas)).toBe('webgpu')
  expect(owner.getActiveBackend()).toBe('webgpu')
  expect(mock.mountCanvas).toHaveBeenCalledTimes(1)
  expect(mock.mountCanvas).toHaveBeenCalledWith(canvas)

  // Switching auto -> webgpu on the same mounted canvas avoids remounting.
  expect(await owner.activateWebGpu('webgpu', canvas)).toBe('webgpu')
  expect(mock.mountCanvas).toHaveBeenCalledTimes(1)

  expect(await owner.activateWebGpu('webgl2', canvas)).toBe('webgl2')
  expect(owner.getActiveBackend()).toBe('webgl2')
  expect(mock.unmountCanvas).toHaveBeenCalledTimes(1)

  // Re-activating mounts again and dispose unmounts cleanly.
  expect(await owner.activateWebGpu('webgpu', canvas)).toBe('webgpu')
  expect(mock.mountCanvas).toHaveBeenCalledTimes(2)
  owner.dispose()
  expect(mock.unmountCanvas).toHaveBeenCalledTimes(2)
})

it('falls back automatically to WebGL2 when navigator.gpu is absent or mountCanvas returns false or throws', async () => {
  state.createLayer.mockReturnValue({
    setup: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn(),
  })
  const canvas = {} as HTMLCanvasElement

  // 1. navigator.gpu absent -> never touches mountCanvas.
  vi.stubGlobal('navigator', {})
  const noGpuMock = createBridgeMock(true)
  state.webgpu = noGpuMock.bridge
  const noGpuOwner = install()
  expect(await noGpuOwner.activateWebGpu('auto', canvas)).toBe('webgl2')
  expect(await noGpuOwner.activateWebGpu('webgpu', canvas)).toBe('webgl2')
  expect(noGpuMock.mountCanvas).not.toHaveBeenCalled()
  noGpuOwner.dispose()

  // 2. mountCanvas resolves false -> fallback to WebGL2.
  vi.stubGlobal('navigator', { gpu: { requestAdapter: vi.fn() } })
  const falseMock = createBridgeMock(false)
  state.webgpu = falseMock.bridge
  const falseOwner = install()
  expect(await falseOwner.activateWebGpu('auto', canvas)).toBe('webgl2')
  expect(falseOwner.getActiveBackend()).toBe('webgl2')
  expect(falseMock.mountCanvas).toHaveBeenCalledTimes(1)
  falseOwner.dispose()

  // 3. mountCanvas rejects -> warn and fallback to WebGL2.
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const throwMock = createBridgeMock(async () => {
    throw new Error('adapter lost')
  })
  state.webgpu = null
  state.createWebGpuController = () => throwMock.bridge
  const throwOwner = install()
  expect(await throwOwner.activateWebGpu('webgpu', canvas)).toBe('webgl2')
  expect(throwOwner.getActiveBackend()).toBe('webgl2')
  expect(warn).toHaveBeenCalledOnce()
  throwOwner.dispose()
})

it('unmounts stale async mount resolutions and detects runtime WebGPU deactivation', async () => {
  vi.stubGlobal('navigator', { gpu: { requestAdapter: vi.fn() } })
  let finishMount!: (ok: boolean) => void
  const mock = createBridgeMock(
    () =>
      new Promise<boolean>((resolve) => {
        finishMount = resolve
      })
  )
  state.webgpu = mock.bridge
  state.createLayer.mockReturnValue({
    setup: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn(),
  })
  const owner = install()
  const canvas = {} as HTMLCanvasElement

  const pending = owner.activateWebGpu('auto', canvas)
  // User switches back to WebGL2 while requestAdapter/mountCanvas is still in flight.
  expect(await owner.activateWebGpu('webgl2', canvas)).toBe('webgl2')
  finishMount(true)
  expect(await pending).toBe('webgl2')
  expect(mock.unmountCanvas).toHaveBeenCalledTimes(1)
  expect(owner.getActiveBackend()).toBe('webgl2')

  // Runtime device loss flips bridge.active to false.
  const liveMock = createBridgeMock(true)
  state.webgpu = liveMock.bridge
  const liveOwner = install()
  expect(await liveOwner.activateWebGpu('auto', canvas)).toBe('webgpu')
  liveMock.setActive(false)
  expect(liveOwner.getActiveBackend()).toBe('webgl2')
  expect(liveMock.unmountCanvas).toHaveBeenCalledTimes(1)
})

it('collects dual-canvas world roots and temporarily hides only visible roots during WebGL overlay draw', () => {
  const terrain = new Group()
  const decorA = new Group()
  const decorB = new Group()
  const grass = new Group()
  const sky = new Group()
  const furniture = new Group()
  sky.visible = true
  furniture.visible = true

  const input = {
    terrainEnabled: true,
    terrainError: null,
    terrainObject: terrain,
    terrainDecorObjects: [decorA, decorB],
    grassObject: grass,
    skyRoot: sky,
    furnitureRoot: furniture,
  }

  expect(collectWebGpuSyncRoots(input)).toEqual([terrain, decorA, decorB, grass, sky])
  expect(collectWebGlHiddenRoots(input)).toEqual([terrain, decorA, decorB, grass, sky, furniture])

  // Hidden sky and disabled terrain are excluded from WebGPU sync roots.
  sky.visible = false
  expect(collectWebGpuSyncRoots({ ...input, terrainEnabled: false })).toEqual([grass])
  expect(collectWebGpuSyncRoots({ ...input, terrainError: 'failed' })).toEqual([terrain, grass])

  // Originally hidden roots stay hidden; originally visible roots hide during draw and restore even on throw.
  sky.visible = false
  furniture.visible = true
  let insideStates: boolean[] = []
  expect(() =>
    withWebGlWorldHidden([terrain, sky, furniture], () => {
      insideStates = [terrain.visible, sky.visible, furniture.visible]
      throw new Error('overlay draw failed')
    })
  ).toThrow('overlay draw failed')
  expect(insideStates).toEqual([false, false, false])
  expect([terrain.visible, sky.visible, furniture.visible]).toEqual([true, false, true])
})

it('forwards shadingQuality, antiAliasing, shadowDistance, localLighting, and renderBackend during installFurnitureRender', () => {
  const mock = createBridgeMock(true)
  state.webgpu = mock.bridge
  state.createLayer.mockReturnValue({
    setup: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn(),
  })
  const owner = installFurnitureRender(
    {
      renderBackend: 'webgl2',
      antiAliasing: 'taa',
      shadowDistance: 'ultra',
      localLighting: 'high',
    } as RenderContextOptions,
    {
      shadingQuality: 'performance',
    }
  )
  owners.push(owner)
  expect(state.createRenderContext).toHaveBeenCalledWith(
    expect.objectContaining({ renderBackend: 'webgl2' })
  )
  expect(mock.bridge.setQuality).toHaveBeenCalledWith('performance')
  expect(mock.bridge.setAntiAliasing).toHaveBeenCalledWith('taa')
  expect(mock.bridge.setShadowDistance).toHaveBeenCalledWith('ultra')
  expect(mock.bridge.setLocalLighting).toHaveBeenCalledWith('high')
})

it('forwards prepareForWebGl2 to layer after awaiting setup, falls back to prepareScene, and respects stale/dispose', async () => {
  let finishSetup!: () => void
  const layerPrepareForWebGl2 = vi.fn(
    async (
      isStale: () => boolean,
      onProgress?: (completed: number, total: number, phase: WebGl2PreparePhase) => void
    ) => {
      onProgress?.(1, 3, 'network')
      onProgress?.(2, 3, 'shaders')
      onProgress?.(3, 3, 'shadows')
      return !isStale()
    }
  )
  state.createLayer.mockReturnValue({
    setup: vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishSetup = resolve
        })
    ),
    prepareForWebGl2: layerPrepareForWebGl2,
    dispose: vi.fn(),
  })

  const owner = install()
  const phases: Array<[number, number, WebGl2PreparePhase]> = []
  const task = owner.prepareForWebGl2(
    () => false,
    (completed, total, phase) => phases.push([completed, total, phase])
  )
  expect(layerPrepareForWebGl2).not.toHaveBeenCalled()
  finishSetup()
  expect(await task).toBe(true)
  expect(layerPrepareForWebGl2).toHaveBeenCalledTimes(1)
  expect(state.prepareScene).not.toHaveBeenCalled()
  expect(phases).toEqual([
    [1, 3, 'network'],
    [2, 3, 'shaders'],
    [3, 3, 'shadows'],
  ])

  // Immediately returns false when already stale or disposed.
  expect(await owner.prepareForWebGl2(() => true)).toBe(false)
  expect(layerPrepareForWebGl2).toHaveBeenCalledTimes(1)
  owner.dispose()
  expect(await owner.prepareForWebGl2(() => false)).toBe(false)
  expect(layerPrepareForWebGl2).toHaveBeenCalledTimes(1)

  // Falls back to context.prepareScene when layer.prepareForWebGl2 is absent.
  state.createLayer.mockReturnValue({
    setup: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn(),
  })
  const fallbackOwner = install()
  const progress = vi.fn()
  expect(await fallbackOwner.prepareForWebGl2(() => false, progress)).toBe(true)
  expect(state.prepareScene).toHaveBeenCalledTimes(1)
  expect(state.prepareScene).toHaveBeenCalledWith(expect.any(Function), progress)
})

it('runs staged WebGPU -> WebGL2 transition without unmounting early, cancels cleanly when stale, and falls back on error', async () => {
  const order: string[] = []
  const progressLog: Array<[number, number, WebGl2PreparePhase, number | undefined]> = []
  let stale = false

  // 1. Happy path: syncEnvironment -> prepareForWebGl2 (progress) -> commitSwitch -> finishLoading.
  const ok = await runWebGl2BackendSwitch({
    isStale: () => stale,
    syncEnvironment: () => order.push('syncEnv'),
    prepareForWebGl2: async (_isStale, onProgress) => {
      order.push('prepareStart')
      onProgress?.(1, 2, 'network')
      onProgress?.(2, 4, 'shaders')
      onProgress?.(4, 4, 'shadows')
      order.push('prepareEnd')
      return true
    },
    commitSwitch: async () => {
      order.push('commitSwitch')
    },
    startLoading: () => {
      order.push('startLoading')
      return 7
    },
    onProgress: (completed, total, phase, session) =>
      progressLog.push([completed, total, phase, session]),
    finishLoading: (session) => order.push(`finish:${session}`),
    cancelLoading: (session) => order.push(`cancel:${session}`),
    failLoading: (_error, session) => order.push(`fail:${session}`),
  })
  expect(ok).toBe(true)
  expect(order).toEqual([
    'startLoading',
    'syncEnv',
    'prepareStart',
    'prepareEnd',
    'commitSwitch',
    'finish:7',
  ])
  expect(progressLog).toEqual([
    [1, 2, 'network', 7],
    [2, 4, 'shaders', 7],
    [4, 4, 'shadows', 7],
  ])

  // 2. Stale mid-flight (user switched back to WebGPU): never calls commitSwitch, cancels loading.
  let finishPrepare!: (ready: boolean) => void
  const commitWhenStale = vi.fn(async () => {})
  const cancelWhenStale = vi.fn()
  const finishWhenStale = vi.fn()
  const staleProgress = vi.fn()
  const pendingSwitch = runWebGl2BackendSwitch({
    isStale: () => stale,
    prepareForWebGl2: (_isStale, onProgress) =>
      new Promise<boolean>((resolve) => {
        finishPrepare = (ready) => {
          onProgress?.(1, 1, 'shaders')
          resolve(ready)
        }
      }),
    commitSwitch: commitWhenStale,
    startLoading: () => 8,
    onProgress: staleProgress,
    finishLoading: finishWhenStale,
    cancelLoading: cancelWhenStale,
    failLoading: vi.fn(),
  })
  stale = true
  finishPrepare(true)
  expect(await pendingSwitch).toBe(false)
  expect(staleProgress).not.toHaveBeenCalled()
  expect(commitWhenStale).not.toHaveBeenCalled()
  expect(finishWhenStale).not.toHaveBeenCalled()
  expect(cancelWhenStale).toHaveBeenCalledWith(8)

  // 3. Preparation throws: reports failure via failLoading and still commits WebGL2 fallback.
  stale = false
  const boom = new Error('gl3 pack failed')
  const failLoading = vi.fn()
  const commitFallback = vi.fn(async () => {})
  const failed = await runWebGl2BackendSwitch({
    isStale: () => stale,
    prepareForWebGl2: async () => {
      throw boom
    },
    commitSwitch: commitFallback,
    startLoading: () => 9,
    onProgress: vi.fn(),
    finishLoading: vi.fn(),
    cancelLoading: vi.fn(),
    failLoading,
  })
  expect(failed).toBe(false)
  expect(failLoading).toHaveBeenCalledWith(boom, 9)
  expect(commitFallback).toHaveBeenCalledTimes(1)
})

it('passes through offscreen WebGPU bridge methods, getSharedAssets, and offscreen pool releaser state', async () => {
  vi.stubGlobal('navigator', { gpu: { requestAdapter: vi.fn() } })
  const sharedToken = { cacheTag: 'shared-assets' }
  const renderOffscreenFrame = vi.fn(async () => null)
  const releaseOffscreenResources = vi.fn()
  const mock = createBridgeMock(true)
  mock.bridge.renderOffscreenFrame = renderOffscreenFrame
  mock.bridge.releaseOffscreenResources = releaseOffscreenResources
  state.webgpu = mock.bridge
  state.createLayer.mockReturnValue({
    setup: vi.fn().mockResolvedValue(undefined),
    getSharedAssets: vi.fn(() => sharedToken),
    dispose: vi.fn(),
  })

  const owner = install()
  await readyFurnitureRender()
  expect(furnitureRender.value?.getSharedAssets?.()).toBe(sharedToken)

  const canvas = {} as HTMLCanvasElement
  expect(await owner.activateWebGpu('auto', canvas)).toBe('webgpu')
  await owner.webgpu?.renderOffscreenFrame?.({
    roots: [],
    camera: {} as any,
    width: 640,
    height: 360,
  })
  expect(renderOffscreenFrame).toHaveBeenCalledTimes(1)

  // Unmounting WebGPU releases offscreen GPU resources before unmounting the canvas.
  owner.deactivateWebGpu()
  expect(releaseOffscreenResources).toHaveBeenCalledTimes(1)

  // Offscreen render cache registry dispatches to registered releaser and tracks count.
  offscreenRenderPoolCount.value = 2
  const releaser = vi.fn(() => {
    offscreenRenderPoolCount.value = 0
  })
  registerOffscreenRenderReleaser(releaser)
  releaseOffscreenRenderCache()
  expect(releaser).toHaveBeenCalledTimes(1)
  expect(offscreenRenderPoolCount.value).toBe(0)
  registerOffscreenRenderReleaser(null)
})

it('syncs scale frames and gameDataStore catalog from layer.setup() when loadFurnitureDB has not populated it', async () => {
  const configs = [
    { id: 1170000663, root_offset: { x: -100, y: -100, z: 200 }, meshes: [] },
    { id: 1170000705, directScale: true, root_offset: { x: 0, y: 0, z: 0 }, meshes: [] },
  ]
  const createMockLayer = () => ({
    setup: vi.fn().mockResolvedValue(undefined),
    getSharedAssets: vi.fn(() => ({ configs })),
    dispose: vi.fn(),
  })

  // Without Pinia: still populates furnitureScale frames directly.
  state.createLayer.mockReturnValueOnce(createMockLayer())
  const standalone = install()
  await readyFurnitureRender()
  expect(getScalePivot(1170000663)).toEqual({ x: -100, y: -100, z: 200 })
  expect(usesDirectScale(1170000705)).toBe(true)
  standalone.dispose()

  // With Pinia: recovers gameDataStore after an unloaded/failed loadFurnitureDB without double-bumping.
  setFurnitureScaleFrames(new Map())
  setActivePinia(createPinia())
  const gameDataStore = useGameDataStore()
  gameDataStore.furnitureDBError = 'network hiccup'
  expect(gameDataStore.furnitureDBRevision).toBe(0)

  state.createLayer.mockReturnValueOnce(createMockLayer())
  const owner = install()
  await readyFurnitureRender()
  expect(gameDataStore.isFurnitureDBLoaded).toBe(true)
  expect(gameDataStore.furnitureDBError).toBeNull()
  expect(gameDataStore.furnitureDBRevision).toBe(1)
  expect(gameDataStore.getFurnitureModelConfig(1170000663)?.root_offset).toEqual({
    x: -100,
    y: -100,
    z: 200,
  })
  expect(getScalePivot(1170000663)).toEqual({ x: -100, y: -100, z: 200 })
  expect(usesDirectScale(1170000705)).toBe(true)

  // Subsequent layer setup when already loaded does not trigger another revision bump.
  owner.dispose()
  state.createLayer.mockReturnValueOnce(createMockLayer())
  install()
  await readyFurnitureRender()
  expect(gameDataStore.furnitureDBRevision).toBe(1)
})
