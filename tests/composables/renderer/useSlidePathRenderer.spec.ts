import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref, type EffectScope } from 'vue'
import { Matrix4, OrthographicCamera, Vector3 } from 'three'
import { useEditorStore } from '@/stores/editorStore'
import { useUIStore } from '@/stores/uiStore'
import { useSlidePathRenderer } from '@/composables/renderer/useSlidePathRenderer'
import { SLIDE_PATH_GAME_ID } from '@/lib/geometry/slidePath'
import { matrixTransform } from '@/lib/transform/matrixTransform'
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

it('suppresses segmentMesh and renders compact selected-only pointMesh under native spline mode while keeping math-based marquee candidates', async () => {
  const editorStore = useEditorStore()
  const uiStore = useUIStore()
  editorStore.createScheme('NativeSpline')
  const scheme = editorStore.activeScheme!
  scheme.items.value = [
    makeAppItem({ internalId: 'chair-1', gameId: 1001 }),
    makeAppItem({
      internalId: 'slide-1',
      gameId: SLIDE_PATH_GAME_ID,
      x: -400,
      y: 200,
      z: 0,
      extra: {
        Scale: { X: 1, Y: 1, Z: 1 },
        AttachID: 0,
        TempInfo: {
          points: [
            [0, 0, 0],
            [0, 400, 0],
            [0, 800, 0],
          ],
        },
      },
    }),
    makeAppItem({
      internalId: 'slide-2',
      gameId: SLIDE_PATH_GAME_ID,
      x: 0,
      y: -100,
      z: 0,
      extra: {
        Scale: { X: 1, Y: 1, Z: 1 },
        AttachID: 0,
        TempInfo: {
          points: [
            [0, 0, 0],
            [0, 300, 0],
          ],
        },
      },
    }),
  ]

  const nativeSplineActive = ref(true)
  const renderer = scope.run(() => useSlidePathRenderer({ nativeSplineActive }))!

  // Unselected under native spline mode: zero segments and zero spheres.
  expect(renderer.segmentMesh.value!.count).toBe(0)
  expect(renderer.pointMesh.value!.count).toBe(0)

  // Marquee/lasso still projects all points + segment midpoints in math even when mesh counts are 0.
  const camera = new OrthographicCamera(-500, 500, 500, -500, 1, 2000)
  camera.position.set(0, 0, 1000)
  camera.lookAt(0, 0, 0)
  camera.updateMatrixWorld(true)

  const candidates: Array<{ internalId: string; x: number; y: number }> = []
  renderer.interactionAdapter.value.forEachRegionCenterCandidate(
    camera,
    { width: 1000, height: 1000 },
    ({ internalId, center }) => {
      candidates.push({ internalId, x: center.x, y: center.y })
    }
  )
  // slide-1: 3 points + 2 midpoints = 5; slide-2: 2 points + 1 midpoint = 3.
  expect(candidates.filter((c) => c.internalId === 'slide-1')).toHaveLength(5)
  expect(candidates.filter((c) => c.internalId === 'slide-2')).toHaveLength(3)
  // slide-1 is at scene y=200 -> world y=-200 -> screen y=700 under ortho [-500..500].
  expect(candidates.find((c) => c.internalId === 'slide-1')!.y).toBeCloseTo(700, 3)

  invalidateSceneMock.mockClear()

  // Selecting an unrelated chair keeps pointMesh empty and avoids invalidation.
  scheme.selectedItemIds.value = new Set(['chair-1'])
  editorStore.triggerSelectionUpdate()
  await nextTick()
  expect(renderer.pointMesh.value!.count).toBe(0)
  expect(invalidateSceneMock).not.toHaveBeenCalled()

  // Selecting slide-1 shows only slide-1's compact (34 cm radius) control-point spheres.
  scheme.selectedItemIds.value = new Set(['slide-1'])
  editorStore.triggerSelectionUpdate()
  await nextTick()
  expect(renderer.segmentMesh.value!.count).toBe(0)
  expect(renderer.pointMesh.value!.count).toBe(3)
  const mat = new Matrix4()
  const scale = new Vector3()
  renderer.pointMesh.value!.getMatrixAt(0, mat)
  scale.setFromMatrixScale(mat)
  expect(scale.x).toBeCloseTo(34, 4)
  expect(scale.y).toBeCloseTo(34, 4)
  expect(scale.z).toBeCloseTo(34, 4)

  // Editing a point on slide-2 via activeSlidePathPoint also reveals slide-2's handles.
  uiStore.activeSlidePathPoint = { itemId: 'slide-2', pointIndex: 1 }
  await nextTick()
  expect(renderer.pointMesh.value!.count).toBe(5)

  // Clearing selection and active point hides all handles again.
  scheme.selectedItemIds.value = new Set()
  uiStore.activeSlidePathPoint = null
  editorStore.triggerSelectionUpdate()
  await nextTick()
  expect(renderer.pointMesh.value!.count).toBe(0)
  expect(renderer.segmentMesh.value!.count).toBe(0)

  // Disabling native spline mode restores schematic fallback segments and all points.
  nativeSplineActive.value = false
  await nextTick()
  expect(renderer.segmentMesh.value!.count).toBe(3)
  expect(renderer.pointMesh.value!.count).toBe(5)
})

