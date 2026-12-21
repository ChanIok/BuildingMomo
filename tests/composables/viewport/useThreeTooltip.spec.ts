import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, ref, type EffectScope } from 'vue'
import { PerspectiveCamera } from 'three'
import type { InteractionAdapter, RaycastHit } from '@/composables/renderer/types'
import { useThreeTooltip } from '@/composables/viewport/useThreeTooltip'
import { disablePerf, enablePerf, resetPerf, snapshotPerf } from '@/lib/perf/renderProfiler'
import { makeAppItem } from '../../fixtures/item'

const mocks = vi.hoisted(() => ({
  itemsMap: new Map<string, ReturnType<typeof makeAppItem>>(),
  editorStore: {
    selectionCategoryIds: null as Set<number> | null,
    get itemsMap() {
      return mocks.itemsMap
    },
  },
  uiStore: {
    isSelectingOrigin: false,
    isSelectingPivotItem: false,
    isSelectingAlignReference: false,
    isSelectingQuickAlignTarget: false,
    isSelectingReplaceTarget: false,
    editorContainerRect: { left: 0, top: 0, width: 1000, height: 800 },
  },
  getFurniture: vi.fn((id: number) => ({
    name_cn: `家具${id}`,
    name_en: `Item ${id}`,
  })),
  getIconUrl: vi.fn((id: number) => `icon-${id}.webp`),
}))

vi.mock('@/stores/editorStore', () => ({ useEditorStore: () => mocks.editorStore }))
vi.mock('@/stores/uiStore', () => ({ useUIStore: () => mocks.uiStore }))
vi.mock('@/stores/gameDataStore', () => ({
  useGameDataStore: () => ({
    getFurniture: mocks.getFurniture,
    getIconUrl: mocks.getIconUrl,
  }),
}))
vi.mock('@/composables/app/useI18n', () => ({
  useI18n: () => ({ t: (k: string) => k, locale: ref('zh') }),
}))
vi.mock('@/composables/editor/useSelectionFilter', () => ({
  useSelectionFilter: () => ({ isItemSelectable: () => true }),
}))

let scope: EffectScope | null = null

beforeEach(() => {
  mocks.itemsMap = new Map([
    ['a', makeAppItem({ internalId: 'a', gameId: 1001, instanceId: 11 })],
    ['b', makeAppItem({ internalId: 'b', gameId: 1002, instanceId: 22 })],
  ])
  mocks.getFurniture.mockClear()
  mocks.getIconUrl.mockClear()
  disablePerf()
  resetPerf()
})

afterEach(() => {
  scope?.stop()
  scope = null
  disablePerf()
  resetPerf()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function makePointerEvent(clientX: number, clientY: number): PointerEvent {
  return { clientX, clientY, buttons: 0, pointerType: 'mouse' } as PointerEvent
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

describe('useThreeTooltip rAF coalescing and same-hit fast path', () => {
  it('coalesces high-frequency pointermove bursts to one pick per frame and skips redundant state updates on the same item', async () => {
    const rafCallbacks = new Map<number, FrameRequestCallback>()
    let nextRafId = 1
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextRafId++
      rafCallbacks.set(id, cb)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafCallbacks.delete(id)
    })

    const flushRaf = async () => {
      const batch = [...rafCallbacks.values()]
      rafCallbacks.clear()
      for (const cb of batch) cb(performance.now())
      await flushMicrotasks()
    }

    let currentHit: RaycastHit | null = { instanceId: 0, internalId: 'a', distance: 100 }
    const pickAsync = vi.fn(async () => currentHit)
    const cancelPick = vi.fn()
    const adapter = ref<InteractionAdapter>({
      pick: () => currentHit,
      pickAsync,
      cancelPick,
      forEachRegionCenterCandidate: () => {},
    })

    const camera = ref(new PerspectiveCamera())
    const container = ref({} as HTMLElement)
    const enabled = ref(true)
    const setHoveredItemId = vi.fn()

    enablePerf()
    scope = effectScope()
    const tooltip = scope.run(() =>
      useThreeTooltip(camera, container, adapter, enabled, ref(false), setHoveredItemId)
    )!

    // Burst of 10 raw pointermove events inside a single frame coalesces to 1 rAF pick.
    for (let i = 0; i < 10; i++) {
      tooltip.handlePointerMove(makePointerEvent(100 + i * 5, 200 + i * 3), false)
    }
    expect(pickAsync).not.toHaveBeenCalled()
    expect(rafCallbacks.size).toBe(1)

    await flushRaf()
    expect(pickAsync).toHaveBeenCalledTimes(1)
    expect(tooltip.tooltipVisible.value).toBe(true)
    expect(tooltip.tooltipData.value?.gameId).toBe(1001)
    expect(tooltip.tooltipData.value?.position).toEqual({ x: 145, y: 227 })
    expect(setHoveredItemId).toHaveBeenCalledTimes(1)
    expect(setHoveredItemId).toHaveBeenLastCalledWith('a', currentHit)
    expect(mocks.getFurniture).toHaveBeenCalledTimes(1)

    // Moving further on the SAME item updates position in place without reallocating tooltipData or re-calling setHoveredItemId,
    // and coalesces reactive tooltipPosition updates until the rAF flush.
    const prevDataObj = tooltip.tooltipData.value
    const prevPos = tooltip.tooltipPosition.value
    tooltip.handlePointerMove(makePointerEvent(220, 310), false)
    expect(tooltip.tooltipData.value).toBe(prevDataObj)
    expect(tooltip.tooltipData.value?.position).toEqual({ x: 220, y: 310 })
    expect(tooltip.tooltipPosition.value).toBe(prevPos)

    await flushRaf()
    expect(tooltip.tooltipPosition.value).toEqual({ x: 220, y: 310 })
    expect(pickAsync).toHaveBeenCalledTimes(2)
    expect(tooltip.tooltipData.value).toBe(prevDataObj)
    expect(setHoveredItemId).toHaveBeenCalledTimes(1)
    expect(mocks.getFurniture).toHaveBeenCalledTimes(1)

    // Moving onto a DIFFERENT item updates tooltipData and calls setHoveredItemId.
    currentHit = { instanceId: 1, internalId: 'b', distance: 90 }
    tooltip.handlePointerMove(makePointerEvent(300, 400), false)
    await flushRaf()
    expect(tooltip.tooltipData.value?.gameId).toBe(1002)
    expect(setHoveredItemId).toHaveBeenCalledTimes(2)
    expect(setHoveredItemId).toHaveBeenLastCalledWith('b', currentHit)

    // Hiding tooltip cancels any queued rAF pick so leaving the canvas never triggers a stale hover.
    tooltip.handlePointerMove(makePointerEvent(350, 420), false)
    expect(rafCallbacks.size).toBe(1)
    tooltip.hideTooltip()
    expect(rafCallbacks.size).toBe(0)
    expect(tooltip.tooltipVisible.value).toBe(false)
    expect(setHoveredItemId).toHaveBeenLastCalledWith(null, null)

    const snap = snapshotPerf()
    expect(snap.counters['pointer.move.events']).toBe(13)
    expect(snap.counters['hover.pick.executed']).toBe(3)
    expect(snap.phases['hover.pick']?.count).toBe(3)
    expect(snap.phases['hover.stateUpdate']?.count).toBe(3)
  })
})
