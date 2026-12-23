import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useIconLoader } from '@/composables/renderer/useIconLoader'

const mockGameDataStore = vi.hoisted(() => ({
  isInitialized: false,
  getIconUrl: vi.fn((_itemId: number) => ''),
}))

vi.mock('@/stores/gameDataStore', () => ({
  useGameDataStore: () => mockGameDataStore,
}))

class FakeImage {
  complete = false
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  private _src = ''

  get src() {
    return this._src
  }

  set src(value: string) {
    this._src = value
    queueMicrotask(() => {
      this.complete = true
      this.onload?.()
    })
  }
}

beforeEach(() => {
  mockGameDataStore.isInitialized = false
  mockGameDataStore.getIconUrl.mockReset().mockReturnValue('')
  vi.stubGlobal('Image', FakeImage)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('useIconLoader', () => {
  it('does not poison iconCache when gameDataStore is not yet initialized, then loads once initialized', async () => {
    const loader = useIconLoader()

    const beforeInit = await loader.loadIcon(1001)
    expect(beforeInit).toBeNull()
    expect(loader.getCacheStats()).toEqual({ cachedCount: 0, loadingCount: 0 })

    mockGameDataStore.isInitialized = true
    mockGameDataStore.getIconUrl.mockReturnValue('https://cdn.example/1001.webp')

    const afterInit = await loader.loadIcon(1001)
    expect(afterInit).toBeInstanceOf(FakeImage)
    expect(afterInit?.src).toBe('https://cdn.example/1001.webp')
    expect(loader.isIconLoaded(1001)).toBe(true)
    expect(loader.getCacheStats()).toEqual({ cachedCount: 1, loadingCount: 0 })

    // Subsequent loads hit cache without querying getIconUrl again.
    mockGameDataStore.getIconUrl.mockClear()
    const cached = await loader.loadIcon(1001)
    expect(cached).toBe(afterInit)
    expect(mockGameDataStore.getIconUrl).not.toHaveBeenCalled()
  })

  it('caches null without leaking loadingPromises when iconUrl is missing after initialization', async () => {
    const loader = useIconLoader()
    mockGameDataStore.isInitialized = true
    mockGameDataStore.getIconUrl.mockReturnValue('')

    expect(await loader.loadIcon(9999)).toBeNull()
    expect(loader.getCacheStats()).toEqual({ cachedCount: 1, loadingCount: 0 })

    mockGameDataStore.getIconUrl.mockClear()
    expect(await loader.loadIcon(9999)).toBeNull()
    expect(mockGameDataStore.getIconUrl).not.toHaveBeenCalled()
  })
})
