import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, ref } from 'vue'
import {
  Box3,
  BoxGeometry,
  Color,
  Group,
  InstancedMesh,
  Matrix4,
  MeshBasicMaterial,
  Vector3,
} from 'three'
import type {
  FurnitureInstance,
  FurnitureLayer,
  FurnitureSharedAssets,
  RenderContext,
  WebGpuOffscreenRenderRequest,
} from '@nuan5-pro/render'
import type { AnalysisRenderSnapshot } from '@/lib/sceneAnalysis/images'
import { createOffscreenSchemePool } from '@/composables/viewport/offscreenSchemePool'
import { frameAnalysisCamera } from '@/composables/viewport/sceneCapture'
import { SLIDE_PATH_GAME_ID } from '@/lib/geometry/slidePath'
import { makeAppItem } from '../../fixtures/item'

import { captureTime, sceneEnvironment } from '../../fixtures/sceneEnvironment'

function createFakeCanvasEnv() {
  const fillText = vi.fn()
  const fillRect = vi.fn()
  const putImageData = vi.fn()
  const context = {
    font: '',
    fillStyle: '',
    drawImage: vi.fn(),
    createImageData: (w: number, h: number) => ({
      width: w,
      height: h,
      data: new Uint8ClampedArray(w * h * 4),
    }),
    putImageData,
    measureText: (text: string) => ({ width: text.length * 8 }),
    fillRect,
    fillText,
  }
  vi.stubGlobal('document', {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => context,
      toBlob: (cb: (blob: Blob) => void) => cb(new Blob(['png'], { type: 'image/png' })),
    }),
  })
  return { fillText, fillRect, putImageData }
}

function createFakeOffscreenLayer(schemeId: string) {
  const root = new Group()
  root.name = `offscreen-${schemeId}`
  const geometry = new BoxGeometry(20, 20, 20)
  geometry.computeBoundingBox()
  const material = new MeshBasicMaterial()
  const mesh = new InstancedMesh(geometry, material, 8)
  mesh.setColorAt(0, new Color(1, 1, 1))
  root.add(mesh)

  const records = new Map<string, { assetId: number; index: number }>()
  const loadedBounds = new Map<number, Box3>()
  const replaceAll = vi.fn(async (instances: readonly FurnitureInstance[]) => {
    records.clear()
    instances.forEach((inst, index) => {
      records.set(inst.id, { assetId: inst.assetId, index })
      loadedBounds.set(inst.assetId, geometry.boundingBox!.clone())
    })
  })
  const upsert = vi.fn(async (instances: readonly FurnitureInstance[]) => {
    for (const inst of instances) {
      records.set(inst.id, { assetId: inst.assetId, index: records.size })
      loadedBounds.set(inst.assetId, geometry.boundingBox!.clone())
    }
  })
  const remove = vi.fn((ids: readonly string[]) => {
    for (const id of ids) records.delete(id)
  })
  const updateMatrices = vi.fn()
  const updateDyes = vi.fn()
  const setInstanceState = vi.fn(() => true)
  const load = vi.fn(async (assetIds: readonly number[]) => {
    for (const id of assetIds) loadedBounds.set(id, geometry.boundingBox!.clone())
  })
  const setTiers = vi.fn(async () => {})
  const flush = vi.fn()
  const beginRender = vi.fn()
  const endRender = vi.fn()
  const dispose = vi.fn(() => {
    geometry.dispose()
    material.dispose()
    mesh.dispose()
  })

  const layer = {
    root,
    batches: new Map([[101, mesh]]),
    getConfig: (id: number) =>
      id === 9999 ? undefined : { id, customData: new Uint32Array(4), colorings: {} },
    getInstance: (id: string) => {
      const rec = records.get(id)
      return rec ? { mesh, index: rec.index } : undefined
    },
    getModelBounds: (id: number) => loadedBounds.get(id)?.clone() ?? null,
    getLocalLights: () => [{ id: 'lamp-1', intensity: 500 }],
    load,
    setTiers,
    replaceAll,
    upsert,
    remove,
    updateMatrices,
    updateDyes,
    setInstanceState,
    flush,
    beginRender,
    endRender,
    dispose,
  } as unknown as FurnitureLayer

  return {
    schemeId,
    layer,
    mesh,
    load,
    setTiers,
    replaceAll,
    upsert,
    remove,
    updateMatrices,
    updateDyes,
    setInstanceState,
    flush,
    beginRender,
    endRender,
    dispose,
  }
}

