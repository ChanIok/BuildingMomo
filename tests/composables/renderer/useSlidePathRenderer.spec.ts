import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, type EffectScope } from 'vue'
import { Matrix4, OrthographicCamera } from 'three'
import { useEditorStore } from '@/stores/editorStore'
import { useSlidePathRenderer } from '@/composables/renderer/useSlidePathRenderer'
import { SLIDE_PATH_GAME_ID } from '@/lib/geometry/slidePath'
import { makeAppItem } from '../../fixtures/item'

const invalidateSceneMock = vi.hoisted(() => vi.fn())

vi.mock('@/composables/app/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}))

vi.mock('@/composables/viewport/useSceneInvalidate', () => ({
  invalidateScene: invalidateSceneMock,
}))

let scope: EffectScope

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} })
  invalidateSceneMock.mockReset()
  setActivePinia(createPinia())
  scope = effectScope()
})

afterEach(() => {
  scope.stop()
  vi.unstubAllGlobals()
})

it('visits all slide-path points and segments during region candidate iteration without premature dedup', () => {
  const editorStore = useEditorStore()
  editorStore.createScheme('SlidePath')
  const scheme = editorStore.activeScheme!
  scheme.items.value = [
    makeAppItem({
      internalId: 'slide-1',
      gameId: SLIDE_PATH_GAME_ID,
      x: -400,
      y: 0,
      z: 0,
      extra: {
        Scale: { X: 1, Y: 1, Z: 1 },
        AttachID: 0,
        TempInfo: {
          points: [
            [0, 0, 0],
            [0, 800, 0],
          ],
        },
      },
    }),
  ]

  const renderer = scope.run(() => useSlidePathRenderer())!
  const camera = new OrthographicCamera(-500, 500, 500, -500, 1, 2000)
  camera.position.set(0, 0, 1000)
  camera.lookAt(0, 0, 0)
  camera.updateMatrixWorld(true)

  const visitedCenters: Array<{ internalId: string; x: number; y: number }> = []
  renderer.interactionAdapter.value.forEachRegionCenterCandidate(
    camera,
    { width: 1000, height: 1000 },
    ({ internalId, center }) => {
      visitedCenters.push({ internalId, x: center.x, y: center.y })
    }
  )

  // 2 points (x=100, x=900) + 1 midpoint segment (x=500) -> 3 distinct projected candidates.
  expect(visitedCenters.length).toBeGreaterThanOrEqual(3)
  // A marquee covering only the right half (x > 700) must still see the second point (x=900).
  const rightHits = visitedCenters.filter((c) => c.x >= 700 && c.x <= 1000)
  expect(rightHits.some((c) => c.internalId === 'slide-1')).toBe(true)
})

it('skips rebuild, drag preview, and invalidateScene when scheme has zero slide paths', async () => {
  const editorStore = useEditorStore()
  editorStore.createScheme('NoSlidePaths')
  const scheme = editorStore.activeScheme!
  const chair = makeAppItem({ internalId: 'chair-1', gameId: 1001 })
  scheme.items.value = [chair]

  const renderer = scope.run(() => useSlidePathRenderer())!
  expect(invalidateSceneMock).not.toHaveBeenCalled()

  // Selecting regular items must not trigger invalidateScene.
  scheme.selectedItemIds.value = new Set(['chair-1'])
  editorStore.triggerSelectionUpdate()
  await nextTick()
  expect(invalidateSceneMock).not.toHaveBeenCalled()

  // Moving a regular item via tracked render transaction skips O(N) rebuild and invalidateScene.
  const prevVersion = editorStore.sceneVersion
  const movedChair = { ...chair, x: 200 }
  scheme.items.value = [movedChair]
  editorStore.triggerSceneUpdate()
  editorStore.recordRenderTransaction(
    {
      id: 'tx-move-chair',
      schemeId: scheme.id,
      createdAt: 0,
      intent: 'move',
      ops: [
        {
          type: 'patch_items',
          changes: [{ itemId: 'chair-1', before: chair, after: movedChair }],
        },
      ],
    },
    prevVersion
  )
  await nextTick()
  expect(invalidateSceneMock).not.toHaveBeenCalled()

  // Gizmo drag preview early-outs when no slide paths exist.
  renderer.updateItemWorldMatrices(new Map([['chair-1', new Matrix4()]]))
  expect(invalidateSceneMock).not.toHaveBeenCalled()
})

it('skips color refresh and invalidateScene when selection changes only affect non-slide-path items', async () => {
  const editorStore = useEditorStore()
  editorStore.createScheme('MixedSlidePath')
  const scheme = editorStore.activeScheme!
  scheme.items.value = [
    makeAppItem({ internalId: 'chair-1', gameId: 1001 }),
    makeAppItem({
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
    }),
  ]

  scope.run(() => useSlidePathRenderer())!
  invalidateSceneMock.mockClear()

  // Selecting an unrelated chair does not affect slide-path colors.
  scheme.selectedItemIds.value = new Set(['chair-1'])
  editorStore.triggerSelectionUpdate()
  await nextTick()
  expect(invalidateSceneMock).not.toHaveBeenCalled()

  // Selecting the slide path itself refreshes colors and invalidates once.
  scheme.selectedItemIds.value = new Set(['slide-1'])
  editorStore.triggerSelectionUpdate()
  await nextTick()
  expect(invalidateSceneMock).toHaveBeenCalledTimes(1)
})
