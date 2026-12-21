import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, type EffectScope } from 'vue'
import { OrthographicCamera } from 'three'
import { useEditorStore } from '@/stores/editorStore'
import { useSlidePathRenderer } from '@/composables/renderer/useSlidePathRenderer'
import { SLIDE_PATH_GAME_ID } from '@/lib/geometry/slidePath'
import { makeAppItem } from '../../fixtures/item'

vi.mock('@/composables/app/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}))

let scope: EffectScope

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} })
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
