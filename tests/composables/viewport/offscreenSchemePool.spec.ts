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
import {
  buildOffscreenLightingConfig,
  createOffscreenSchemePool,
} from '@/composables/viewport/offscreenSchemePool'
import { frameAnalysisCamera } from '@/composables/viewport/sceneCapture'
import { makeAppItem } from '../../fixtures/item'

function createFakeCanvasEnv() {
  const fillText = vi.fn()
  const fillRect = vi.fn()
  const putImageData = vi.fn()
  const context = {
    font: '',
    fillStyle: '',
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
    const clearUnused = vi.fn()
    const releaseOffscreenResources = vi.fn()
    const fakeContext = {} as RenderContext
    const sharedToken = { tag: 'shared-assets' } as unknown as FurnitureSharedAssets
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
          clearUnused,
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
    expect(clearUnused).not.toHaveBeenCalled()

    // Touch sA (now MRU, setTiers stays once) then add sC -> sB (LRU) is evicted, disposed, and shared cache pruned.
    ;(await pool.acquireSyncedLayer('sA', itemA, signal)).release()
    expect(createdLayers[0]!.setTiers).toHaveBeenCalledOnce()
    ;(await pool.acquireSyncedLayer('sC', itemC, signal)).release()
    expect(pool.poolCount.value).toBe(2)
    expect(createdLayers[1]!.dispose).toHaveBeenCalledOnce()
    expect(createdLayers[0]!.dispose).not.toHaveBeenCalled()
    expect(clearUnused).toHaveBeenCalledTimes(1)

    // Closing sC tab immediately evicts sC and prunes unused shared assets.
    openSchemes.value = ['sA', 'sB']
    await nextTick()
    expect(pool.poolCount.value).toBe(1)
    expect(createdLayers[2]!.dispose).toHaveBeenCalledOnce()
    expect(clearUnused).toHaveBeenCalledTimes(2)

    // Decreasing limit to 0 evicts remaining entries, prunes shared assets, and releases WebGPU offscreen resources.
    poolLimit.value = 0
    await nextTick()
    expect(pool.poolCount.value).toBe(0)
    expect(createdLayers[0]!.dispose).toHaveBeenCalledOnce()
    expect(clearUnused).toHaveBeenCalledTimes(3)
    expect(releaseOffscreenResources).toHaveBeenCalledOnce()

    // With limit = 0, layers are transient and immediately disposed + pruned + GPU targets released on release().
    const transient = await pool.acquireSyncedLayer('sA', itemA, signal)
    expect(pool.poolCount.value).toBe(0)
    expect(createdLayers[3]!.dispose).not.toHaveBeenCalled()
    transient.release()
    expect(createdLayers[3]!.dispose).toHaveBeenCalledOnce()
    expect(clearUnused).toHaveBeenCalledTimes(4)
    expect(releaseOffscreenResources).toHaveBeenCalledTimes(2)

    // Manual clearAll disposes pooled layers, prunes unused foreground assets, and releases GPU offscreen targets.
    poolLimit.value = 2
    await nextTick()
    ;(await pool.acquireSyncedLayer('sA', itemA, signal)).release()
    expect(pool.poolCount.value).toBe(1)
    pool.clearAll()
    expect(pool.poolCount.value).toBe(0)
    expect(createdLayers[4]!.dispose).toHaveBeenCalledOnce()
    expect(clearUnused).toHaveBeenCalledTimes(5)
    expect(releaseOffscreenResources).toHaveBeenCalledTimes(3)

    pool.dispose()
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
      buildMoundPayload: vi.fn(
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

    // 1. Start WebGPU offscreen render with ao: true in economy quality + unsupported gameId 9999.
    const inFlight = pool.renderWebGpuOffscreen(
      snapshot,
      {
        schemeId: 'bg-pin',
        schemeItems: [validItem, unknownItem],
        itemIds: ['ok', 'bad'],
        width: 128,
        height: 128,
        ao: true,
      },
      { signal, assertCurrent: () => {} }
    )
    await vi.waitFor(() => expect(capturedRequests).toHaveLength(1))

    // Unsupported gameId 9999 must not be passed to layer.load().
    expect(createdLayers[0]!.load).toHaveBeenCalledWith([101], { signal })
    // Economy quality disables AO both in request and reported metadata.
    expect(capturedRequests[0]!.ao).toBe(false)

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
      ao: false,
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

  it('renders WebGPU offscreen frames with lights, shadows, AO, TOD, moundGrass, solid/sky backdrop, labels, and incremental updates', async () => {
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
    const buildMoundPayload = vi.fn(() => moundPayload)

    const pool = createOffscreenSchemePool({
      getForegroundLayer: () => ({ getModelBounds: () => null }) as unknown as FurnitureLayer,
      getRenderContext: () => ({}) as RenderContext,
      getWebGpuBridge: () => ({
        isActive: () => true,
        renderOffscreenFrame,
      }),
      createLayer: () => fakeLayer.layer,
      acquireGrassAsset,
      buildMoundPayload,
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

    // 1. Default studio render: moundGrass=true, lights/shadows/ao=false, background='#edf0f4'.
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
      task
    )
    expect(studioOut).not.toBeNull()
    expect(fakeLayer.flush).toHaveBeenCalledOnce()
    expect(fakeLayer.beginRender).toHaveBeenCalledOnce()
    expect(fakeLayer.endRender).toHaveBeenCalledOnce()
    expect(acquireGrassAsset).toHaveBeenCalledOnce()
    expect(buildMoundPayload).toHaveBeenCalledOnce()
    expect(capturedRequests[0]).toMatchObject({
      width: 256,
      height: 256,
      quality: 'original',
      lights: false,
      localLightingTier: 'off',
      shadows: false,
      shadowDistance: 'far',
      ao: false,
      antiAliasing: 'fxaa',
      localLights: [],
      grassPayload: moundPayload,
      signal: task.signal,
    })
    expect(capturedRequests[0]!.env.backgroundColor).toHaveLength(3)
    expect(capturedRequests[0]!.postProcess.toneMode).toBe(1)
    // Per-panel color tint must be restored to white after render.
    const restoredColor = new Color()
    fakeLayer.mesh.getColorAt(0, restoredColor)
    expect(restoredColor.toArray()).toEqual([1, 1, 1])

    // 2. Home TOD sunset render with lights+shadows+ao, moundGrass=false, sky background, and moved item (incremental matrix update).
    const movedItem = { ...item1, x: 50 }
    const homeOut = await pool.renderWebGpuOffscreen(
      snapshot,
      {
        schemeId: 'bg-1',
        schemeItems: [movedItem],
        itemIds: ['i1'],
        width: 256,
        height: 256,
        lights: true,
        shadows: true,
        ao: true,
        lightingMode: 'home',
        todMinute: 1230,
        moundGrass: false,
        background: 'sky',
      },
      task
    )
    expect(homeOut?.details).toMatchObject({
      lighting: 'home',
      todMinute: 1230,
      lights: true,
      shadows: true,
      ao: true,
      moundGrass: false,
      background: 'sky',
      backend: 'webgpu-offscreen',
    })
    expect(fakeLayer.replaceAll).toHaveBeenCalledTimes(1)
    expect(fakeLayer.updateMatrices).toHaveBeenCalledOnce()
    expect(acquireGrassAsset).toHaveBeenCalledTimes(1)
    expect(capturedRequests[1]).toMatchObject({
      lights: true,
      localLightingTier: 'high',
      shadows: true,
      shadowDistance: 'far',
      ao: true,
      grassPayload: null,
      localLights: [{ id: 'lamp-1', intensity: 500 }],
      signal: task.signal,
    })
    expect(capturedRequests[1]!.env.backgroundColor).toBeNull()
    expect(capturedRequests[1]!.postProcess.toneMode).toBe(3)

    pool.dispose()
  })

  it('builds deterministic studio and home TOD lighting bundles', () => {
    const studio = buildOffscreenLightingConfig({ background: '#112233' })
    expect(studio.mode).toBe('studio')
    expect(studio.env.localLighting).toBe('off')
    expect(studio.env.shadowsEnabled).toBe(false)
    expect(studio.postProcess.toneMode).toBe(1)
    expect(studio.env.shCoefficients).toHaveLength(27)

    const home = buildOffscreenLightingConfig({
      todMinute: 1230,
      lights: true,
      shadows: true,
      background: 'sky',
    })
    expect(home.mode).toBe('home')
    expect(home.todMinute).toBe(1230)
    expect(home.env.localLighting).toBe('high')
    expect(home.env.shadowsEnabled).toBe(true)
    expect(home.env.backgroundColor).toBeNull()
    expect(home.postProcess.toneMode).toBe(3)
    expect(home.postProcess.homeColorToAp1).toHaveLength(9)
  })
})
