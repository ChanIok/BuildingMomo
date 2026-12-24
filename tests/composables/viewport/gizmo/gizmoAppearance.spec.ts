import { describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, reactive, ref } from 'vue'
import { createGizmoAppearanceManager } from '@/composables/viewport/gizmo/gizmoAppearance'

describe('createGizmoAppearanceManager', () => {
  it('gates selectionVersion reactions to rotate mode with limit detection enabled', async () => {
    const rafQueue: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    })

    try {
      const editorStore = reactive({
        gizmoMode: 'translate' as 'translate' | 'rotate' | 'scale',
        selectionVersion: 0,
        activeScheme: { selectedItemIds: { value: new Set(['a']) } },
        itemsMap: new Map([['a', { internalId: 'a', gameId: 1 }]]),
      })
      const gameDataStore = {
        getFurniture: () => ({ rotationAllowed: { x: false, y: true } }),
      }
      const settingsStore = reactive({
        settings: { enableLimitDetection: true },
      })
      const uiStore = reactive({
        currentViewPreset: 'perspective',
      })

      const controls = { visible: true, showX: true, showY: true, showZ: true }
      const transformRef = ref({ instance: controls })
      const onAppearanceApplied = vi.fn()

      const scope = effectScope()
      scope.run(() => {
        const setup = createGizmoAppearanceManager(
          editorStore as any,
          gameDataStore as any,
          settingsStore as any,
          uiStore as any
        )
        setup(transformRef, undefined, onAppearanceApplied)
      })

      // Selection changes in translate mode must not hide controls or queue rAF work.
      editorStore.selectionVersion++
      await nextTick()
      expect(rafQueue).toHaveLength(0)
      expect(controls.visible).toBe(true)

      // Switching to rotate mode triggers once and applies constraints.
      editorStore.gizmoMode = 'rotate'
      await nextTick()
      expect(rafQueue).toHaveLength(1)
      rafQueue.shift()!(16)
      expect(controls.showX).toBe(false)
      expect(controls.showY).toBe(true)
      expect(onAppearanceApplied).toHaveBeenCalledTimes(1)

      // Selection change in rotate + limitDetection enabled triggers appearance update.
      editorStore.selectionVersion++
      await nextTick()
      expect(rafQueue).toHaveLength(1)
      rafQueue.shift()!(16)
      expect(onAppearanceApplied).toHaveBeenCalledTimes(2)

      // Disabling limit detection gates off selectionVersion updates again.
      settingsStore.settings.enableLimitDetection = false
      await nextTick()
      rafQueue.shift()!(16)
      expect(controls.showX).toBe(true)
      onAppearanceApplied.mockClear()

      editorStore.selectionVersion++
      await nextTick()
      expect(rafQueue).toHaveLength(0)
      expect(onAppearanceApplied).not.toHaveBeenCalled()

      scope.stop()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('short-circuits rotation constraint scan once both X and Y are disallowed on large selections', async () => {
    const rafQueue: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    })

    try {
      const selectedIds = new Set<string>()
      const itemsMap = new Map<string, { internalId: string; gameId: number }>()
      for (let i = 0; i < 5000; i++) {
        const id = `item-${i}`
        selectedIds.add(id)
        itemsMap.set(id, { internalId: id, gameId: i + 1 })
      }

      const editorStore = reactive({
        gizmoMode: 'rotate' as 'translate' | 'rotate' | 'scale',
        selectionVersion: 0,
        activeScheme: { selectedItemIds: { value: selectedIds } },
        itemsMap,
      })
      const getFurniture = vi.fn(() => ({ rotationAllowed: { x: false, y: false } }))
      const settingsStore = reactive({
        settings: { enableLimitDetection: true },
      })
      const uiStore = reactive({
        currentViewPreset: 'perspective',
      })

      const controls = { visible: true, showX: true, showY: true, showZ: true }
      const transformRef = ref({ instance: controls })

      const scope = effectScope()
      scope.run(() => {
        const setup = createGizmoAppearanceManager(
          editorStore as any,
          { getFurniture } as any,
          settingsStore as any,
          uiStore as any
        )
        setup(transformRef)
      })

      editorStore.selectionVersion++
      await nextTick()
      rafQueue.shift()!(16)

      expect(controls.showX).toBe(false)
      expect(controls.showY).toBe(false)
      expect(controls.showZ).toBe(true)
      expect(getFurniture).toHaveBeenCalledTimes(1)

      scope.stop()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
