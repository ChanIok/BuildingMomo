import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import {
  BoxGeometry,
  Data3DTexture,
  Group,
  InstancedMesh,
  MeshBasicMaterial,
  ShaderMaterial,
} from 'three'
import { initBVH } from '@/composables/renderer/bvh'
import { useBoxMode } from '@/composables/renderer/modes/useBoxMode'
import { useSimpleBoxMode } from '@/composables/renderer/modes/useSimpleBoxMode'
import { useIconMode } from '@/composables/renderer/modes/useIconMode'
import { useModelMode } from '@/composables/renderer/modes/useModelMode'
import { useLoadingStore } from '@/stores/loadingStore'
import { makeAppItem } from '../../fixtures/item'

const mocks = vi.hoisted(() => ({
  editor: {
    activeScheme: null as any,
    sceneVersion: 0,
    renderItemIds: null as ReadonlySet<string> | null,
    getRenderChanges: vi.fn(() => null as any),
  },
  settings: {
    threeSymbolScale: 1,
    modelAssetProfile: 'full',
    materialAssetProfile: 'full',
  },
  iconAtlas: null as any,
  layer: null as any,
}))

vi.mock('@/stores/editorStore', () => ({ useEditorStore: () => mocks.editor }))
vi.mock('@/stores/settingsStore', () => ({
  useSettingsStore: () => ({ settings: mocks.settings }),
}))
vi.mock('@/stores/gameDataStore', () => ({
  useGameDataStore: () => ({
    furnitureDBRevision: 1,
    getFurnitureSize: () => [100, 100, 100],
    getFurnitureModelConfig: () => undefined,
  }),
}))
vi.mock('@/composables/renderer/useThreeIconManager', () => ({
  getThreeIconManager: () => mocks.iconAtlas,
  disposeThreeIconManager: vi.fn(),
}))
vi.mock('@/composables/renderer/useFurnitureRender', () => ({
  readyFurnitureRender: async () => mocks.layer,
}))
vi.mock('@/composables/renderer/furnitureRenderState', () => ({
  furnitureRender: {
    get value() {
      return mocks.layer
    },
  },
}))
vi.mock('@/composables/viewport/useSceneInvalidate', () => ({ invalidateScene: vi.fn() }))

beforeEach(() => {
  initBVH()
  setActivePinia(createPinia())
  vi.stubGlobal('window', globalThis)
  mocks.settings.threeSymbolScale = 1
  mocks.settings.modelAssetProfile = 'full'
  mocks.settings.materialAssetProfile = 'full'
  mocks.editor.sceneVersion = 0
  mocks.editor.renderItemIds = null
  mocks.editor.getRenderChanges.mockReset().mockReturnValue(null)
})

afterEach(() => {
  useLoadingStore().cancelLoading()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('InstancedMesh GPU disposal and IconAtlas sync', () => {
  it('disposes old InstancedMesh GPU buffers on pool growth and unmount in box and simple-box modes', () => {
    const box = useBoxMode()
    const small = Array.from({ length: 10 }, (_, i) => makeAppItem({ internalId: `b-${i}` }))
    box.rebuild(small)
    const firstBoxMesh = box.mesh.value!
    const firstBoxDispose = vi.spyOn(firstBoxMesh, 'dispose')

    const large = Array.from({ length: 2000 }, (_, i) => makeAppItem({ internalId: `b-${i}` }))
    box.rebuild(large)
    expect(box.mesh.value).not.toBe(firstBoxMesh)
    expect(firstBoxDispose).toHaveBeenCalledOnce()

    const secondBoxDispose = vi.spyOn(box.mesh.value!, 'dispose')
    box.dispose()
    expect(secondBoxDispose).toHaveBeenCalledOnce()

    const simple = useSimpleBoxMode()
    simple.rebuild(small)
    const firstSimpleMesh = simple.mesh.value!
    const firstSimpleDispose = vi.spyOn(firstSimpleMesh, 'dispose')
    simple.rebuild(large)
    expect(simple.mesh.value).not.toBe(firstSimpleMesh)
    expect(firstSimpleDispose).toHaveBeenCalledOnce()

    const secondSimpleDispose = vi.spyOn(simple.mesh.value!, 'dispose')
    simple.dispose()
    expect(secondSimpleDispose).toHaveBeenCalledOnce()
  })

  it('rebinds IconAtlas textureArray even when rebuild aborts stale after preloadIcons expands the atlas', async () => {
    let currentTexture = new Data3DTexture(new Uint8Array(4), 1, 1, 1)
    let capacity = 32
    let finishExpand!: () => void
    mocks.iconAtlas = {
      initTextureArray: vi.fn(() => currentTexture),
      getTextureArray: () => currentTexture,
      getCurrentCapacity: () => capacity,
      getUnloadedIcons: vi.fn((ids: number[]) => (ids.includes(2) ? [2] : [])),
      preloadIcons: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishExpand = () => {
              currentTexture.dispose()
              currentTexture = new Data3DTexture(new Uint8Array(8), 1, 1, 2)
              capacity = 64
              resolve()
            }
          })
      ),
      getTextureIndex: () => 0,
    }

    const icon = useIconMode()
    const itemA = makeAppItem({ internalId: 'a', gameId: 1 })
    const itemB = makeAppItem({ internalId: 'b', gameId: 2 })
    expect(await icon.rebuild([itemA])).toBe(true)
    const mat = icon.mesh.value!.material as ShaderMaterial
    const initialTexture = mat.uniforms.textureArray!.value
    expect(initialTexture).toBe(currentTexture)

    let stale = false
    const pending = icon.rebuild([itemA, itemB], () => stale)
    await vi.waitFor(() => expect(finishExpand).toBeTypeOf('function'))
    stale = true
    finishExpand()
    expect(await pending).toBe(false)

    // Even though rebuild returned false due to stale, the live material points to the new Data3DTexture.
    expect(mat.uniforms.textureArray!.value).toBe(currentTexture)
    expect(mat.uniforms.textureArray!.value).not.toBe(initialTexture)
    expect(mat.uniforms.textureDepth!.value).toBe(64)

    const meshDispose = vi.spyOn(icon.mesh.value!, 'dispose')
    icon.dispose()
    expect(meshDispose).toHaveBeenCalledOnce()
    currentTexture.dispose()
  })
})

