import { describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useInputStore } from '@/stores/inputStore'
import { effectScope, markRaw, nextTick, reactive, ref } from 'vue'
import { Euler, Matrix4, Object3D, OrthographicCamera, Vector3 } from 'three'
import type { AppItem } from '@/types/editor'

const hoisted = vi.hoisted(() => ({
  commits: [] as Array<{ updates: unknown; options: unknown }>,
  transactions: [] as string[],
  pasteCalls: 0,
  enableWatch: false,
  slidePathWorldPoint: null as Vector3 | null,
  uiStore: {
    activeSlidePathPoint: null as { itemId: string; pointIndex: number } | null,
    setActiveSlidePathPoint(next: { itemId: string; pointIndex: number } | null) {
      this.activeSlidePathPoint = next
    },
    getEffectiveCoordinateRotation: () => null as { x: number; y: number; z: number } | null,
    editorContainerRect: { left: 0, top: 0, width: 1000, height: 1000 },
  },
  // 必须是单例：测试里要修改它，gizmo 内部读的也必须是同一份。
  editorStore: {
    activeSchemeId: 'scheme-1' as string | null,
    activeScheme: {
      id: 'scheme-1',
      items: { value: [] as AppItem[] },
      selectedItemIds: { value: new Set<string>() },
      groupOrigins: { value: new Map<number, string>() },
    },
    gizmoMode: 'translate' as string,
    sceneVersion: 0,
    selectionVersion: 0,
    renderItemIds: null as ReadonlySet<string> | null,
    effectiveLockedGroupIds: new Set<number>(),
    isItemVisible: () => true,
    isItemEditable: () => true,
    itemsMap: new Map<string, AppItem>(),
    triggerSceneUpdate: () => {},
  },
}))

// 只桩掉跨模块的接线，vue / three 保持真实实现，避免掩盖真实行为。
vi.mock('vue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue')>()
  return {
    ...actual,
    watch: ((...args: Parameters<typeof actual.watch>) =>
      hoisted.enableWatch ? actual.watch(...args) : () => {}) as typeof actual.watch,
    watchEffect: ((...args: Parameters<typeof actual.watchEffect>) =>
      hoisted.enableWatch ? actual.watchEffect(...args) : () => {}) as typeof actual.watchEffect,
    onUnmounted: () => {},
  }
})

vi.mock('@/stores/editorStore', () => ({
  useEditorStore: () => hoisted.editorStore,
}))

vi.mock('@/stores/gameDataStore', () => ({
  useGameDataStore: () => ({
    getFurnitureSize: () => [100, 100, 10],
    getFurnitureModelConfig: () => null,
  }),
}))

vi.mock('@/stores/settingsStore', () => ({
  useSettingsStore: () => ({
    settings: reactive({
      inputBindings: {},
      threeDisplayMode: 'box',
      enableSurfaceSnap: true,
      surfaceSnapThreshold: 20,
      translationSnap: 0,
    }),
  }),
}))

vi.mock('@/stores/uiStore', () => ({
  useUIStore: () => hoisted.uiStore,
}))

vi.mock('@/composables/renderer/useThreeModelManager', () => ({
  getThreeModelManager: () => ({ getModelBoundingBox: () => null }),
}))

vi.mock('@/composables/editor/useClipboard', () => ({
  useClipboard: () => ({
    buildClipboardDataFromSelection: () => ({
      items: hoisted.editorStore.activeScheme.items.value.filter((i) =>
        hoisted.editorStore.activeScheme.selectedItemIds.value.has(i.internalId)
      ),
    }),
    pasteItems: () => {
      hoisted.pasteCalls++
    },
  }),
}))

vi.mock('@/composables/editor/useEditorManipulation', () => ({
  useEditorManipulation: () => ({
    getRotationCenter: () => ({ x: 0, y: 0, z: 0 }),
    getSelectedItemsCenter: () => ({ x: 0, y: 0, z: 0 }),
    commitBatchedTransform: (updates: unknown, options: unknown) => {
      hoisted.commits.push({ updates, options })
    },
  }),
}))

