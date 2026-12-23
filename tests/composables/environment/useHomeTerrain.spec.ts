import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  NoColorSpace,
  ShaderMaterial,
  SRGBColorSpace,
  Texture,
  type Object3D,
} from 'three'
import {
  BASE_TERRAIN_URL,
  DOCK_DEFAULT_URL,
  DOCK_GLOWUP_URL,
  disposeTerrain,
  useHomeTerrain,
} from '@/composables/environment/useHomeTerrain'
import { useRenderEnvironment } from '@/composables/environment/useRenderEnvironment'
import { resolveTerrainTierUrls } from '@/lib/environment/terrainAssetUrl'
import { HOME_DOCK_ZONES, useSettingsStore, type HomeDockSelection } from '@/stores/settingsStore'

const mocks = vi.hoisted(() => ({
  dracoSetDecoderPath: vi.fn(),
  dracoDispose: vi.fn(),
  parseAsync: vi.fn<(bytes: ArrayBuffer, path: string) => Promise<{ scene: Object3D }>>(),
  invalidateScene: vi.fn(),
  prepareSceneObject: vi.fn<
    (root: Object3D, stale?: () => boolean, options?: unknown) => Promise<boolean>
  >(async () => true),
  applyFoliageNormals: vi.fn(),
  applyFoliageTransmission: vi.fn(),
  applyEnvironmentLighting: vi.fn((material: unknown) => material),
  applyShadingQuality: vi.fn(),
}))

vi.mock('@vueuse/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@vueuse/core')>()
  return {
    ...actual,
    useLocalStorage: (key: string, value: unknown, options?: object) =>
      actual.useStorage(key, value, globalThis.localStorage, options),
  }
})

vi.mock('three/addons/loaders/DRACOLoader.js', () => ({
  DRACOLoader: class {
    setDecoderPath(path: string) {
      mocks.dracoSetDecoderPath(path)
      return this
    }
    dispose() {
      mocks.dracoDispose()
    }
  },
}))

vi.mock('three/addons/loaders/GLTFLoader.js', () => ({
  GLTFLoader: class {
    setDRACOLoader() {
      return this
    }
    setMeshoptDecoder() {
      return this
    }
    parseAsync(bytes: ArrayBuffer, path: string) {
      return mocks.parseAsync(bytes, path)
    }
  },
}))

vi.mock('three/addons/libs/meshopt_decoder.module.js', () => ({
  MeshoptDecoder: {},
}))

vi.mock('@nuan5-pro/render', () => ({
  applyFoliageNormals: mocks.applyFoliageNormals,
  applyFoliageTransmission: mocks.applyFoliageTransmission,
  applyEnvironmentLighting: mocks.applyEnvironmentLighting,
  applyShadingQuality: mocks.applyShadingQuality,
}))

vi.mock('@/composables/viewport/useSceneInvalidate', () => ({
  invalidateScene: mocks.invalidateScene,
}))

vi.mock('@/composables/renderer/useFurnitureRender', () => ({
  prepareSceneObject: mocks.prepareSceneObject,
}))

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function defaultSelection(): HomeDockSelection {
  return {
    arch: 'default',
    gift: 'default',
    deck: 'default',
    signpost: 'default',
    like: 'default',
    ground: 'default',
  }
}

function uniformSelection(theme: 'default' | 'journey' | 'prismatic'): HomeDockSelection {
  return {
    arch: theme,
    gift: theme,
    deck: theme,
    signpost: theme,
    like: theme,
    ground: theme,
  }
}

function encodeUrlTag(url: string): ArrayBuffer {
  const bytes = new TextEncoder().encode(url)
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
}

function decodeUrlTag(bytes: ArrayBuffer): string {
  return new TextDecoder().decode(new Uint8Array(bytes))
}

function makeBoxMesh(x: number, y: number, z: number, size = 10) {
  const mesh = new Mesh(new BoxGeometry(size, size, size), new MeshStandardMaterial())
  mesh.position.set(x, y, z)
  return mesh
}

function makeBaseScene() {
  const scene = new Group()
  scene.add(makeBoxMesh(0, 0, 0, 20))
  return scene
}