describe('useModelMode tier-switch partial asset failure', () => {
  it('falls back a single failing lite asset without aborting the entire tier switch', async () => {
    const itemA = makeAppItem({ internalId: 'a', gameId: 1 })
    const itemB = makeAppItem({ internalId: 'b', gameId: 2 })
    mocks.editor.activeScheme = { id: 'scheme-1', items: { value: [itemA, itemB] } }

    const batches = new Map<number, InstancedMesh>()
    const instances = new Map<string, { mesh: InstancedMesh; index: number }>()
    let currentTier = 'full'
    const insert = (entries: any[]) => {
      for (const entry of entries) {
        let mesh = batches.get(entry.assetId)
        if (!mesh) {
          mesh = new InstancedMesh(new BoxGeometry(), new MeshBasicMaterial(), 8)
          mesh.count = 0
          batches.set(entry.assetId, mesh)
        }
        const index = mesh.count++
        mesh.setMatrixAt(index, entry.matrix)
        instances.set(entry.id, { mesh, index })
      }
    }
    mocks.layer = {
      root: new Group(),
      batches,
      getConfig: () => ({ componentCount: 1, customData: [0], colorings: {} }),
      getModelBounds: () => undefined,
      getInstance: (id: string) => instances.get(id),
      getBatchInstances: (id: number) =>
        [...instances]
          .filter(([, entry]) => entry.mesh === batches.get(id))
          .sort(([, l], [, r]) => l.index - r.index)
          .map(([k]) => k),
      load: vi.fn(async ([id]: number[]) => {
        if (currentTier === 'lite' && id === 2) throw new Error('missing lite asset 2')
      }),
      setTiers: vi.fn(async (selection: { model: string }) => {
        if (selection.model === 'lite' && batches.has(2)) {
          throw new Error('missing lite asset 2')
        }
        currentTier = selection.model
      }),
      replaceAll: vi.fn(async (entries: any[]) => {
        batches.clear()
        instances.clear()
        insert(entries)
      }),
      upsert: vi.fn(async (entries: any[]) => insert(entries)),
      updateMatrices: vi.fn(),
      updateDyes: vi.fn(),
      remove: vi.fn((ids: string[]) => {
        for (const id of ids) {
          const entry = instances.get(id)
          if (!entry) continue
          instances.delete(id)
          entry.mesh.count--
          if (!entry.mesh.count) {
            for (const [assetId, mesh] of batches) if (mesh === entry.mesh) batches.delete(assetId)
          }
        }
      }),
    }

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const loading = useLoadingStore()
    const updateParallel = vi.spyOn(loading, 'updateParallelProgress')
    const mode = useModelMode()
    try {
      expect(await mode.rebuild()).toBe(true)
      expect(mode.fallbackMesh.value?.count).toBe(0)

      updateParallel.mockClear()
      mocks.settings.modelAssetProfile = 'lite'
      expect(await mode.rebuild()).toBe(true)
      expect(currentTier).toBe('lite')
      expect(mocks.layer.getInstance('a')).toBeDefined()
      expect(mocks.layer.getInstance('b')).toBeUndefined()
      expect(mode.fallbackMesh.value?.count).toBe(1)
      expect(mode.idToIndexMap.value.size).toBe(2)
      expect(loading.error).toBeNull()
      expect(updateParallel.mock.calls.some(([, , failed]) => failed === 1)).toBe(true)
    } finally {
      warn.mockRestore()
      mode.dispose()
      for (const mesh of batches.values()) {
        mesh.geometry.dispose()
        ;(mesh.material as MeshBasicMaterial).dispose()
        mesh.dispose()
      }
    }
  })
})