vi.mock('@/composables/editor/useEditorHistory', () => ({
  useEditorHistory: () => ({
    recordTransaction: (action: string, mutate: () => void) => {
      hoisted.transactions.push(action)
      mutate()
    },
  }),
}))

vi.mock('@/composables/viewport/gizmo/gizmoAppearance', () => ({
  createGizmoAppearanceManager: () => () => {},
}))

vi.mock('@/lib/geometry/slidePath', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/geometry/slidePath')>()
  return {
    ...actual,
    getSlidePathWorldPoint: (target: AppItem, pointIndex: number) =>
      hoisted.slidePathWorldPoint?.clone() ?? actual.getSlidePathWorldPoint(target, pointIndex),
  }
})

const { useThreeTransformGizmo } =
  await import('@/composables/viewport/gizmo/useThreeTransformGizmo')

function item(id: string, x: number, y = 0, gameId = 1): AppItem {
  return {
    internalId: id,
    gameId,
    instanceId: 1,
    x,
    y,
    z: 0,
    rotation: { x: 0, y: 0, z: 0 },
    groupId: 0,
    extra: { Scale: { X: 1, Y: 1, Z: 1 }, AttachID: 0 },
  }
}

function gizmoFixture(options?: {
  slidePathBridge?: {
    updateItemWorldMatrices: (idToWorldMatrixMap: Map<string, Matrix4>) => void
    previewPoint: (itemId: string, pointIndex: number, worldPoint: Vector3) => void
    clearPreview: () => void
  }
}) {
  hoisted.commits.length = 0
  hoisted.transactions.length = 0
  hoisted.pasteCalls = 0
  hoisted.slidePathWorldPoint = null
  hoisted.uiStore = reactive({
    activeSlidePathPoint: null as { itemId: string; pointIndex: number } | null,
    setActiveSlidePathPoint(next: { itemId: string; pointIndex: number } | null) {
      this.activeSlidePathPoint = next
    },
    getEffectiveCoordinateRotation: () => null as { x: number; y: number; z: number } | null,
    editorContainerRect: { left: 0, top: 0, width: 1000, height: 1000 },
  })
  setActivePinia(createPinia())

  const items = [item('m', -160), item('t', 0)]
  hoisted.editorStore = reactive({
    activeSchemeId: 'scheme-1' as string | null,
    activeScheme: markRaw({
      id: 'scheme-1',
      items: ref(items),
      selectedItemIds: ref(new Set(['m'])),
      groupOrigins: ref(new Map<number, string>()),
    }),
    gizmoMode: 'translate' as string,
    sceneVersion: 0,
    selectionVersion: 0,
    renderItemIds: null as ReadonlySet<string> | null,
    effectiveLockedGroupIds: new Set<number>(),
    isItemVisible: () => true,
    isItemEditable: () => true,
    itemsMap: new Map(items.map((i) => [i.internalId, i])),
    triggerSceneUpdate() {
      this.itemsMap = new Map(this.activeScheme.items.value.map((i) => [i.internalId, i]))
      this.sceneVersion++
    },
  }) as typeof hoisted.editorStore

  const pivot = new Object3D()
  pivot.position.set(-160, 0, 0)

  const camera = new OrthographicCamera(-500, 500, 500, -500, 1, 2000)
  camera.position.set(0, 0, 1000)
  camera.lookAt(0, 0, 0)
  camera.updateMatrixWorld(true)

  const controls = {
    axis: 'X',
    dragging: false,
    pointerUp: vi.fn((pointer: { button: number }) => {
      if (pointer.button !== 0) return
      controls.dragging = false
    }),
  }
  const previews: Array<{ matrices: Map<string, Matrix4>; preview: boolean }> = []
  const isTransformDragging = ref(false)

  const gizmo = useThreeTransformGizmo(
    { value: pivot } as any,
    (matrices, preview) => previews.push({ matrices, preview: preview ?? false }),
    isTransformDragging as any,
    undefined,
    { value: camera } as any,
    { value: { instance: controls } } as any,
    options?.slidePathBridge
  )

  return { gizmo, pivot, controls, items, previews, isTransformDragging, commits: hoisted.commits }
}

function near(actual: number, expected: number) {
  expect(Math.abs(actual - expected)).toBeLessThan(1e-6)
}

