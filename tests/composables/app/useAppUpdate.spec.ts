import { describe, expect, it, vi } from 'vitest'
import {
  createAppUpdateMonitor,
  extractBuildIdFromHtml,
  type SwContainerLike,
} from '@/composables/app/useAppUpdate'

function createMockSwEnvironment(initiallyControlled: boolean) {
  let controller: ServiceWorker | null = initiallyControlled ? ({} as ServiceWorker) : null
  const containerListeners = new Map<string, Set<() => void>>()
  const regListeners = new Map<string, Set<() => void>>()
  const updateMock = vi.fn().mockResolvedValue(undefined)

  const registration = {
    update: updateMock,
    addEventListener: vi.fn((type: string, cb: () => void) => {
      let set = regListeners.get(type)
      if (!set) {
        set = new Set()
        regListeners.set(type, set)
      }
      set.add(cb)
    }),
    removeEventListener: vi.fn((type: string, cb: () => void) => {
      regListeners.get(type)?.delete(cb)
    }),
  } as unknown as ServiceWorkerRegistration

  const container: SwContainerLike = {
    get controller() {
      return controller
    },
    register: vi.fn().mockResolvedValue(registration),
    addEventListener: vi.fn((type: string, cb: () => void) => {
      let set = containerListeners.get(type)
      if (!set) {
        set = new Set()
        containerListeners.set(type, set)
      }
      set.add(cb)
    }),
    removeEventListener: vi.fn((type: string, cb: () => void) => {
      containerListeners.get(type)?.delete(cb)
    }),
  }

  return {
    container,
    registration,
    updateMock,
    emitUpdateFound() {
      for (const cb of regListeners.get('updatefound') ?? []) cb()
    },
    emitControllerChange() {
      controller = {} as ServiceWorker
      for (const cb of containerListeners.get('controllerchange') ?? []) cb()
    },
  }
}

describe('useAppUpdate', () => {
  it('extracts bm-build meta content regardless of attribute order', () => {
    expect(
      extractBuildIdFromHtml(
        '<!doctype html><html><head><meta name="bm-build" content="3f301a20:2026-12-24T00:00:00.000Z" /></head></html>'
      )
    ).toBe('3f301a20:2026-12-24T00:00:00.000Z')

    expect(
      extractBuildIdFromHtml(
        "<html><head><meta content='abcd1234:2026-12-24T01:00:00.000Z' name='bm-build'></head></html>"
      )
    ).toBe('abcd1234:2026-12-24T01:00:00.000Z')

    expect(extractBuildIdFromHtml('<html><head><title>No meta</title></head></html>')).toBeNull()
  })

  it('notifies immediately on SW updatefound before precaching finishes and deduplicates controllerchange', async () => {
    let remoteBuild = 'v2:2026-12-24T00:10:00.000Z'
    const sw = createMockSwEnvironment(true)

    let reloadAction: (() => void) | undefined
    const notifyUpdate = vi.fn((onReload: () => void) => {
      reloadAction = onReload
    })
    const reload = vi.fn()

    const monitor = createAppUpdateMonitor({
      currentBuildId: 'v1:2026-12-24T00:00:00.000Z',
      baseUrl: '/',
      enabled: true,
      getEntryUrl: () => 'https://build.infinitymomo.com/',
      fetchHtml: vi.fn(async () => `<head><meta name="bm-build" content="${remoteBuild}"></head>`),
      getServiceWorkerContainer: () => sw.container,
      notifyUpdate,
      reload,
    })

    monitor.start()
    await vi.waitFor(() => {
      expect(sw.container.register).toHaveBeenCalledWith('/sw.js', { scope: '/' })
    })

    // SW v2 starts installing (`updatefound`): notifies immediately without waiting for precache completion
    sw.emitUpdateFound()
    await vi.waitFor(() => {
      expect(notifyUpdate).toHaveBeenCalledTimes(1)
    })

    // When SW v2 finishes precaching and fires controllerchange for the same v2 build, no duplicate toast
    sw.emitControllerChange()
    await Promise.resolve()
    await Promise.resolve()
    expect(notifyUpdate).toHaveBeenCalledTimes(1)

    reloadAction?.()
    expect(reload).toHaveBeenCalledTimes(1)

    // Subsequent v3 SW update notifies again
    remoteBuild = 'v3:2026-12-24T00:20:00.000Z'
    sw.emitUpdateFound()
    await vi.waitFor(() => {
      expect(notifyUpdate).toHaveBeenCalledTimes(2)
    })

    monitor.stop()
  })

  it('warms offline HTML on first-visit claim without false toast and suppresses toast after early refresh into v2', async () => {
    const firstVisitSw = createMockSwEnvironment(false)
    const firstVisitFetch = vi.fn(
      async () => '<head><meta name="bm-build" content="v1:2026-12-24T00:00:00.000Z"></head>'
    )
    const firstVisitNotify = vi.fn()

    const firstMonitor = createAppUpdateMonitor({
      currentBuildId: 'v1:2026-12-24T00:00:00.000Z',
      enabled: true,
      getEntryUrl: () => 'https://build.infinitymomo.com/',
      fetchHtml: firstVisitFetch,
      getServiceWorkerContainer: () => firstVisitSw.container,
      notifyUpdate: firstVisitNotify,
    })

    firstMonitor.start()
    firstVisitSw.emitControllerChange()
    await vi.waitFor(() => {
      expect(firstVisitFetch).toHaveBeenCalledTimes(1)
    })
    expect(firstVisitNotify).not.toHaveBeenCalled()
    firstMonitor.stop()

    // User refreshed early into v2 while old v1 SW was still active; later v2 SW finishes precaching & claims
    const earlyRefreshSw = createMockSwEnvironment(true)
    const earlyRefreshNotify = vi.fn()

    const secondMonitor = createAppUpdateMonitor({
      currentBuildId: 'v2:2026-12-24T00:10:00.000Z',
      enabled: true,
      getEntryUrl: () => 'https://build.infinitymomo.com/en/',
      fetchHtml: vi.fn(
        async () => '<head><meta name="bm-build" content="v2:2026-12-24T00:10:00.000Z"></head>'
      ),
      getServiceWorkerContainer: () => earlyRefreshSw.container,
      notifyUpdate: earlyRefreshNotify,
    })

    secondMonitor.start()
    earlyRefreshSw.emitControllerChange()
    await Promise.resolve()
    await Promise.resolve()

    expect(earlyRefreshNotify).not.toHaveBeenCalled()
    secondMonitor.stop()
  })

  it('falls back to notifying on controllerchange when HTML lacks bm-build meta', async () => {
    const sw = createMockSwEnvironment(true)
    const notifyUpdate = vi.fn()

    const monitor = createAppUpdateMonitor({
      currentBuildId: 'v1:2026-12-24T00:00:00.000Z',
      enabled: true,
      getEntryUrl: () => 'https://build.infinitymomo.com/',
      fetchHtml: vi.fn(async () => '<html><head></head></html>'),
      getServiceWorkerContainer: () => sw.container,
      notifyUpdate,
    })

    monitor.start()
    sw.emitControllerChange()
    await vi.waitFor(() => {
      expect(notifyUpdate).toHaveBeenCalledTimes(1)
    })

    monitor.stop()
  })
})