function makeDockRoot(dockName: 'dock-1' | 'dock-2' | 'dock-3', xOffset: number, dedupSuffix = '') {
  const dock = new Group()
  dock.name = dockName
  HOME_DOCK_ZONES.forEach(({ groupName }, index) => {
    const group = new Group()
    group.name = `${groupName}${dedupSuffix}`
    group.add(makeBoxMesh(xOffset + (index + 1) * 100, 0, 0, 10))
    dock.add(group)
  })
  return dock
}

function makeDockDefaultScene() {
  const scene = new Group()
  scene.add(makeDockRoot('dock-1', 1000))
  return scene
}

function makeDockGlowupScene() {
  const scene = new Group()
  scene.add(makeDockRoot('dock-2', 2000))
  // Mirror Three.js GLTFLoader.createUniqueName deduplication for the second dock root in the same GLB.
  scene.add(makeDockRoot('dock-3', 3000, '_1'))
  return scene
}

async function flushAsync() {
  await nextTick()
  for (let i = 0; i < 10; i++) {
    await Promise.resolve()
  }
  await nextTick()
}

let pinia: ReturnType<typeof createPinia>

beforeEach(() => {
  vi.stubEnv('VITE_ENABLE_SECURE_MODE', 'true')
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  })
  pinia = createPinia()
  setActivePinia(pinia)
  // Default existing base-URL assertions to full profile; dedicated tests below exercise lite/low tiers.
  useSettingsStore().settings.materialAssetProfile = 'full'

  mocks.dracoSetDecoderPath.mockClear()
  mocks.dracoDispose.mockClear()
  mocks.parseAsync.mockReset()
  mocks.invalidateScene.mockClear()
  mocks.prepareSceneObject.mockReset().mockResolvedValue(true)
  mocks.applyFoliageNormals.mockClear()
  mocks.applyFoliageTransmission.mockClear()
  mocks.applyEnvironmentLighting.mockClear()
  mocks.applyShadingQuality.mockClear()
})