describe('useThreeTransformGizmo 拖拽提交', () => {
  it('鼠标与实际触控投影共用吸附预览，松手只提交最后一帧且只提交位置', async () => {
    const originalWindow = (globalThis as any).window

    try {
      for (const touch of [false, true]) {
        ;(globalThis as any).window = { matchMedia: () => ({ matches: touch }) }

        const fixture = gizmoFixture()
        const event = (clientX: number) => ({
          pointerType: 'touch',
          pointerId: 1,
          clientX,
          clientY: 500,
        })

        fixture.gizmo.handleGizmoMouseDown(touch ? (event(340) as any) : undefined)
        if (!touch) fixture.pivot.position.x = -110
        await fixture.gizmo.handleGizmoChange(touch ? (event(390) as any) : undefined)

        near(fixture.previews.at(-1)!.matrices.get('m')!.elements[12]!, -100)
        // 预览阶段绝不写入存档。
        near(fixture.items[0]!.x, -160)

        // 松手时轴已清除或修饰键变化，都不能把最终位置重新算一遍。
        fixture.controls.axis = null as any
        useInputStore().held.add('Ctrl')
        fixture.gizmo.handleGizmoMouseUp()

        expect(fixture.commits).toHaveLength(1)
        expect(fixture.commits[0]).toEqual({
          updates: [{ id: 'm', x: -100, y: -0, z: 0 }],
          options: { recordHistory: true },
        })
        expect(fixture.previews.at(-1)!.preview).toBe(false)
        near(fixture.previews.at(-1)!.matrices.get('m')!.elements[12]!, -100)
      }
    } finally {
      if (originalWindow === undefined) delete (globalThis as any).window
      else (globalThis as any).window = originalWindow
    }
  })

  it('使用自定义修饰键关闭吸附，预览与提交保持一致', async () => {
    const fixture = gizmoFixture()
    const input = useInputStore()
    input.apply({ ...input.bindings, 'transform.disableSnap': 'Shift' })
    input.held.add('Shift')
    expect(input.active('transform.disableSnap')).toBe(true)
    fixture.gizmo.handleGizmoMouseDown()
    fixture.pivot.position.x = -110
    await fixture.gizmo.handleGizmoChange()
    near(fixture.previews.at(-1)!.matrices.get('m')!.elements[12]!, -110)
    fixture.gizmo.handleGizmoMouseUp()
    expect(fixture.commits[0]?.updates).toEqual([{ id: 'm', x: -110, y: -0, z: 0 }])
  })

  it('点击不移动、拖回起点均不提交空历史事务', async () => {
    const fixture = gizmoFixture()

    fixture.gizmo.handleGizmoMouseDown()
    fixture.gizmo.handleGizmoMouseUp()
    expect(fixture.commits).toHaveLength(0)

    fixture.gizmo.handleGizmoMouseDown()
    fixture.pivot.position.x = -130
    await fixture.gizmo.handleGizmoChange()
    fixture.pivot.position.x = -160
    await fixture.gizmo.handleGizmoChange()
    fixture.gizmo.handleGizmoMouseUp()

    expect(fixture.commits).toHaveLength(0)
  })

  it('freezes activeGizmoMode at drag start even if gizmoMode switches mid-drag', async () => {
    const fixture = gizmoFixture()
    fixture.gizmo.handleGizmoMouseDown()

    // Switch mode mid-drag (e.g. pressing R/S)
    hoisted.editorStore.gizmoMode = 'rotate'
    fixture.pivot.position.x = -110
    await fixture.gizmo.handleGizmoChange()
    fixture.gizmo.handleGizmoMouseUp()

    expect(fixture.commits).toHaveLength(1)
    expect(fixture.commits[0]).toEqual({
      updates: [{ id: 'm', x: -100, y: -0, z: 0 }],
      options: { recordHistory: true },
    })
  })

  it('cancels active drag on window blur or pointercancel without committing', async () => {
    const originalWindow = (globalThis as any).window
    const listeners = new Map<string, Set<() => void>>()
    ;(globalThis as any).window = {
      matchMedia: () => ({ matches: false }),
      addEventListener: (type: string, fn: () => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(fn)
      },
      removeEventListener: (type: string, fn: () => void) => {
        listeners.get(type)?.delete(fn)
      },
    }

    try {
      for (const interruptEvent of ['blur', 'pointercancel'] as const) {
        const fixture = gizmoFixture()
        fixture.controls.dragging = true
        fixture.gizmo.handleGizmoMouseDown()
        fixture.pivot.position.x = -110
        await fixture.gizmo.handleGizmoChange()
        expect(fixture.isTransformDragging.value).toBe(true)

        for (const fn of listeners.get(interruptEvent) ?? []) fn()
        expect(fixture.isTransformDragging.value).toBe(false)
        near(fixture.previews.at(-1)!.matrices.get('m')!.elements[12]!, -160)
        expect(fixture.controls.pointerUp).toHaveBeenCalledWith({ x: 0, y: 0, button: 0 })
        expect(fixture.controls.dragging).toBe(false)

        fixture.gizmo.handleGizmoMouseUp()
        expect(fixture.commits).toHaveLength(0)
      }
    } finally {
      if (originalWindow === undefined) delete (globalThis as any).window
      else (globalThis as any).window = originalWindow
    }
  })

  it('aborts pending Alt-drag requestAnimationFrame when mouseUp ends drag early', async () => {
    const rafQueue: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())

    try {
      const fixture = gizmoFixture()
      useInputStore().held.add('Alt')
      fixture.gizmo.handleGizmoMouseDown()
      fixture.pivot.position.x = -120
      const pendingChange = fixture.gizmo.handleGizmoChange()
      expect(hoisted.pasteCalls).toBe(1)
      expect(fixture.isTransformDragging.value).toBe(false)

      // Release mouse BEFORE rAF resolves
      fixture.gizmo.handleGizmoMouseUp()
      while (rafQueue.length > 0) rafQueue.shift()!(16)
      await pendingChange

      expect(fixture.isTransformDragging.value).toBe(false)
      expect(fixture.commits).toHaveLength(0)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('ignores non-touch pointer events in custom touch translate on coarse hybrid devices', async () => {
    const originalWindow = (globalThis as any).window
    ;(globalThis as any).window = { matchMedia: () => ({ matches: true }) }
    try {
      const fixture = gizmoFixture()
      fixture.gizmo.handleGizmoMouseDown({
        pointerType: 'mouse',
        pointerId: 1,
        clientX: 340,
        clientY: 500,
      })
      fixture.pivot.position.x = -110
      await fixture.gizmo.handleGizmoChange({
        pointerType: 'mouse',
        pointerId: 1,
        clientX: 900,
        clientY: 500,
      })
      // Uses standard pivot delta (-110 -> snapped -100), not custom touch ray projection.
      near(fixture.previews.at(-1)!.matrices.get('m')!.elements[12]!, -100)
      fixture.gizmo.handleGizmoMouseUp()
    } finally {
      if (originalWindow === undefined) delete (globalThis as any).window
      else (globalThis as any).window = originalWindow
    }
  })

  it('caps handleGizmoChange to at most once per animation frame across multi-frame pointer bursts', () => {
    let nextRafId = 1
    const rafCallbacks = new Map<number, FrameRequestCallback>()
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextRafId++
      rafCallbacks.set(id, cb)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafCallbacks.delete(id)
    })

    const flushOneFrame = () => {
      const batch = [...rafCallbacks.entries()]
      rafCallbacks.clear()
      for (const [, cb] of batch) cb(16)
    }

    try {
      const fixture = gizmoFixture()
      fixture.gizmo.handleGizmoMouseDown()

      // Frame 0: first event runs immediately (0 latency); burst events in same frame queue.
      fixture.pivot.position.x = -150
      fixture.gizmo.handleGizmoChange()
      fixture.pivot.position.x = -140
      fixture.gizmo.handleGizmoChange()
      fixture.pivot.position.x = -130
      fixture.gizmo.handleGizmoChange()
      expect(fixture.previews).toHaveLength(1)

      // Frame 1: trailing flush executes once AND re-arms cooldown so another event in Frame 1 queues.
      flushOneFrame()
      expect(fixture.previews).toHaveLength(2)
      near(fixture.previews.at(-1)!.matrices.get('m')!.elements[12]!, -130)

      fixture.pivot.position.x = -125
      fixture.gizmo.handleGizmoChange()
      expect(fixture.previews).toHaveLength(2)

      // Frame 2: queued event executes once.
      flushOneFrame()
      expect(fixture.previews).toHaveLength(3)
      near(fixture.previews.at(-1)!.matrices.get('m')!.elements[12]!, -125)

      // Frame 3: idle cooldown drains without running again.
      flushOneFrame()
      expect(fixture.previews).toHaveLength(3)
      expect(rafCallbacks.size).toBe(0)

      fixture.gizmo.handleGizmoMouseUp()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('hides shouldShowGizmo after a spline control-point drag ends and selection is cleared', async () => {
    const fixture = gizmoFixture()
    const slideItem = item('slide-1', 0, 0, 1170000618)
    hoisted.editorStore.activeScheme.items.value = [slideItem]
    hoisted.editorStore.activeScheme.selectedItemIds.value = new Set(['slide-1'])
    hoisted.editorStore.itemsMap = new Map([['slide-1', slideItem]])
    hoisted.slidePathWorldPoint = new Vector3(400, 0, 0)
    hoisted.uiStore.activeSlidePathPoint = { itemId: 'slide-1', pointIndex: 1 }

    // Start dragging BEFORE evaluating shouldShowGizmo so computed runs while cachedSlidePathPoint is active.
    fixture.pivot.position.set(400, 0, 0)
    fixture.gizmo.handleGizmoMouseDown()
    expect(fixture.gizmo.shouldShowGizmo.value).toBe(true)

    fixture.pivot.position.set(500, 0, 0)
    await fixture.gizmo.handleGizmoChange()
    fixture.gizmo.handleGizmoMouseUp()

    // Deselect road and clear active point: shouldShowGizmo must reactively turn false.
    hoisted.editorStore.activeScheme.selectedItemIds.value = new Set()
    hoisted.uiStore.activeSlidePathPoint = null
    expect(fixture.gizmo.shouldShowGizmo.value).toBe(false)
  })

  it('commits normal spline control-point drag and cancels on mid-drag undo or Escape without throwing in TransformControls.pointerUp', async () => {
    hoisted.enableWatch = true
    const scope = effectScope()
    try {
      const slidePathBridge = {
        updateItemWorldMatrices: vi.fn(),
        previewPoint: vi.fn(),
        clearPreview: vi.fn(),
      }
      const fixture = scope.run(() => gizmoFixture({ slidePathBridge }))!
      const slideItem: AppItem = {
        ...item('slide-1', 0, 0, 1170000618),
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
      }
      hoisted.editorStore.activeScheme.items.value = [slideItem]
      hoisted.editorStore.activeScheme.selectedItemIds.value = new Set(['slide-1'])
      hoisted.editorStore.itemsMap = new Map([['slide-1', slideItem]])
      hoisted.uiStore.activeSlidePathPoint = { itemId: 'slide-1', pointIndex: 1 }

      // 1. Normal spline control-point drag commit succeeds without triggering sync cancelTransform.
      fixture.controls.dragging = true
      fixture.pivot.position.set(400, 0, 0)
      fixture.gizmo.handleGizmoMouseDown()
      fixture.pivot.position.set(500, 0, 0)
      await fixture.gizmo.handleGizmoChange()
      expect(() => fixture.gizmo.handleGizmoMouseUp()).not.toThrow()
      expect(fixture.isTransformDragging.value).toBe(false)
      expect(fixture.controls.pointerUp).not.toHaveBeenCalled()
      expect(hoisted.transactions).toEqual(['slide_path.point.move'])
      expect(hoisted.editorStore.activeScheme.items.value[0]!.extra.TempInfo?.points).toEqual([
        [0, 0, 0],
        [0, 500, 0],
      ])

      // 2. Mid-drag undo mutates committed TempInfo.points -> sync watcher aborts drag & releases controls safely.
      hoisted.transactions.length = 0
      slidePathBridge.previewPoint.mockClear()
      slidePathBridge.clearPreview.mockClear()
      fixture.controls.pointerUp.mockClear()
      fixture.controls.dragging = true
      fixture.pivot.position.set(500, 0, 0)
      fixture.gizmo.handleGizmoMouseDown()
      fixture.pivot.position.set(650, 0, 0)
      await fixture.gizmo.handleGizmoChange()
      expect(fixture.isTransformDragging.value).toBe(true)
      expect(slidePathBridge.previewPoint).toHaveBeenCalledTimes(1)

      const committedAfterMove = hoisted.editorStore.activeScheme.items.value[0]!
      const undoneSlide: AppItem = {
        ...committedAfterMove,
        extra: {
          ...committedAfterMove.extra,
          TempInfo: {
            points: [
              [0, 0, 0],
              [0, 250, 0],
            ],
          },
        },
      }
      hoisted.editorStore.activeScheme.items.value = [undoneSlide]
      hoisted.editorStore.itemsMap = new Map([['slide-1', undoneSlide]])
      hoisted.editorStore.sceneVersion++

      expect(fixture.isTransformDragging.value).toBe(false)
      expect(slidePathBridge.clearPreview).toHaveBeenCalledTimes(1)
      expect(fixture.controls.pointerUp).toHaveBeenCalledWith({ x: 0, y: 0, button: 0 })
      expect(fixture.controls.dragging).toBe(false)

      // Subsequent mouseUp must NOT overwrite the undone points.
      fixture.gizmo.handleGizmoMouseUp()
      expect(hoisted.transactions).toHaveLength(0)
      expect(hoisted.editorStore.activeScheme.items.value[0]!.extra.TempInfo?.points).toEqual([
        [0, 0, 0],
        [0, 250, 0],
      ])

      // 3. Clearing activeSlidePathPoint mid-drag (e.g. Escape) also aborts immediately without committing.
      slidePathBridge.clearPreview.mockClear()
      fixture.controls.pointerUp.mockClear()
      fixture.controls.dragging = true
      fixture.pivot.position.set(250, 0, 0)
      fixture.gizmo.handleGizmoMouseDown()
      fixture.pivot.position.set(600, 0, 0)
      await fixture.gizmo.handleGizmoChange()
      expect(fixture.isTransformDragging.value).toBe(true)

      hoisted.uiStore.activeSlidePathPoint = null
      expect(fixture.isTransformDragging.value).toBe(false)
      expect(slidePathBridge.clearPreview).toHaveBeenCalledTimes(1)
      expect(fixture.controls.pointerUp).toHaveBeenCalledWith({ x: 0, y: 0, button: 0 })
      expect(fixture.controls.dragging).toBe(false)

      fixture.gizmo.handleGizmoMouseUp()
      expect(hoisted.transactions).toHaveLength(0)
    } finally {
      scope.stop()
      hoisted.enableWatch = false
    }
  })

  it('aligns control-point pivot rotation with rotated slide path and updates when the slide path rotates', async () => {
    hoisted.enableWatch = true
    const scope = effectScope()
    try {
      const fixture = scope.run(() => gizmoFixture())!
      const slideItem: AppItem = {
        ...item('slide-1', 0, 0, 1170000618),
        rotation: { x: 0, y: 0, z: 45 },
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
      }
      hoisted.editorStore.activeScheme.items.value = [slideItem]
      hoisted.editorStore.activeScheme.selectedItemIds.value = new Set(['slide-1'])
      hoisted.editorStore.itemsMap = new Map([['slide-1', slideItem]])
      hoisted.uiStore.activeSlidePathPoint = { itemId: 'slide-1', pointIndex: 1 }
      await nextTick()

      near(fixture.pivot.rotation.x, 0)
      near(fixture.pivot.rotation.y, 0)
      near(fixture.pivot.rotation.z, (-45 * Math.PI) / 180)

      // Rotating the whole slide path updates the active control point's pivot orientation.
      const rotatedSlide: AppItem = {
        ...slideItem,
        rotation: { x: 10, y: 20, z: 90 },
      }
      hoisted.editorStore.activeScheme.items.value = [rotatedSlide]
      hoisted.editorStore.triggerSceneUpdate()
      await nextTick()

      const zyx = new Euler().setFromQuaternion(fixture.pivot.quaternion, 'ZYX')
      near(zyx.x, (10 * Math.PI) / 180)
      near(zyx.y, (-20 * Math.PI) / 180)
      near(zyx.z, (-90 * Math.PI) / 180)
    } finally {
      scope.stop()
      hoisted.enableWatch = false
    }
  })

  it('exits control-point mode when switching gizmoMode to rotate and switches back to translate when activating a control point', async () => {
    hoisted.enableWatch = true
    const scope = effectScope()
    try {
      scope.run(() => gizmoFixture())!
      const slideItem: AppItem = {
        ...item('slide-1', 0, 0, 1170000618),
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
      }
      hoisted.editorStore.activeScheme.items.value = [slideItem]
      hoisted.editorStore.activeScheme.selectedItemIds.value = new Set(['slide-1'])
      hoisted.editorStore.itemsMap = new Map([['slide-1', slideItem]])
      hoisted.uiStore.activeSlidePathPoint = { itemId: 'slide-1', pointIndex: 1 }
      await nextTick()

      // 1. Switching gizmoMode from 'translate' to 'rotate' clears activeSlidePathPoint and preserves 'rotate'.
      hoisted.editorStore.gizmoMode = 'rotate'
      await nextTick()
      expect(hoisted.uiStore.activeSlidePathPoint).toBeNull()
      expect(hoisted.editorStore.gizmoMode).toBe('rotate')

      // 2. Activating a control point while in 'rotate' mode switches gizmoMode to 'translate' and keeps the point active.
      hoisted.uiStore.activeSlidePathPoint = { itemId: 'slide-1', pointIndex: 0 }
      await nextTick()
      expect(hoisted.editorStore.gizmoMode).toBe('translate')
      expect(hoisted.uiStore.activeSlidePathPoint).toEqual({ itemId: 'slide-1', pointIndex: 0 })
    } finally {
      scope.stop()
      hoisted.enableWatch = false
    }
  })

  it('cancels active spline drag and clears activeSlidePathPoint when switching gizmoMode to rotate mid-drag', async () => {
    hoisted.enableWatch = true
    const scope = effectScope()
    try {
      const slidePathBridge = {
        updateItemWorldMatrices: vi.fn(),
        previewPoint: vi.fn(),
        clearPreview: vi.fn(),
      }
      const fixture = scope.run(() => gizmoFixture({ slidePathBridge }))!
      const slideItem: AppItem = {
        ...item('slide-1', 0, 0, 1170000618),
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
      }
      hoisted.editorStore.activeScheme.items.value = [slideItem]
      hoisted.editorStore.activeScheme.selectedItemIds.value = new Set(['slide-1'])
      hoisted.editorStore.itemsMap = new Map([['slide-1', slideItem]])
      hoisted.uiStore.activeSlidePathPoint = { itemId: 'slide-1', pointIndex: 1 }
      await nextTick()

      fixture.controls.dragging = true
      fixture.pivot.position.set(400, 0, 0)
      fixture.gizmo.handleGizmoMouseDown()
      fixture.pivot.position.set(620, 0, 0)
      await fixture.gizmo.handleGizmoChange()
      expect(fixture.isTransformDragging.value).toBe(true)

      // Press R / switch to rotate mid-drag: must cancel drag, clear preview & active point, and skip commit on mouseUp.
      hoisted.editorStore.gizmoMode = 'rotate'
      expect(fixture.isTransformDragging.value).toBe(false)
      expect(hoisted.uiStore.activeSlidePathPoint).toBeNull()
      expect(hoisted.editorStore.gizmoMode).toBe('rotate')
      expect(slidePathBridge.clearPreview).toHaveBeenCalledTimes(1)
      expect(fixture.controls.pointerUp).toHaveBeenCalledWith({ x: 0, y: 0, button: 0 })
      expect(fixture.controls.dragging).toBe(false)

      fixture.gizmo.handleGizmoMouseUp()
      expect(hoisted.transactions).toHaveLength(0)
      expect(hoisted.editorStore.activeScheme.items.value[0]!.extra.TempInfo?.points).toEqual([
        [0, 0, 0],
        [0, 400, 0],
      ])
    } finally {
      scope.stop()
      hoisted.enableWatch = false
    }
  })
})