beforeEach(() => {
  createFakeCanvasEnv()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('offscreenSchemePool LRU, eviction & WebGPU offscreen rendering', () => {
  it('enforces LRU pool limit, evicts on limit reduction, closes schemes automatically, and supports manual clearAll', async () => {
    const poolLimit = ref(2)
    const openSchemes = ref(['sA', 'sB', 'sC'])
    const createdLayers: ReturnType<typeof createFakeOffscreenLayer>[] = []
    const foregroundClearUnused = vi.fn()
    const sharedCacheClearUnused = vi.fn()
    const releaseOffscreenResources = vi.fn()
    const fakeContext = {} as RenderContext
    const sharedToken = {
      tag: 'shared-assets',
      assetCache: { clearUnused: sharedCacheClearUnused },
    } as unknown as FurnitureSharedAssets
    const createLayerSpy = vi.fn((_ctx, opts) => {
      expect(opts.offscreen).toBe(true)
      expect(opts.sharedAssets).toBe(sharedToken)
      const created = createFakeOffscreenLayer(`layer-${createdLayers.length + 1}`)
      createdLayers.push(created)
      return created.layer
    })

    const pool = createOffscreenSchemePool({
      getForegroundLayer: () =>
        ({
          getSharedAssets: () => sharedToken,
          getModelBounds: () => null,
          clearUnused: foregroundClearUnused,
        }) as unknown as FurnitureLayer,
      getRenderContext: () => fakeContext,
      getWebGpuBridge: () => ({
        isActive: () => true,
        releaseOffscreenResources,
      }),
      getPoolLimit: () => poolLimit.value,
      getOpenSchemeIds: () => openSchemes.value,
      getTiers: () => ({ model: 'lite', material: 'lite' }),
      createLayer: createLayerSpy,
      frameCamera: (corners, settings, aspect, bounds) =>
        frameAnalysisCamera(corners, settings, aspect, bounds),
    })

    const signal = new AbortController().signal
    const itemA = [makeAppItem({ internalId: 'a1', gameId: 101 })]
    const itemB = [makeAppItem({ internalId: 'b1', gameId: 101 })]
    const itemC = [makeAppItem({ internalId: 'c1', gameId: 101 })]

    // Populate sA and sB -> pool size 2; setTiers enforces configured tiers once per layer before load/replaceAll.
    const leaseA = await pool.acquireSyncedLayer('sA', itemA, signal)
    leaseA.release()
    const leaseB = await pool.acquireSyncedLayer('sB', itemB, signal)
    leaseB.release()
    expect(pool.poolCount.value).toBe(2)
    expect(createdLayers).toHaveLength(2)
    expect(createdLayers[0]!.setTiers).toHaveBeenCalledOnce()
    expect(createdLayers[0]!.setTiers).toHaveBeenCalledWith(
      { model: 'lite', material: 'lite' },
      { signal }
    )
    expect(createdLayers[0]!.setTiers.mock.invocationCallOrder[0]!).toBeLessThan(
      createdLayers[0]!.load.mock.invocationCallOrder[0]!
    )
    expect(sharedCacheClearUnused).not.toHaveBeenCalled()
    expect(foregroundClearUnused).not.toHaveBeenCalled()

    // Touch sA (now MRU, setTiers stays once) then add sC -> sB (LRU) is evicted and only shared assetCache is pruned.
    ;(await pool.acquireSyncedLayer('sA', itemA, signal)).release()
    expect(createdLayers[0]!.setTiers).toHaveBeenCalledOnce()
    ;(await pool.acquireSyncedLayer('sC', itemC, signal)).release()
    expect(pool.poolCount.value).toBe(2)
    expect(createdLayers[1]!.dispose).toHaveBeenCalledOnce()
    expect(createdLayers[0]!.dispose).not.toHaveBeenCalled()
    expect(sharedCacheClearUnused).toHaveBeenCalledTimes(1)
    expect(foregroundClearUnused).not.toHaveBeenCalled()

    // Closing sC tab immediately evicts sC and prunes only unreferenced shared assetCache entries.
    openSchemes.value = ['sA', 'sB']
    await nextTick()
    expect(pool.poolCount.value).toBe(1)
    expect(createdLayers[2]!.dispose).toHaveBeenCalledOnce()
    expect(sharedCacheClearUnused).toHaveBeenCalledTimes(2)
    expect(foregroundClearUnused).not.toHaveBeenCalled()

    // Decreasing limit to 0 evicts remaining entries, prunes shared assetCache, and releases WebGPU offscreen resources.
    poolLimit.value = 0
    await nextTick()
    expect(pool.poolCount.value).toBe(0)
    expect(createdLayers[0]!.dispose).toHaveBeenCalledOnce()
    expect(sharedCacheClearUnused).toHaveBeenCalledTimes(3)
    expect(foregroundClearUnused).not.toHaveBeenCalled()
    expect(releaseOffscreenResources).toHaveBeenCalledOnce()

    // With limit = 0, layers are transient and immediately disposed + shared assetCache pruned + GPU targets released on release().
    const transient = await pool.acquireSyncedLayer('sA', itemA, signal)
    expect(pool.poolCount.value).toBe(0)
    expect(createdLayers[3]!.dispose).not.toHaveBeenCalled()
    transient.release()
    expect(createdLayers[3]!.dispose).toHaveBeenCalledOnce()
    expect(sharedCacheClearUnused).toHaveBeenCalledTimes(4)
    expect(foregroundClearUnused).not.toHaveBeenCalled()
    expect(releaseOffscreenResources).toHaveBeenCalledTimes(2)

    // Calling clearAll() on an empty pool must NOT touch foreground or shared asset caches.
    pool.clearAll()
    expect(sharedCacheClearUnused).toHaveBeenCalledTimes(4)
    expect(foregroundClearUnused).not.toHaveBeenCalled()
    expect(releaseOffscreenResources).toHaveBeenCalledTimes(3)

    // Manual clearAll with pooled entries disposes them, prunes shared assetCache, and leaves foreground idle cache intact.
    poolLimit.value = 2
    await nextTick()
    ;(await pool.acquireSyncedLayer('sA', itemA, signal)).release()
    expect(pool.poolCount.value).toBe(1)
    pool.clearAll()
    expect(pool.poolCount.value).toBe(0)
    expect(createdLayers[4]!.dispose).toHaveBeenCalledOnce()
    expect(sharedCacheClearUnused).toHaveBeenCalledTimes(5)
    expect(foregroundClearUnused).not.toHaveBeenCalled()
    expect(releaseOffscreenResources).toHaveBeenCalledTimes(4)

    pool.dispose()
    expect(foregroundClearUnused).not.toHaveBeenCalled()
  })

  it('pins active entries against mid-flight eviction/clearAll, recovers from failed incremental sync, filters unsupported gameIds, and honors economy AO & transient grass cleanup', async () => {
    const poolLimit = ref(1)
    const quality = ref<'original' | 'economy'>('economy')
    const createdLayers: ReturnType<typeof createFakeOffscreenLayer>[] = []
    const releaseGrassAsset = vi.fn()
    const releaseOffscreenResources = vi.fn()
    const clearUnused = vi.fn()

    const capturedRequests: WebGpuOffscreenRenderRequest[] = []
    let finishInFlightDraw!: () => void
    const renderOffscreenFrame = vi.fn(
      (req: WebGpuOffscreenRenderRequest) =>
        new Promise<{ width: number; height: number; data: Uint8ClampedArray }>((resolve) => {
          capturedRequests.push(req)
          const done = () =>
            resolve({
              width: req.width,
              height: req.height,
              data: new Uint8ClampedArray(req.width * req.height * 4).fill(128),
            })
          if (capturedRequests.length === 1) finishInFlightDraw = done
          else done()
        })
    )

    const pool = createOffscreenSchemePool({
      getForegroundLayer: () =>
        ({
          getModelBounds: () => null,
          clearUnused,
        }) as unknown as FurnitureLayer,
      getRenderContext: () => ({}) as RenderContext,
      getWebGpuBridge: () => ({
        isActive: () => true,
        renderOffscreenFrame,
        releaseOffscreenResources,
      }),
      getPoolLimit: () => poolLimit.value,
      getShadingQuality: () => quality.value,
      createLayer: () => {
        const created = createFakeOffscreenLayer(`pinned-${createdLayers.length + 1}`)
        createdLayers.push(created)
        return created.layer
      },
      acquireGrassAsset: vi.fn(async () => ({ hasMoundPatches: false, kernels: {} }) as never),
      releaseGrassAsset,
      buildGrassPayload: vi.fn(
        () => ({ terrainEnabled: false, grassLods: [], moundBatches: [], kernels: {} }) as never
      ),
      frameCamera: (corners, settings, aspect, bounds) =>
        frameAnalysisCamera(corners, settings, aspect, bounds),
    })

    const signal = new AbortController().signal
    const validItem = makeAppItem({ internalId: 'ok', gameId: 101, instanceId: 1 })
    const unknownItem = makeAppItem({ internalId: 'bad', gameId: 9999, instanceId: 2 })
    const snapshot: AnalysisRenderSnapshot = {
      snapshotId: 'snap-pin',
      items: [
        {
          itemId: 'ok',
          gameId: 101,
          worldMatrix: new Matrix4().toArray(),
          points: null,
          bounds: {
            source: 'model-aabb',
            min: { x: -10, y: -10, z: -10 },
            max: { x: 10, y: 10, z: 10 },
          },
        },
        {
          itemId: 'bad',
          gameId: 9999,
          worldMatrix: new Matrix4().toArray(),
          points: null,
          bounds: {
            source: 'furniture-size',
            min: { x: 20, y: 0, z: 0 },
            max: { x: 30, y: 10, z: 10 },
          },
        },
      ],
    }

    // 1. Start WebGPU offscreen render in economy quality + unsupported gameId 9999.
    const inFlight = pool.renderWebGpuOffscreen(
      snapshot,
      {
        schemeId: 'bg-pin',
        schemeItems: [validItem, unknownItem],
        itemIds: ['ok', 'bad'],
        width: 128,
        height: 128,
      },
      { signal, assertCurrent: () => {} },
      { ...sceneEnvironment(), antiAliasing: 'off' }
    )
    await vi.waitFor(() => expect(capturedRequests).toHaveLength(1))

    // Unsupported gameId 9999 must not be passed to layer.load().
    expect(createdLayers[0]!.load).toHaveBeenCalledWith([101], { signal })
    // 125% sampling with AA disabled, and no AO in the effective environment.
    expect(capturedRequests[0]).toMatchObject({ ao: false, width: 160, height: 160 })

    // Calling clearAll() while draw is in flight must NOT dispose the pinned layer or GPU resources yet.
    pool.clearAll()
    expect(pool.poolCount.value).toBe(0)
    expect(createdLayers[0]!.dispose).not.toHaveBeenCalled()
    expect(releaseGrassAsset).not.toHaveBeenCalled()
    expect(releaseOffscreenResources).not.toHaveBeenCalled()

    // Finishing the in-flight draw unpins, disposes the retired layer, and releases grass + GPU targets.
    finishInFlightDraw()
    const out = await inFlight
    expect(out?.details).toMatchObject({
      renderedItemIds: ['ok'],
      missingItemIds: ['bad'],
    })
    expect(createdLayers[0]!.dispose).toHaveBeenCalledOnce()
    expect(releaseGrassAsset).toHaveBeenCalledOnce()
    expect(releaseOffscreenResources).toHaveBeenCalledOnce()

    // 2. Failed incremental sync (remove + throwing upsert) must recover via replaceAll on next render.
    const firstLease = await pool.acquireSyncedLayer('bg-recover', [validItem], signal)
    firstLease.release()
    const layer2 = createdLayers[1]!
    expect(layer2.replaceAll).toHaveBeenCalledTimes(1)

    const replacement = makeAppItem({ internalId: 'ok2', gameId: 101, instanceId: 3 })
    layer2.upsert.mockRejectedValueOnce(new Error('network blip'))
    await expect(pool.acquireSyncedLayer('bg-recover', [replacement], signal)).rejects.toThrow(
      'network blip'
    )
    expect(layer2.remove).toHaveBeenCalledWith(['ok'])

    // Next sync must run replaceAll instead of assuming previous items remain synced.
    const recoveredLease = await pool.acquireSyncedLayer(
      'bg-recover',
      [validItem, replacement],
      signal
    )
    recoveredLease.release()
    expect(layer2.replaceAll).toHaveBeenCalledTimes(2)

    pool.dispose()
  })

  it('inherits editor lighting, samples before labeling, and updates instances incrementally', async () => {
    const fakeLayer = createFakeOffscreenLayer('bg-1')
    const capturedRequests: WebGpuOffscreenRenderRequest[] = []
    const renderOffscreenFrame = vi.fn(async (req: WebGpuOffscreenRenderRequest) => {
      capturedRequests.push(req)
      return {
        width: req.width,
        height: req.height,
        data: new Uint8ClampedArray(req.width * req.height * 4).fill(200),
      }
    })
    const grassAsset = { hasMoundPatches: false, kernels: {} } as never
    const acquireGrassAsset = vi.fn(async () => grassAsset)
    const moundPayload = {
      terrainEnabled: false,
      grassLods: [],
      moundBatches: [],
      kernels: {},
    } as never
    const buildGrassPayload = vi.fn(() => moundPayload)

    const pool = createOffscreenSchemePool({
      getForegroundLayer: () => ({ getModelBounds: () => null }) as unknown as FurnitureLayer,
      getRenderContext: () => ({}) as RenderContext,
      getWebGpuBridge: () => ({
        isActive: () => true,
        renderOffscreenFrame,
      }),
      createLayer: () => fakeLayer.layer,
      acquireGrassAsset,
      buildGrassPayload,
      frameCamera: (corners, settings, aspect, bounds) =>
        frameAnalysisCamera(corners, settings, aspect, bounds),
    })

    const item1 = makeAppItem({ internalId: 'i1', gameId: 101, instanceId: 42, x: 0, y: 0, z: 0 })
    const snapshot: AnalysisRenderSnapshot = {
      snapshotId: 'snap-1',
      items: [
        {
          itemId: 'i1',
          gameId: 101,
          worldMatrix: new Matrix4().toArray(),
          points: null,
          bounds: {
            source: 'model-aabb',
            min: { x: -10, y: -10, z: -10 },
            max: { x: 10, y: 10, z: 10 },
          },
        },
      ],
    }
    const task = { signal: new AbortController().signal, assertCurrent: () => {} }

    const terrain = new Group()
    const environment = sceneEnvironment()
    environment.roots.push(terrain)
    const studioOut = await pool.renderWebGpuOffscreen(
      snapshot,
      {
        schemeId: 'bg-1',
        schemeItems: [item1],
        itemIds: ['i1'],
        width: 256,
        height: 256,
        color: '#ff0000',
        labels: { i1: '42' },
      },
      task,
      environment
    )
    expect(studioOut).toMatchObject({ width: 256, height: 256 })
    expect(capturedRequests[0]!.roots).toContain(terrain)
    expect(fakeLayer.flush).toHaveBeenCalledOnce()
    expect(fakeLayer.beginRender).toHaveBeenCalledOnce()
    expect(fakeLayer.endRender).toHaveBeenCalledOnce()
    expect(acquireGrassAsset).toHaveBeenCalledOnce()
    expect(buildGrassPayload).toHaveBeenCalledOnce()
    expect(capturedRequests[0]).toMatchObject({
      width: 384,
      height: 384,
      quality: 'original',
      lights: false,
      localLightingTier: 'off',
      shadows: false,
      shadowDistance: 'far',
      ao: false,
      antiAliasing: 'off',
      postProcess: { fxaaEnabled: false },
      localLights: [],
      grassPayload: moundPayload,
      signal: task.signal,
    })
    expect(capturedRequests[0]!.env).toBeUndefined()
    expect(capturedRequests[0]!.outputUniforms).toBeUndefined()
    // Per-panel color tint must be restored to white after render.
    const restoredColor = new Color()
    fakeLayer.mesh.getColorAt(0, restoredColor)
    expect(restoredColor.toArray()).toEqual([1, 1, 1])

    const movedItem = { ...item1, x: 50 }
    const night = captureTime(1320)
    const homeOut = await pool.renderWebGpuOffscreen(
      snapshot,
      {
        schemeId: 'bg-1',
        schemeItems: [movedItem],
        itemIds: ['i1'],
        width: 256,
        height: 256,
      },
      task,
      {
        ...environment,
        override: night,
        todMinute: 1320,
        antiAliasing: 'taa',
        localLightingTier: 'standard',
        shadows: true,
        shadowDistance: 'standard',
        ao: true,
        grassEnabled: false,
      }
    )
    expect(homeOut?.details.backend).toBe('webgpu-offscreen')
    expect(fakeLayer.replaceAll).toHaveBeenCalledTimes(1)
    expect(fakeLayer.updateMatrices).toHaveBeenCalledOnce()
    expect(acquireGrassAsset).toHaveBeenCalledTimes(1)
    expect(capturedRequests[1]!.env?.environmentMap).toBe(night.texture)
    expect(capturedRequests[1]!.outputUniforms).toBe(night.output)
    expect(capturedRequests[1]).toMatchObject({
      env: { todHour: 22, sunDirection: night.sample.sunDirectionWorld },
      postProcess: { toneMode: 3, fxaaEnabled: false },
      lights: true,
      width: 448,
      height: 448,
      antiAliasing: 'off',
      localLightingTier: 'standard',
      shadows: true,
      shadowDistance: 'standard',
      ao: true,
      grassPayload: null,
      localLights: [{ id: 'lamp-1', intensity: 500 }],
      signal: task.signal,
    })
    pool.dispose()
  })

  it('forwards splinePoints on slide-path items, diffs TempInfo.points via updateSplinePoints/upsert fallback, and skips schematic fallback when native spline is present', async () => {
    const fakeLayer = createFakeOffscreenLayer('bg-spline')
    const splineMesh = new InstancedMesh(new BoxGeometry(10, 10, 10), new MeshBasicMaterial(), 1)
    splineMesh.count = 1
    const splineMeshes = new Map<string, InstancedMesh>([['slide-1', splineMesh]])
    const updateSplinePoints = vi.fn(() => true)
    Object.assign(fakeLayer.layer, {
      updateSplinePoints,
      getSplineMeshes: () => splineMeshes,
    })

    const capturedRequests: WebGpuOffscreenRenderRequest[] = []
    const renderOffscreenFrame = vi.fn(async (req: WebGpuOffscreenRenderRequest) => {
      capturedRequests.push(req)
      return {
        width: req.width,
        height: req.height,
        data: new Uint8ClampedArray(req.width * req.height * 4).fill(200),
      }
    })

    const pool = createOffscreenSchemePool({
      getForegroundLayer: () => ({ getModelBounds: () => null }) as unknown as FurnitureLayer,
      getRenderContext: () => ({}) as RenderContext,
      getWebGpuBridge: () => ({
        isActive: () => true,
        renderOffscreenFrame,
      }),
      createLayer: () => fakeLayer.layer,
      frameCamera: (corners, settings, aspect, bounds) =>
        frameAnalysisCamera(corners, settings, aspect, bounds),
    })

    const signal = new AbortController().signal
    const slideV1 = makeAppItem({
      internalId: 'slide-1',
      gameId: SLIDE_PATH_GAME_ID,
      extra: {
        Scale: { X: 1, Y: 1, Z: 1 },
        AttachID: 0,
        TempInfo: {
          points: [
            [0, 0, 0],
            [0, 400, 0],
          ],
        },
      },
    })

    // 1. Initial replaceAll forwards splinePoints for SLIDE_PATH_GAME_ID.
    const lease1 = await pool.acquireSyncedLayer('bg-spline', [slideV1], signal)
    lease1.release()
    expect(fakeLayer.replaceAll).toHaveBeenCalledTimes(1)
    expect(fakeLayer.replaceAll).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          id: 'slide-1',
          assetId: SLIDE_PATH_GAME_ID,
          splinePoints: [
            [0, 0, 0],
            [0, 400, 0],
          ],
        }),
      ],
      { signal }
    )

    // 2. Re-syncing identical points is a no-op.
    const leaseSame = await pool.acquireSyncedLayer('bg-spline', [slideV1], signal)
    leaseSame.release()
    expect(updateSplinePoints).not.toHaveBeenCalled()
    expect(fakeLayer.upsert).not.toHaveBeenCalled()

    // 3. Editing TempInfo.points re-syncs incrementally via updateSplinePoints.
    const slideV2 = {
      ...slideV1,
      extra: {
        ...slideV1.extra,
        TempInfo: {
          points: [
            [0, 0, 0],
            [0, 600, 100],
          ],
        },
      },
    }
    const lease2 = await pool.acquireSyncedLayer('bg-spline', [slideV2], signal)
    lease2.release()
    expect(updateSplinePoints).toHaveBeenCalledTimes(1)
    expect(updateSplinePoints).toHaveBeenCalledWith(
      'slide-1',
      [
        [0, 0, 0],
        [0, 600, 100],
      ],
      expect.any(Matrix4)
    )

    // 4. WebGPU offscreen render renders native spline via layer.root without duplicate schematic segments.
    const snapshot: AnalysisRenderSnapshot = {
      snapshotId: 'snap-spline',
      items: [
        {
          itemId: 'slide-1',
          gameId: SLIDE_PATH_GAME_ID,
          worldMatrix: new Matrix4().toArray(),
          points: [
            { x: 0, y: 0, z: 0 },
            { x: 600, y: 0, z: 100 },
          ],
          bounds: {
            source: 'slide-path',
            min: { x: -100, y: -100, z: -100 },
            max: { x: 700, y: 100, z: 200 },
          },
        },
      ],
    }
    const environment = { ...sceneEnvironment(), grassEnabled: false }
    const out = await pool.renderWebGpuOffscreen(
      snapshot,
      {
        schemeId: 'bg-spline',
        schemeItems: [slideV2],
        itemIds: ['slide-1'],
        width: 128,
        height: 128,
      },
      { signal, assertCurrent: () => {} },
      environment
    )
    expect(out?.details).toMatchObject({
      renderedItemIds: ['slide-1'],
      missingItemIds: [],
      slidePaths: 'native',
    })
    expect(capturedRequests[0]!.roots).toEqual([fakeLayer.layer.root])

    // 5. Fallback when updateSplinePoints is absent: editing TempInfo.points re-syncs via upsert.
    delete (fakeLayer.layer as { updateSplinePoints?: unknown }).updateSplinePoints
    const slideV3 = {
      ...slideV2,
      extra: {
        ...slideV2.extra,
        TempInfo: {
          points: [
            [0, 0, 0],
            [0, 900, 150],
          ],
        },
      },
    }
    const lease3 = await pool.acquireSyncedLayer('bg-spline', [slideV3], signal)
    lease3.release()
    expect(fakeLayer.upsert).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          id: 'slide-1',
          splinePoints: [
            [0, 0, 0],
            [0, 900, 150],
          ],
        }),
      ],
      { signal }
    )

    splineMesh.geometry.dispose()
    ;(splineMesh.material as MeshBasicMaterial).dispose()
    splineMesh.dispose()
    pool.dispose()
  })

  it('rejects zero-count degenerate spline meshes and isolates slide-path preload failures to schematic fallback', async () => {
    const fakeLayer = createFakeOffscreenLayer('bg-spline-fallback')
    const emptyRoadMesh = new InstancedMesh(new BoxGeometry(10, 10, 10), new MeshBasicMaterial(), 1)
    emptyRoadMesh.count = 0
    const splineMeshes = new Map<string, InstancedMesh>([['slide-degenerate', emptyRoadMesh]])
    const origGetInstance = fakeLayer.layer.getInstance.bind(fakeLayer.layer)
    Object.assign(fakeLayer.layer, {
      getSplineMeshes: () => splineMeshes,
      // Mirror real FurnitureLayer.getInstance returning zero-count roadMesh for degenerate splines.
      getInstance: (id: string) =>
        id === 'slide-degenerate' ? { mesh: emptyRoadMesh, index: 0 } : origGetInstance(id),
    })

    const capturedRequests: WebGpuOffscreenRenderRequest[] = []
    const renderOffscreenFrame = vi.fn(async (req: WebGpuOffscreenRenderRequest) => {
      capturedRequests.push(req)
      return {
        width: req.width,
        height: req.height,
        data: new Uint8ClampedArray(req.width * req.height * 4).fill(200),
      }
    })

    const pool = createOffscreenSchemePool({
      getForegroundLayer: () => ({ getModelBounds: () => null }) as unknown as FurnitureLayer,
      getRenderContext: () => ({}) as RenderContext,
      getWebGpuBridge: () => ({
        isActive: () => true,
        renderOffscreenFrame,
      }),
      createLayer: () => fakeLayer.layer,
      frameCamera: (corners, settings, aspect, bounds) =>
        frameAnalysisCamera(corners, settings, aspect, bounds),
    })

    const signal = new AbortController().signal
    const environment = { ...sceneEnvironment(), grassEnabled: false }
    const chair = makeAppItem({ internalId: 'chair-1', gameId: 101 })
    const degenerateSlide = makeAppItem({
      internalId: 'slide-degenerate',
      gameId: SLIDE_PATH_GAME_ID,
      extra: {
        Scale: { X: 1, Y: 1, Z: 1 },
        AttachID: 0,
        TempInfo: {
          points: [
            [0, 0, 0],
            [0, 0, 0],
          ],
        },
      },
    })

    // 1. Degenerate slide path (zero-count splineMesh + coincident points) is reported in missingItemIds.
    const degenerateSnapshot: AnalysisRenderSnapshot = {
      snapshotId: 'snap-degenerate',
      items: [
        {
          itemId: 'chair-1',
          gameId: 101,
          worldMatrix: new Matrix4().toArray(),
          bounds: {
            source: 'model',
            min: { x: -10, y: -10, z: 0 },
            max: { x: 10, y: 10, z: 20 },
          },
        },
        {
          itemId: 'slide-degenerate',
          gameId: SLIDE_PATH_GAME_ID,
          worldMatrix: new Matrix4().toArray(),
          points: [
            { x: 0, y: 0, z: 0 },
            { x: 0, y: 0, z: 0 },
          ],
          bounds: {
            source: 'slide-path',
            min: { x: -100, y: -100, z: -100 },
            max: { x: 100, y: 100, z: 100 },
          },
        },
      ],
    }

    const out1 = await pool.renderWebGpuOffscreen(
      degenerateSnapshot,
      {
        schemeId: 'bg-spline-fallback',
        schemeItems: [chair, degenerateSlide],
        itemIds: ['chair-1', 'slide-degenerate'],
        width: 128,
        height: 128,
      },
      { signal, assertCurrent: () => {} },
      environment
    )
    expect(out1?.details).toMatchObject({
      renderedItemIds: ['chair-1'],
      missingItemIds: ['slide-degenerate'],
      slidePaths: 'schematic',
    })

    // 2. When layer.load fails on a batch containing SLIDE_PATH_GAME_ID, remaining furniture retries
    //    natively and the valid slide path falls back to schematic segments.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const failLayer = createFakeOffscreenLayer('bg-spline-load-fail')
    failLayer.load.mockImplementation(async (assetIds: readonly number[]) => {
      if (assetIds.includes(SLIDE_PATH_GAME_ID)) {
        throw new Error('road asset missing')
      }
      for (const id of assetIds) {
        await fakeLayer.load([id])
      }
    })
    const pool2 = createOffscreenSchemePool({
      getForegroundLayer: () => ({ getModelBounds: () => null }) as unknown as FurnitureLayer,
      getRenderContext: () => ({}) as RenderContext,
      getWebGpuBridge: () => ({
        isActive: () => true,
        renderOffscreenFrame,
      }),
      createLayer: () => failLayer.layer,
      frameCamera: (corners, settings, aspect, bounds) =>
        frameAnalysisCamera(corners, settings, aspect, bounds),
    })

    const validSlide = makeAppItem({
      internalId: 'slide-ok',
      gameId: SLIDE_PATH_GAME_ID,
      extra: {
        Scale: { X: 1, Y: 1, Z: 1 },
        AttachID: 0,
        TempInfo: {
          points: [
            [0, 0, 0],
            [0, 400, 0],
          ],
        },
      },
    })
    const fallbackSnapshot: AnalysisRenderSnapshot = {
      snapshotId: 'snap-load-fail',
      items: [
        {
          itemId: 'chair-1',
          gameId: 101,
          worldMatrix: new Matrix4().toArray(),
          bounds: {
            source: 'model',
            min: { x: -10, y: -10, z: 0 },
            max: { x: 10, y: 10, z: 20 },
          },
        },
        {
          itemId: 'slide-ok',
          gameId: SLIDE_PATH_GAME_ID,
          worldMatrix: new Matrix4().toArray(),
          points: [
            { x: 0, y: 0, z: 0 },
            { x: 400, y: 0, z: 0 },
          ],
          bounds: {
            source: 'slide-path',
            min: { x: -100, y: -100, z: -100 },
            max: { x: 500, y: 100, z: 100 },
          },
        },
      ],
    }

    const out2 = await pool2.renderWebGpuOffscreen(
      fallbackSnapshot,
      {
        schemeId: 'bg-spline-load-fail',
        schemeItems: [chair, validSlide],
        itemIds: ['chair-1', 'slide-ok'],
        width: 128,
        height: 128,
      },
      { signal, assertCurrent: () => {} },
      environment
    )
    expect(failLayer.load).toHaveBeenNthCalledWith(1, [101, SLIDE_PATH_GAME_ID], { signal })
    expect(failLayer.load).toHaveBeenNthCalledWith(2, [101], { signal })
    expect(failLayer.replaceAll).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 'chair-1', assetId: 101 })],
      { signal }
    )
    expect(out2?.details).toMatchObject({
      renderedItemIds: ['slide-ok', 'chair-1'],
      missingItemIds: [],
      slidePaths: 'schematic',
    })
    // Both native furniture root and schematic slide-path group are passed to offscreen render.
    expect(capturedRequests.at(-1)!.roots).toHaveLength(2)

    warnSpy.mockRestore()
    emptyRoadMesh.geometry.dispose()
    ;(emptyRoadMesh.material as MeshBasicMaterial).dispose()
    emptyRoadMesh.dispose()
    pool.dispose()
    pool2.dispose()
  })
})
