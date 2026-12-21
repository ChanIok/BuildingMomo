import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { Texture } from 'three'
import { useThreeBackground } from '@/composables/environment/useThreeBackground'

const loaderState = vi.hoisted(() => ({
  load: vi.fn(),
  createdTextures: [] as Texture[],
}))

vi.mock('three', async (importOriginal) => {
  const actual = await importOriginal<typeof import('three')>()
  return {
    ...actual,
    TextureLoader: class {
      load(url: string, onLoad?: (tex: Texture) => void) {
        loaderState.load(url, onLoad)
      }
    },
  }
})

describe('useThreeBackground lazy texture lifecycle', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() })
    setActivePinia(createPinia())
    loaderState.load.mockReset()
    loaderState.createdTextures.length = 0
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('resolves map metrics immediately from defaultImageSize and loads/disposes texture lazily with enabled', async () => {
    loaderState.load.mockImplementation((_url: string, onLoad?: (tex: Texture) => void) => {
      const tex = new Texture()
      tex.image = { width: 4096, height: 4096 }
      loaderState.createdTextures.push(tex)
      onLoad?.(tex)
    })

    const enabled = ref(false)
    const scope = effectScope()
    const bg = scope.run(() =>
      useThreeBackground('/assets/home.webp', {
        scale: 10,
        offset: [-1000, -2000],
        defaultImageSize: { width: 4096, height: 4096 },
        enabled,
      })
    )!

    // Metrics resolve synchronously without loading the 4096x4096 texture when 3D terrain covers it.
    expect(loaderState.load).not.toHaveBeenCalled()
    expect(bg.backgroundTexture.value).toBeNull()
    expect(bg.backgroundSize.value).toEqual({ width: 40960, height: 40960 })
    expect(bg.mapCenter.value).toEqual([-1000 + 20480, -2000 + 20480, 0])
    expect(bg.backgroundPosition.value).toEqual([-1000 + 20480, -(-2000 + 20480), -2])

    // Enabling loads home.webp and binds it to backgroundTodMaterial.
    enabled.value = true
    await nextTick()
    expect(loaderState.load).toHaveBeenCalledTimes(1)
    const firstTex = loaderState.createdTextures[0]!
    const disposeSpy = vi.spyOn(firstTex, 'dispose')
    expect(bg.backgroundTexture.value).toBe(firstTex)
    expect(bg.backgroundTodMaterial.map).toBe(firstTex)

    // Disabling (e.g. re-enabling 3D terrain) disposes the texture immediately.
    enabled.value = false
    await nextTick()
    expect(disposeSpy).toHaveBeenCalledTimes(1)
    expect(bg.backgroundTexture.value).toBeNull()
    expect(bg.backgroundTodMaterial.map).toBeNull()

    scope.stop()
  })
})