afterEach(() => {
  disposePinia(pinia)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('useHomeTerrain', () => {
  it('leases island terrain for an offscreen target without mounting it in a world-build viewport', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => encodeUrlTag(url),
      }))
    )
    mocks.parseAsync.mockImplementation(async (bytes) => ({
      scene: decodeUrlTag(bytes) === BASE_TERRAIN_URL ? makeBaseScene() : makeDockDefaultScene(),
    }))
    useSettingsStore().isAuthenticated = true
    const { settings } = useSettingsStore()
    settings.materialAssetProfile = 'full'
    settings.showBackground = true
    settings.homeTerrainEnabled = true
    settings.homeGrassDistance = 'far'
    const scope = effectScope()
    const sky = new Group()
    const isWorldBuildScheme = ref(true)
    const invalidateCapture = vi.fn()
    const env = scope.run(() =>
      useRenderEnvironment({
        isWorldBuildScheme,
        isWebGpuActive: ref(true),
        shadingQuality: 'original',
        mapColor: ref(0xffffff),
        clearColor: ref('#ffffff'),
        grassEnabled: ref(true),
        environment: () => ({
          skyRoot: sky,
          prepareCapture: vi.fn(),
          currentLighting: () => ({ lightingMode: 'home', todMinute: 720 }),
        }),
        ready: () => true,
        invalidateCapture,
      })
    )!
    const task = { signal: new AbortController().signal, assertCurrent() {} }
    try {
      const world = await env.acquireEnvironment(true, task)
      expect(world.roots).toEqual([sky])
      expect(world.grassDistance).toBe('off')
      world.release()
      const island = await env.acquireEnvironment(false, task)
      expect(env.terrainEnabled.value).toBe(false)
      expect(env.viewportTerrain.value).toBeNull()
      expect(island.roots).toContain(env.terrainObject.value)
      expect(island.roots).toContain(sky)
      expect(island.grassDistance).toBe('far')
      expect(island.bounds).not.toBeNull()
      expect(mocks.prepareSceneObject).toHaveBeenCalled()
      for (const [, , options] of mocks.prepareSceneObject.mock.calls) {
        expect(options).toEqual({ shadows: false })
      }
      expect(invalidateCapture).not.toHaveBeenCalled()
      settings.antiAliasing = settings.antiAliasing === 'taa' ? 'fxaa' : 'taa'
      expect(invalidateCapture).toHaveBeenCalledOnce()
      settings.todMinute++
      expect(invalidateCapture).toHaveBeenCalledTimes(2)
      island.release()
      await nextTick()
      expect(env.terrainObject.value).toBeNull()
      expect(mocks.invalidateScene).not.toHaveBeenCalled()

      isWorldBuildScheme.value = false
      await flushAsync()
      expect(env.terrainObject.value).not.toBeNull()
      expect(env.viewportTerrain.value?.base).toBe(env.terrainObject.value)
      expect(mocks.prepareSceneObject).toHaveBeenLastCalledWith(
        expect.any(Group),
        expect.any(Function),
        { shadows: true }
      )
      expect(mocks.invalidateScene).not.toHaveBeenCalled()
    } finally {
      scope.stop()
    }
  })

  it('uses v7 cache-busted terrain and dock URLs', () => {
    expect(BASE_TERRAIN_URL).toContain('home-terrain.glb?v=7')
    expect(DOCK_DEFAULT_URL).toContain('home-dock-default.glb?v=7')
    expect(DOCK_GLOWUP_URL).toContain('home-dock-glowup.glb?v=7')
    expect(resolveTerrainTierUrls('home-terrain', 'full', '?v=7')).toEqual([BASE_TERRAIN_URL])
    expect(resolveTerrainTierUrls('home-terrain', 'lite', '?v=7')).toEqual([
      BASE_TERRAIN_URL.replace('home-terrain.glb', 'home-terrain-lite.glb'),
      BASE_TERRAIN_URL,
    ])
    expect(resolveTerrainTierUrls('home-terrain', 'low', '?v=7')).toEqual([
      BASE_TERRAIN_URL.replace('home-terrain.glb', 'home-terrain-low.glb'),
      BASE_TERRAIN_URL.replace('home-terrain.glb', 'home-terrain-lite.glb'),
      BASE_TERRAIN_URL,
    ])
  })

  it('loads base, dock-default, and dock-glowup lazily on demand and disposes unused slots on toggle or theme switch', async () => {
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => encodeUrlTag(url),
    }))
    vi.stubGlobal('fetch', fetchMock)

    const createdScenes = new Map<string, Object3D[]>()
    const buildSceneForUrl = (url: string): Object3D => {
      const scene =
        url === BASE_TERRAIN_URL
          ? makeBaseScene()
          : url === DOCK_DEFAULT_URL
            ? makeDockDefaultScene()
            : makeDockGlowupScene()
      const list = createdScenes.get(url) ?? []
      list.push(scene)
      createdScenes.set(url, list)
      return scene
    }
    mocks.parseAsync.mockImplementation(async (bytes) => ({
      scene: buildSceneForUrl(decodeUrlTag(bytes)),
    }))

    const baseEnabled = ref(false)
    const selection = ref<HomeDockSelection>(defaultSelection())
    const scope = effectScope()
    const state = scope.run(() => useHomeTerrain(baseEnabled, selection, 'original'))!

    // In simple/off background mode (baseEnabled=false), neither base terrain nor dock decorations load.
    expect(fetchMock).not.toHaveBeenCalled()
    expect(state.baseObject.value).toBeNull()
    expect(state.decorObjects.value).toEqual([])
    expect(state.combinedBounds.value).toBeNull()

    baseEnabled.value = true
    await flushAsync()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock).toHaveBeenCalledWith(BASE_TERRAIN_URL, expect.any(Object))
    expect(fetchMock).toHaveBeenCalledWith(DOCK_DEFAULT_URL, expect.any(Object))
    const firstBase = createdScenes.get(BASE_TERRAIN_URL)![0]!
    const firstDefault = createdScenes.get(DOCK_DEFAULT_URL)![0]!
    expect(state.baseObject.value).toBe(firstBase)
    const baseMesh = firstBase.children[0] as Mesh
    const baseGeoDispose = vi.spyOn(baseMesh.geometry, 'dispose')
    expect(baseMesh.receiveShadow).toBe(true)
    expect(baseMesh.castShadow).toBe(true)
    expect(state.baseBounds.value?.min.x).toBe(-10)
    expect(state.baseBounds.value?.max.x).toBe(10)
    expect(state.decorObjects.value).toEqual([firstDefault])

    // Switching all dock zones to glowup loads glowup and disposes dock-default so both never coexist in VRAM.
    const defaultMesh = firstDefault.getObjectByName('group-1')!.children[0] as Mesh
    const defaultGeoDispose = vi.spyOn(defaultMesh.geometry, 'dispose')
    selection.value = uniformSelection('journey')
    await flushAsync()
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fetchMock).toHaveBeenLastCalledWith(DOCK_GLOWUP_URL, expect.any(Object))
    const firstGlowup = createdScenes.get(DOCK_GLOWUP_URL)![0]!
    expect(defaultGeoDispose).toHaveBeenCalledTimes(1)
    expect(state.decorObjects.value).toEqual([firstGlowup])

    // Toggling baseEnabled=false disposes base terrain and active dock decorations immediately.
    const glowupMesh = firstGlowup.getObjectByName('dock-2')!.getObjectByName('group-1')!
      .children[0] as Mesh
    const glowupGeoDispose = vi.spyOn(glowupMesh.geometry, 'dispose')
    baseEnabled.value = false
    await flushAsync()
    expect(baseGeoDispose).toHaveBeenCalledTimes(1)
    expect(glowupGeoDispose).toHaveBeenCalledTimes(1)
    expect(state.baseObject.value).toBeNull()
    expect(state.baseBounds.value).toBeNull()
    expect(state.decorObjects.value).toEqual([])
    expect(state.combinedBounds.value).toBeNull()

    // Re-enabling baseEnabled reloads cleanly on demand.
    selection.value = { ...defaultSelection(), like: 'prismatic' }
    baseEnabled.value = true
    await flushAsync()
    expect(fetchMock).toHaveBeenCalledTimes(6)
    expect(state.baseObject.value).toBe(createdScenes.get(BASE_TERRAIN_URL)![1])
    expect(state.decorObjects.value).toEqual([
      createdScenes.get(DOCK_DEFAULT_URL)![1],
      createdScenes.get(DOCK_GLOWUP_URL)![1],
    ])

    scope.stop()
    expect(mocks.dracoDispose).toHaveBeenCalledTimes(1)
  })

  it('deduplicates in-flight glowup requests when switching journey -> prismatic and applies latest selection', async () => {
    const fetchGate = createDeferred<{
      ok: boolean
      status: number
      arrayBuffer: () => Promise<ArrayBuffer>
    }>()
    const fetchMock = vi.fn((url: string) => {
      if (url === BASE_TERRAIN_URL) {
        return Promise.resolve({
          ok: true,
          status: 200,
          arrayBuffer: async () => encodeUrlTag(url),
        })
      }
      return fetchGate.promise
    })
    vi.stubGlobal('fetch', fetchMock)

    const baseScene = makeBaseScene()
    const glowupScene = makeDockGlowupScene()
    mocks.parseAsync.mockImplementation(async (bytes) => ({
      scene: decodeUrlTag(bytes) === BASE_TERRAIN_URL ? baseScene : glowupScene,
    }))

    const baseEnabled = ref(true)
    const selection = ref<HomeDockSelection>(uniformSelection('journey'))
    const scope = effectScope()
    const state = scope.run(() => useHomeTerrain(baseEnabled, selection))!

    const glowupCalls = () => fetchMock.mock.calls.filter(([url]) => url === DOCK_GLOWUP_URL)
    expect(glowupCalls()).toHaveLength(1)

    // Switch from journey -> prismatic while glowup GLB is still loading.
    selection.value = uniformSelection('prismatic')
    await nextTick()
    expect(glowupCalls()).toHaveLength(1)

    fetchGate.resolve({
      ok: true,
      status: 200,
      arrayBuffer: async () => encodeUrlTag(DOCK_GLOWUP_URL),
    })
    await flushAsync()

    expect(state.decorObjects.value).toEqual([glowupScene])
    const dock2 = glowupScene.getObjectByName('dock-2')!
    const dock3 = glowupScene.getObjectByName('dock-3')!
    expect(dock2.visible).toBe(false)
    expect(dock2.getObjectByName('group-3')!.visible).toBe(false)
    expect(dock3.visible).toBe(true)
    expect(dock3.getObjectByName('group-6')!.visible).toBe(true)
    expect(dock3.getObjectByName('group-5')!.visible).toBe(true)

    scope.stop()
  })

  it('toggles all 6 free-combination dock zones accurately and recomputes combinedBounds', async () => {
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => encodeUrlTag(url),
    }))
    vi.stubGlobal('fetch', fetchMock)

    const baseScene = makeBaseScene()
    const defaultScene = makeDockDefaultScene()
    const glowupScene = makeDockGlowupScene()
    const scenes: Record<string, Object3D> = {
      [BASE_TERRAIN_URL]: baseScene,
      [DOCK_DEFAULT_URL]: defaultScene,
      [DOCK_GLOWUP_URL]: glowupScene,
    }
    mocks.parseAsync.mockImplementation(async (bytes) => ({
      scene: scenes[decodeUrlTag(bytes)]!,
    }))

    const baseEnabled = ref(true)
    const selection = ref<HomeDockSelection>({
      arch: 'default', // dock-1 / group-5 (x = 1100, [1095, 1105])
      gift: 'journey', // dock-2 / group-3 (x = 2200, [2195, 2205])
      deck: 'default',
      signpost: 'default',
      like: 'default',
      ground: 'prismatic', // dock-3 / group-2 (x = 3600, [3595, 3605])
    })

    const scope = effectScope()
    const state = scope.run(() => useHomeTerrain(baseEnabled, selection))!
    await flushAsync()

    const dock1 = defaultScene.getObjectByName('dock-1')!
    const dock2 = glowupScene.getObjectByName('dock-2')!
    const dock3 = glowupScene.getObjectByName('dock-3')!

    expect(dock1.visible).toBe(true)
    expect(dock1.getObjectByName('group-5')!.visible).toBe(true)
    expect(dock1.getObjectByName('group-3')!.visible).toBe(false)

    expect(dock2.visible).toBe(true)
    expect(dock2.getObjectByName('group-3')!.visible).toBe(true)
    expect(dock2.getObjectByName('group-5')!.visible).toBe(false)

    expect(dock3.visible).toBe(true)
    expect(dock3.getObjectByName('group-2')!.visible).toBe(true)
    expect(dock3.getObjectByName('group-6')!.visible).toBe(false)

    // Base bounds [-10, 10] unioned with visible dock groups up to x = 3605.
    expect(state.baseBounds.value?.min.x).toBe(-10)
    expect(state.baseBounds.value?.max.x).toBe(10)
    expect(state.combinedBounds.value?.min.x).toBe(-10)
    expect(state.combinedBounds.value?.max.x).toBe(3605)

    // Switching ground from prismatic -> journey shrinks combinedBounds to dock-2 / group-2 max (2605),
    // bumps decorRevision so the viewport can refresh the already-loaded glowup GLB.
    const prevRevision = state.decorRevision.value
    mocks.invalidateScene.mockClear()
    selection.value = { ...selection.value, ground: 'journey' }
    await flushAsync()
    expect(state.decorRevision.value).toBeGreaterThan(prevRevision)
    expect(dock3.visible).toBe(false)
    expect(state.combinedBounds.value?.min.x).toBe(-10)
    expect(state.combinedBounds.value?.max.x).toBe(2605)
    expect(mocks.invalidateScene).not.toHaveBeenCalled()

    // Switching to simple/off background clears decorObjects and combinedBounds completely.
    baseEnabled.value = false
    await flushAsync()
    expect(state.decorObjects.value).toEqual([])
    expect(state.combinedBounds.value).toBeNull()

    scope.stop()
  })

  it('aborts cancelled requests and disposes scenes whose parseAsync resolves after cancel', async () => {
    const signals: AbortSignal[] = []
    const parseGate = createDeferred<{ scene: Object3D }>()
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal)
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => encodeUrlTag(url),
      }
    })
    vi.stubGlobal('fetch', fetchMock)
    mocks.parseAsync.mockReturnValue(parseGate.promise)

    const baseEnabled = ref(true)
    const selection = ref<HomeDockSelection>(defaultSelection())
    const scope = effectScope()
    const state = scope.run(() => useHomeTerrain(baseEnabled, selection))!

    await vi.waitFor(() => {
      expect(mocks.parseAsync).toHaveBeenCalled()
    })
    expect(signals).toHaveLength(2)
    expect(signals[0]!.aborted).toBe(false)

    baseEnabled.value = false
    await nextTick()
    expect(signals.every((s) => s.aborted)).toBe(true)

    const lateScene = makeBaseScene()
    const lateMesh = lateScene.children[0] as Mesh
    const geoDispose = vi.spyOn(lateMesh.geometry, 'dispose')
    parseGate.resolve({ scene: lateScene })
    await flushAsync()

    expect(state.baseObject.value).toBeNull()
    expect(geoDispose).toHaveBeenCalled()

    scope.stop()
  })

  it('isolates dock errors from base terrain and retries after toggling off and back on', async () => {
    let failDockDefault = true
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const fetchMock = vi.fn(async (url: string) => {
      if (url === DOCK_DEFAULT_URL && failDockDefault) {
        return { ok: false, status: 500, arrayBuffer: async () => new ArrayBuffer(0) }
      }
      return { ok: true, status: 200, arrayBuffer: async () => encodeUrlTag(url) }
    })
    vi.stubGlobal('fetch', fetchMock)

    const baseScene = makeBaseScene()
    const defaultScene = makeDockDefaultScene()
    mocks.parseAsync.mockImplementation(async (bytes) => ({
      scene: decodeUrlTag(bytes) === BASE_TERRAIN_URL ? baseScene : defaultScene,
    }))

    const baseEnabled = ref(true)
    const selection = ref<HomeDockSelection>(defaultSelection())
    const scope = effectScope()
    const state = scope.run(() => useHomeTerrain(baseEnabled, selection))!
    await flushAsync()

    expect(state.baseObject.value).toBe(baseScene)
    expect(state.baseError.value).toBeNull()
    expect(state.decorError.value).toContain('HTTP 500')
    expect(state.decorObjects.value).toEqual([])
    expect(errorSpy).toHaveBeenCalled()

    // Switching away from default clears decorError; switching back retries and succeeds.
    selection.value = uniformSelection('journey')
    await flushAsync()
    expect(state.decorError.value).toBeNull()

    failDockDefault = false
    selection.value = defaultSelection()
    await flushAsync()
    expect(state.decorError.value).toBeNull()
    expect(state.decorObjects.value).toEqual([defaultScene])

    scope.stop()
  })

  it('deduplicates shared geometries, materials, textures, ImageBitmaps, and disposes InstancedMeshes once', async () => {
    class MockImageBitmap {
      close = vi.fn()
    }
    vi.stubGlobal('ImageBitmap', MockImageBitmap)

    const sharedBitmap = new MockImageBitmap()
    const sharedTexture = new Texture(sharedBitmap as unknown as HTMLImageElement)
    const uniformBitmap = new MockImageBitmap()
    const uniformTexture = new Texture(uniformBitmap as unknown as HTMLImageElement)
    const sharedGeometry = new BoxGeometry(4, 4, 4)
    const sharedMaterial = new MeshStandardMaterial({ map: sharedTexture })
    const shaderMaterial = new ShaderMaterial({
      uniforms: {
        uWaterNormal: { value: uniformTexture },
        uShared: { value: sharedTexture },
        uScalar: { value: 1 },
      },
    })

    const texDispose = vi.spyOn(sharedTexture, 'dispose')
    const uniformTexDispose = vi.spyOn(uniformTexture, 'dispose')
    const geoDispose = vi.spyOn(sharedGeometry, 'dispose')
    const matDispose = vi.spyOn(sharedMaterial, 'dispose')
    const shaderMatDispose = vi.spyOn(shaderMaterial, 'dispose')

    const instA = new InstancedMesh(sharedGeometry, sharedMaterial, 2)
    instA.setMatrixAt(0, new Matrix4())
    instA.setMatrixAt(1, new Matrix4())
    const instB = new InstancedMesh(sharedGeometry, sharedMaterial, 1)
    instB.setMatrixAt(0, new Matrix4())
    const instADispose = vi.spyOn(instA, 'dispose')
    const instBDispose = vi.spyOn(instB, 'dispose')

    const root = new Group()
    const dock2 = new Group()
    dock2.name = 'dock-2'
    dock2.add(new Mesh(sharedGeometry, sharedMaterial), instA)
    const dock3 = new Group()
    dock3.name = 'dock-3'
    dock3.add(
      new Mesh(sharedGeometry, sharedMaterial),
      new Mesh(sharedGeometry, shaderMaterial),
      instB
    )
    root.add(dock2, dock3)

    disposeTerrain(root)

    expect(geoDispose).toHaveBeenCalledTimes(1)
    expect(matDispose).toHaveBeenCalledTimes(1)
    expect(shaderMatDispose).toHaveBeenCalledTimes(1)
    expect(texDispose).toHaveBeenCalledTimes(1)
    expect(uniformTexDispose).toHaveBeenCalledTimes(1)
    expect(sharedBitmap.close).toHaveBeenCalledTimes(1)
    expect(uniformBitmap.close).toHaveBeenCalledTimes(1)
    expect(instADispose).toHaveBeenCalledTimes(1)
    expect(instBDispose).toHaveBeenCalledTimes(1)
  })

  it('prepares ST9 foliageRed and SSS transmission mask carriers on shared dock meshes', async () => {
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => encodeUrlTag(url),
    }))
    vi.stubGlobal('fetch', fetchMock)

    const sharedGeo = new BufferGeometry()
    sharedGeo.setAttribute(
      'position',
      new BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 3)
    )
    const foliageRed = new BufferAttribute(new Float32Array([0.2, 0.5, 0.8]), 1)
    sharedGeo.setAttribute('_foliage_red', foliageRed)

    const aoMap = new Texture()
    const st9Mat = new MeshStandardMaterial({ aoMap, aoMapIntensity: 0 })
    st9Mat.userData.render = {
      foliageTransmission: { model: 'face-mask', vertex: true, mask: true },
      foliageTransmissionMaskSRGB: false,
    }

    const srgbAo = new Texture()
    const srgbMat = new MeshStandardMaterial({ aoMap: srgbAo, aoMapIntensity: 0 })
    srgbMat.userData.render = {
      foliageTransmission: { model: 'sss', mask: true },
      foliageTransmissionMaskSRGB: true,
    }

    const glowupScene = new Group()
    const dock2 = new Group()
    dock2.name = 'dock-2'
    const g5a = new Group()
    g5a.name = 'group-5'
    g5a.add(new Mesh(sharedGeo, st9Mat))
    dock2.add(g5a)

    const dock3 = new Group()
    dock3.name = 'dock-3'
    const g5b = new Group()
    g5b.name = 'group-5'
    g5b.add(new Mesh(sharedGeo, srgbMat))
    dock3.add(g5b)
    glowupScene.add(dock2, dock3)

    mocks.parseAsync.mockImplementation(async (bytes) => ({
      scene: decodeUrlTag(bytes) === BASE_TERRAIN_URL ? makeBaseScene() : glowupScene,
    }))

    const baseEnabled = ref(true)
    const selection = ref<HomeDockSelection>(uniformSelection('journey'))
    const scope = effectScope()
    scope.run(() => useHomeTerrain(baseEnabled, selection, 'performance'))
    await flushAsync()

    expect(sharedGeo.getAttribute('foliageRed')).toBe(foliageRed)
    const maskA = st9Mat.userData.foliageTransmissionMask as Texture
    const maskB = srgbMat.userData.foliageTransmissionMask as Texture
    expect(maskA).toBeInstanceOf(Texture)
    expect(maskA).not.toBe(aoMap)
    expect(maskA.colorSpace).toBe(NoColorSpace)
    expect(maskB).toBeInstanceOf(Texture)
    expect(maskB.colorSpace).toBe(SRGBColorSpace)
    expect(mocks.applyFoliageTransmission).toHaveBeenCalledWith(st9Mat, maskA)
    expect(mocks.applyFoliageTransmission).toHaveBeenCalledWith(srgbMat, maskB)
    expect(mocks.applyShadingQuality).toHaveBeenCalledWith(st9Mat, 'performance', 'standard')

    scope.stop()
  })

  it('awaits GPU preparation before mounting terrain and disposes if cancelled mid-prepare', async () => {
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => encodeUrlTag(url),
    }))
    vi.stubGlobal('fetch', fetchMock)

    const baseScene = makeBaseScene()
    const baseMesh = baseScene.children[0] as Mesh
    const geoDispose = vi.spyOn(baseMesh.geometry, 'dispose')
    const defaultScene = makeDockDefaultScene()
    mocks.parseAsync.mockImplementation(async (bytes) => ({
      scene: decodeUrlTag(bytes) === BASE_TERRAIN_URL ? baseScene : defaultScene,
    }))

    const prepGate = createDeferred<boolean>()
    let capturedStale: (() => boolean) | undefined
    mocks.prepareSceneObject.mockImplementation((root, stale) => {
      if (root === baseScene) {
        capturedStale = stale
        return prepGate.promise
      }
      return Promise.resolve(true)
    })

    const baseEnabled = ref(true)
    const selection = ref<HomeDockSelection>(defaultSelection())
    const scope = effectScope()
    const state = scope.run(() => useHomeTerrain(baseEnabled, selection))!
    await flushAsync()

    // Base terrain must stay unmounted until GPU preparation resolves.
    expect(state.baseObject.value).toBeNull()
    expect(capturedStale?.()).toBe(false)

    // Cancelling mid-prepare flips stale and disposes the parsed scene once settled.
    baseEnabled.value = false
    await nextTick()
    expect(capturedStale?.()).toBe(true)
    prepGate.resolve(false)
    await flushAsync()

    expect(state.baseObject.value).toBeNull()
    expect(geoDispose).toHaveBeenCalledTimes(1)

    scope.stop()
  })

  it('loads tier-matched terrain/dock GLBs, falls back on 404, and disposes previous tier on materialAssetProfile switch', async () => {
    const settingsStore = useSettingsStore()
    settingsStore.settings.materialAssetProfile = 'low'

    const lowBaseUrl = BASE_TERRAIN_URL.replace('home-terrain.glb', 'home-terrain-low.glb')
    const liteBaseUrl = BASE_TERRAIN_URL.replace('home-terrain.glb', 'home-terrain-lite.glb')
    const lowDockUrl = DOCK_DEFAULT_URL.replace(
      'home-dock-default.glb',
      'home-dock-default-low.glb'
    )

    const fetchMock = vi.fn(async (url: string) => {
      // Simulate home-terrain-low.glb missing (404) -> falls back to home-terrain-lite.glb.
      if (url === lowBaseUrl) {
        return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }
      }
      return { ok: true, status: 200, arrayBuffer: async () => encodeUrlTag(url) }
    })
    vi.stubGlobal('fetch', fetchMock)

    const scenesByUrl = new Map<string, Object3D>()
    mocks.parseAsync.mockImplementation(async (bytes) => {
      const url = decodeUrlTag(bytes)
      const scene = url.includes('home-dock-default') ? makeDockDefaultScene() : makeBaseScene()
      scenesByUrl.set(url, scene)
      return { scene }
    })

    const baseEnabled = ref(true)
    const selection = ref<HomeDockSelection>(defaultSelection())
    const scope = effectScope()
    const state = scope.run(() => useHomeTerrain(baseEnabled, selection, 'original'))!
    await flushAsync()

    // Base terrain tried -low (404) then fell back to -lite; dock-default succeeded directly on -low.
    expect(fetchMock).toHaveBeenCalledWith(
      lowBaseUrl,
      expect.objectContaining({
        headers: { Accept: 'model/gltf-binary' },
      })
    )
    expect(fetchMock).toHaveBeenCalledWith(liteBaseUrl, expect.any(Object))
    expect(fetchMock).toHaveBeenCalledWith(lowDockUrl, expect.any(Object))
    expect(fetchMock).not.toHaveBeenCalledWith(BASE_TERRAIN_URL, expect.any(Object))

    const initialBase = scenesByUrl.get(liteBaseUrl)!
    const initialDock = scenesByUrl.get(lowDockUrl)!
    expect(state.baseObject.value).toBe(initialBase)
    expect(state.decorObjects.value).toEqual([initialDock])

    const initialBaseGeoDispose = vi.spyOn((initialBase.children[0] as Mesh).geometry, 'dispose')
    const initialDockGeoDispose = vi.spyOn(
      (initialDock.getObjectByName('group-1')!.children[0] as Mesh).geometry,
      'dispose'
    )

    // Switching materialAssetProfile from low -> full disposes old tier and loads full GLBs.
    settingsStore.settings.materialAssetProfile = 'full'
    await flushAsync()

    expect(initialBaseGeoDispose).toHaveBeenCalledTimes(1)
    expect(initialDockGeoDispose).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(BASE_TERRAIN_URL, expect.any(Object))
    expect(fetchMock).toHaveBeenCalledWith(DOCK_DEFAULT_URL, expect.any(Object))
    expect(state.baseObject.value).toBe(scenesByUrl.get(BASE_TERRAIN_URL))
    expect(state.decorObjects.value).toEqual([scenesByUrl.get(DOCK_DEFAULT_URL)])

    scope.stop()
  })
})