it('reuses cached slide paths during drag preview without rescanning full scheme items array', async () => {
  const editorStore = useEditorStore()
  editorStore.createScheme('CachedDrag')
  const scheme = editorStore.activeScheme!

  const slide1 = makeAppItem({
    internalId: 'slide-1',
    gameId: SLIDE_PATH_GAME_ID,
    x: 0,
    y: 0,
    z: 0,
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
  const slide2 = makeAppItem({
    internalId: 'slide-2',
    gameId: SLIDE_PATH_GAME_ID,
    x: 1000,
    y: 0,
    z: 0,
    extra: {
      Scale: { X: 1, Y: 1, Z: 1 },
      AttachID: 0,
      TempInfo: {
        points: [
          [0, 0, 0],
          [0, 300, 0],
        ],
      },
    },
  })
  const rawItems = [
    ...Array.from({ length: 200 }, (_, i) =>
      makeAppItem({ internalId: `chair-${i}`, gameId: 1001 })
    ),
    slide1,
    slide2,
  ]

  let itemsArrayAccesses = 0
  const trackedItems = new Proxy(rawItems, {
    get(target, prop, receiver) {
      if (prop === 'length' || (typeof prop === 'string' && /^\d+$/.test(prop))) {
        itemsArrayAccesses++
      }
      return Reflect.get(target, prop, receiver)
    },
  })

  scheme.items.value = trackedItems
  scheme.selectedItemIds.value = new Set(['slide-1'])

  const nativeSplineActive = ref(true)
  const renderer = scope.run(() => useSlidePathRenderer({ nativeSplineActive }))!
  expect(renderer.pointMesh.value!.count).toBe(2)

  // Reset counter after initial mount scan.
  itemsArrayAccesses = 0
  invalidateSceneMock.mockClear()

  // Updating an unselected slide path under native spline mode does nothing (0 visible handles).
  renderer.updateItemWorldMatrices(
    new Map([['slide-2', new Matrix4().makeTranslation(1200, 0, 0)]])
  )
  expect(itemsArrayAccesses).toBe(0)
  expect(invalidateSceneMock).not.toHaveBeenCalled()

  // Multiple drag frames on selected slide-1 update point handles in O(K) without touching scheme.items.value.
  renderer.updateItemWorldMatrices(
    new Map([['slide-1', matrixTransform.buildWorldMatrixFromItem({ ...slide1, x: 150 }, true)]])
  )
  renderer.updateItemWorldMatrices(
    new Map([['slide-1', matrixTransform.buildWorldMatrixFromItem({ ...slide1, x: 300 }, true)]])
  )
  expect(itemsArrayAccesses).toBe(0)
  expect(invalidateSceneMock).toHaveBeenCalledTimes(2)

  const mat = new Matrix4()
  const pos = new Vector3()
  renderer.pointMesh.value!.getMatrixAt(0, mat)
  pos.setFromMatrixPosition(mat)
  expect(pos.x).toBeCloseTo(300, 4)
  renderer.pointMesh.value!.getMatrixAt(1, mat)
  pos.setFromMatrixPosition(mat)
  expect(pos.x).toBeCloseTo(700, 4)

  // Clearing preview restores original point positions without rescanning scheme.items.value.
  renderer.clearPreview()
  expect(itemsArrayAccesses).toBe(0)
  renderer.pointMesh.value!.getMatrixAt(0, mat)
  pos.setFromMatrixPosition(mat)
  expect(pos.x).toBeCloseTo(0, 4)
})
