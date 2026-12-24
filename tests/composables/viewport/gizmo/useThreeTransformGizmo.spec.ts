import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { setFurnitureScaleFrames } from '@/lib/transform/furnitureScale'
import { createPinia, setActivePinia } from 'pinia'
import { useInputStore } from '@/stores/inputStore'
import { setSceneInvalidate } from '@/composables/viewport/useSceneInvalidate'
import { effectScope, markRaw, nextTick, reactive, ref } from 'vue'
import { Euler, Matrix4, Object3D, OrthographicCamera, PerspectiveCamera, Vector3 } from 'three'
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
  settings: {
    inputBindings: {} as Record<string, string>,
    threeDisplayMode: 'box' as 'box' | 'icon' | 'simple-box' | 'model',
    enableSurfaceSnap: true,
    surfaceSnapThreshold: 20,
    translationSnap: 0,
    rotationSnap: 0,
    enableLimitDetection: false,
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
    settings: hoisted.settings,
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
  hoisted.settings = reactive({
    inputBindings: {},
    threeDisplayMode: 'box',
    enableSurfaceSnap: true,
    surfaceSnapThreshold: 20,
    translationSnap: 0,
    rotationSnap: 0,
    enableLimitDetection: false,
  })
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
  it.each(['model', 'box', 'simple-box', 'icon'] as const)(
    '%s 拖拽沿用静态显示原点，提交只写入实际位移',
    async (mode) => {
      const fixture = gizmoFixture()
      hoisted.settings.threeDisplayMode = mode
      hoisted.settings.enableSurfaceSnap = false
      setFurnitureScaleFrames(new Map([[1, { root_offset: { x: 200, y: 200 } }]]))
      onTestFinished(() => setFurnitureScaleFrames(new Map()))
      fixture.items[0]!.extra.Scale = { X: 1.5, Y: 1, Z: 1 }

      fixture.gizmo.handleGizmoMouseDown()
      fixture.pivot.position.x = -110
      await fixture.gizmo.handleGizmoChange()
      fixture.gizmo.handleGizmoMouseUp()

      const offset = mode === 'model' || mode === 'box' ? 100 : 0
      expect(fixture.previews.length).toBeGreaterThanOrEqual(2)
      for (const { matrices } of fixture.previews) {
        const position = new Vector3().setFromMatrixPosition(matrices.get('m')!)
        near(position.x, -110 + offset)
        near(position.y, -offset)
      }
      expect(fixture.commits[0]?.updates).toEqual([{ id: 'm', x: -110, y: -0, z: 0 }])
    }
  )

  it('按当前预览倍率计算根偏移，拖回等比时恢复原点', async () => {
    const fixture = gizmoFixture()
    hoisted.editorStore.gizmoMode = 'scale'
    setFurnitureScaleFrames(new Map([[1, { root_offset: { x: 200, y: 0 } }]]))
    onTestFinished(() => setFurnitureScaleFrames(new Map()))

    fixture.gizmo.handleGizmoMouseDown()
    fixture.pivot.scale.x = 1.5
    await fixture.gizmo.handleGizmoChange()
    near(fixture.previews.at(-1)!.matrices.get('m')!.elements[12]!, -260)
    fixture.pivot.scale.x = 1
    await fixture.gizmo.handleGizmoChange()
    fixture.gizmo.handleGizmoMouseUp()
    near(fixture.previews.at(-1)!.matrices.get('m')!.elements[12]!, -160)
    expect(fixture.commits).toHaveLength(0)
  })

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

  it('工作坐标系适配和重置后，无需鼠标交互就请求重绘 Gizmo', async () => {
    hoisted.enableWatch = true
    const scope = effectScope()
    try {
      const { pivot } = scope.run(() => gizmoFixture())!
      const rotation = ref<{ x: number; y: number; z: number } | null>(null)
      hoisted.uiStore.getEffectiveCoordinateRotation = () => rotation.value
      await nextTick()

      const redraws: number[] = []
      const redrawWorld = vi.fn()
      setSceneInvalidate(redrawWorld, () => redraws.push(pivot.rotation.z))
      rotation.value = { x: 0, y: 0, z: 45 }
      await nextTick()
      expect(redraws).toHaveLength(1)
      near(redraws[0]!, -Math.PI / 4)

      rotation.value = null
      await nextTick()
      expect(redraws).toHaveLength(2)
      near(redraws[1]!, 0)
      expect(redrawWorld).not.toHaveBeenCalled()
    } finally {
      setSceneInvalidate(null)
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

describe('useThreeTransformGizmo 旋转交互与极大方案响应', () => {
  function stubRafQueue() {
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
    return {
      rafCallbacks,
      flushOneFrame() {
        const batch = [...rafCallbacks.entries()]
        rafCallbacks.clear()
        for (const [, cb] of batch) cb(16)
      },
    }
  }

  function extractYawDeg(matrix: Matrix4): number {
    const local = new Matrix4().makeScale(1, -1, 1).multiply(matrix)
    const euler = new Euler().setFromRotationMatrix(local, 'ZYX')
    return (euler.z * 180) / Math.PI
  }

  it('continues rotating smoothly across multi-frame rAF bursts when cientos emits no event and window.event is absent in rAF', () => {
    const originalWindow = (globalThis as any).window
    const win: Record<string, any> = { matchMedia: () => ({ matches: false }) }
    ;(globalThis as any).window = win
    const { flushOneFrame } = stubRafQueue()

    try {
      const fixture = gizmoFixture()
      hoisted.editorStore.gizmoMode = 'rotate'
      fixture.controls.axis = 'Z'
      fixture.pivot.position.set(0, 0, 0)
      fixture.pivot.rotation.set(0, 0, 0)
      fixture.items[0]!.x = 100
      fixture.items[0]!.y = 0
      hoisted.editorStore.itemsMap = new Map(fixture.items.map((i) => [i.internalId, i]))

      // mouseDown at +X (clientX=700, clientY=500 -> angle 0°); cientos passes undefined.
      win.event = { clientX: 700, clientY: 500, pointerId: 1 }
      fixture.gizmo.handleGizmoMouseDown()
      win.event = undefined

      // Frame 0 leading edge: first move to 30° applies immediately with zero dead-zone.
      const rad = (deg: number) => (deg * Math.PI) / 180
      const ptAtDeg = (deg: number) => ({
        clientX: 500 + Math.cos(rad(deg)) * 200,
        clientY: 500 - Math.sin(rad(deg)) * 200,
        pointerId: 1,
      })

      win.event = ptAtDeg(30)
      fixture.pivot.rotation.z = 1.23 // Simulate TransformControls mutating pivot before emitting change
      fixture.gizmo.handleGizmoChange()
      win.event = undefined

      expect(fixture.previews).toHaveLength(1)
      near(fixture.pivot.rotation.z, 0)
      expect(
        Math.abs(extractYawDeg(fixture.previews.at(-1)!.matrices.get('m')!) - -30)
      ).toBeLessThan(1e-3)

      // Frame 0 burst events while cooldown is armed: TransformControls mutates pivot; must reset synchronously.
      win.event = ptAtDeg(45)
      fixture.pivot.rotation.z = 2.5
      fixture.gizmo.handleGizmoChange()
      near(fixture.pivot.rotation.z, 0)

      win.event = ptAtDeg(60)
      fixture.pivot.rotation.z = 3.1
      fixture.gizmo.handleGizmoChange()
      near(fixture.pivot.rotation.z, 0)
      win.event = undefined // Cleared before rAF fires, just like real browser rAF!

      // Frame 1 rAF fires with window.event === undefined: MUST still apply 60°!
      flushOneFrame()
      expect(fixture.previews).toHaveLength(2)
      expect(
        Math.abs(extractYawDeg(fixture.previews.at(-1)!.matrices.get('m')!) - -60)
      ).toBeLessThan(1e-3)

      // Frame 1 continuous movement while re-armed cooldown stays active: queues 90°.
      win.event = ptAtDeg(75)
      fixture.gizmo.handleGizmoChange()
      win.event = ptAtDeg(90)
      fixture.gizmo.handleGizmoChange()
      win.event = undefined

      // Frame 2 rAF fires with window.event === undefined: MUST apply 90°!
      flushOneFrame()
      expect(fixture.previews).toHaveLength(3)
      expect(
        Math.abs(extractYawDeg(fixture.previews.at(-1)!.matrices.get('m')!) - -90)
      ).toBeLessThan(1e-3)

      // Mid-frame move to 120° followed immediately by mouseUp without waiting for next rAF.
      win.event = ptAtDeg(120)
      fixture.gizmo.handleGizmoChange()
      win.event = undefined
      fixture.gizmo.handleGizmoMouseUp()

      expect(fixture.commits).toHaveLength(1)
      const committed = (fixture.commits[0]!.updates as Array<{ rotation: { z: number } }>)[0]!
      expect(Math.abs(committed.rotation.z - -120)).toBeLessThan(1e-3)
    } finally {
      vi.unstubAllGlobals()
      if (originalWindow === undefined) delete (globalThis as any).window
      else (globalThis as any).window = originalWindow
    }
  })

  it('tracks rotate pointermove directly on document and bypasses TransformControls.pointerMove without window.event', async () => {
    const originalWindow = (globalThis as any).window
    const originalDocument = (globalThis as any).document
    const docListeners = new Map<string, Set<(evt: any) => void>>()

    ;(globalThis as any).window = { matchMedia: () => ({ matches: false }) }
    ;(globalThis as any).document = {
      addEventListener: (type: string, fn: (evt: any) => void) => {
        if (!docListeners.has(type)) docListeners.set(type, new Set())
        docListeners.get(type)!.add(fn)
      },
      removeEventListener: (type: string, fn: (evt: any) => void) => {
        docListeners.get(type)?.delete(fn)
      },
    }

    hoisted.enableWatch = true
    const scope = effectScope()
    try {
      const originalPointerMove = vi.fn()
      const controls: any = {
        axis: 'Z',
        dragging: false,
        pointerMove: originalPointerMove,
        pointerUp: vi.fn(),
      }

      const pivot = new Object3D()
      const camera = new OrthographicCamera(-500, 500, 500, -500, 1, 2000)
      camera.position.set(0, 0, 1000)
      camera.lookAt(0, 0, 0)
      camera.updateMatrixWorld(true)

      const previews: Array<{ matrices: Map<string, Matrix4>; preview: boolean }> = []
      const isTransformDragging = ref(false)
      const targetItem = item('m', 100, 0)

      hoisted.commits.length = 0
      hoisted.settings = reactive({
        inputBindings: {},
        threeDisplayMode: 'box',
        enableSurfaceSnap: true,
        surfaceSnapThreshold: 20,
        translationSnap: 0,
        rotationSnap: 0,
        enableLimitDetection: false,
      })
      hoisted.uiStore = reactive({
        activeSlidePathPoint: null,
        setActiveSlidePathPoint() {},
        getEffectiveCoordinateRotation: () => null,
        editorContainerRect: { left: 0, top: 0, width: 1000, height: 1000 },
      })
      setActivePinia(createPinia())
      hoisted.editorStore = reactive({
        activeSchemeId: 'scheme-1',
        activeScheme: markRaw({
          id: 'scheme-1',
          items: ref([targetItem]),
          selectedItemIds: ref(new Set(['m'])),
          groupOrigins: ref(new Map<number, string>()),
        }),
        gizmoMode: 'rotate',
        sceneVersion: 0,
        selectionVersion: 0,
        renderItemIds: null,
        effectiveLockedGroupIds: new Set<number>(),
        isItemVisible: () => true,
        isItemEditable: () => true,
        itemsMap: new Map([['m', targetItem]]),
        triggerSceneUpdate() {},
      }) as typeof hoisted.editorStore

      const transformRef = ref<any>({ instance: controls })
      const gizmo = scope.run(() =>
        useThreeTransformGizmo(
          { value: pivot } as any,
          (matrices, preview) => previews.push({ matrices, preview: preview ?? false }),
          isTransformDragging as any,
          undefined,
          { value: camera } as any,
          transformRef
        )
      )!

      controls.dragging = true
      gizmo.handleGizmoMouseDown({ clientX: 700, clientY: 500, pointerId: 7 })
      expect(docListeners.get('pointermove')?.size).toBe(1)

      // TransformControls.pointerMove must be bypassed while rotate tracking owns drag.
      controls.pointerMove({ x: 0.4, y: 0.4, button: -1 })
      expect(originalPointerMove).not.toHaveBeenCalled()

      // Stray second pointerId is ignored.
      for (const fn of docListeners.get('pointermove') ?? []) {
        fn({ clientX: 500, clientY: 300, pointerId: 99 })
      }
      expect(previews).toHaveLength(0)

      // Active pointerId drives rotation directly with zero window.event dependency.
      for (const fn of docListeners.get('pointermove') ?? []) {
        fn({ clientX: 500, clientY: 300, pointerId: 7 })
      }
      expect(previews).toHaveLength(1)
      expect(Math.abs(extractYawDeg(previews.at(-1)!.matrices.get('m')!) - -90)).toBeLessThan(1e-3)

      gizmo.handleGizmoMouseUp()
      expect(docListeners.get('pointermove')?.size ?? 0).toBe(0)
      expect(hoisted.commits).toHaveLength(1)

      // Replacing TransformControls mid-drag (camera switch / canvas re-init) must cancel drag and detach document listener.
      previews.length = 0
      controls.dragging = true
      gizmo.handleGizmoMouseDown({ clientX: 700, clientY: 500, pointerId: 8 })
      expect(docListeners.get('pointermove')?.size).toBe(1)
      for (const fn of docListeners.get('pointermove') ?? []) {
        fn({ clientX: 500, clientY: 300, pointerId: 8 })
      }
      expect(previews).toHaveLength(1)
      expect(Math.abs(extractYawDeg(previews.at(-1)!.matrices.get('m')!) - -90)).toBeLessThan(1e-3)

      transformRef.value = {
        instance: { axis: 'Z', dragging: false, pointerMove: vi.fn(), pointerUp: vi.fn() },
      }
      await nextTick()
      expect(isTransformDragging.value).toBe(false)
      expect(docListeners.get('pointermove')?.size ?? 0).toBe(0)
      expect(previews).toHaveLength(2)
      expect(Math.abs(extractYawDeg(previews.at(-1)!.matrices.get('m')!))).toBeLessThan(1e-3)
    } finally {
      scope.stop()
      hoisted.enableWatch = false
      if (originalWindow === undefined) delete (globalThis as any).window
      else (globalThis as any).window = originalWindow
      if (originalDocument === undefined) delete (globalThis as any).document
      else (globalThis as any).document = originalDocument
    }
  })

  it('supports edge-on axis rotation in top view and stays continuous across the horizon in low-angle perspective view', async () => {
    // 1. Edge-on X rotation in Top View (ortho camera looking down -Z: dot(eye, X) === 0).
    const topFixture = gizmoFixture()
    hoisted.editorStore.gizmoMode = 'rotate'
    topFixture.controls.axis = 'X'
    topFixture.pivot.position.set(0, 0, 0)
    topFixture.items[0]!.x = 0
    topFixture.items[0]!.y = 0
    hoisted.editorStore.itemsMap = new Map(topFixture.items.map((i) => [i.internalId, i]))

    topFixture.gizmo.handleGizmoMouseDown({ clientX: 500, clientY: 500 })
    // Moving down on screen (-Y in top view) rotates positively around +X.
    await topFixture.gizmo.handleGizmoChange({ clientX: 500, clientY: 650 })
    expect(topFixture.previews.length).toBeGreaterThan(0)
    topFixture.gizmo.handleGizmoMouseUp()
    expect(topFixture.commits).toHaveLength(1)
    const committedX = (topFixture.commits[0]!.updates as Array<{ rotation: { x: number } }>)[0]!
      .rotation.x
    expect(Math.abs(committedX)).toBeGreaterThan(10)

    // 2. Low-angle perspective Z rotation crossing above the plane horizon (ray.intersectPlane === null).
    const perspCamera = new PerspectiveCamera(50, 1, 10, 100000)
    perspCamera.up.set(0, 0, 1)
    perspCamera.position.set(0, -1000, 350) // |dot(eye, Z)| ~= 0.33 >= 0.2 -> planar dial mode
    perspCamera.lookAt(0, 0, 0)
    perspCamera.updateMatrixWorld(true)

    const perspPivot = new Object3D()
    const perspItem = item('p', 100, 0)
    hoisted.commits.length = 0
    hoisted.editorStore.activeScheme.items.value = [perspItem]
    hoisted.editorStore.activeScheme.selectedItemIds.value = new Set(['p'])
    hoisted.editorStore.itemsMap = new Map([['p', perspItem]])
    hoisted.editorStore.gizmoMode = 'rotate'

    const perspPreviews: Array<{ matrices: Map<string, Matrix4>; preview: boolean }> = []
    const perspGizmo = useThreeTransformGizmo(
      { value: perspPivot } as any,
      (matrices, preview) => perspPreviews.push({ matrices, preview: preview ?? false }),
      ref(false) as any,
      undefined,
      { value: perspCamera } as any,
      { value: { instance: { axis: 'Z', dragging: false, pointerUp: vi.fn() } } } as any
    )

    // Start below horizon, then drag cursor up above horizon (clientY = 50 -> ray points upward, above Z=0 plane).
    perspGizmo.handleGizmoMouseDown({ clientX: 650, clientY: 550 })
    await perspGizmo.handleGizmoChange({ clientX: 650, clientY: 50 })
    expect(perspPreviews.length).toBe(1)
    const angleRightAboveHorizon = extractYawDeg(perspPreviews.at(-1)!.matrices.get('p')!)

    // Sweep smoothly across the sky above the horizon toward the left side: angle must progress continuously without NaN or 180° flip.
    await perspGizmo.handleGizmoChange({ clientX: 500, clientY: 50 })
    const angleCenterAboveHorizon = extractYawDeg(perspPreviews.at(-1)!.matrices.get('p')!)
    expect(Number.isFinite(angleRightAboveHorizon)).toBe(true)
    expect(Number.isFinite(angleCenterAboveHorizon)).toBe(true)
    expect(Math.abs(angleCenterAboveHorizon - angleRightAboveHorizon)).toBeGreaterThan(5)
    expect(Math.abs(angleCenterAboveHorizon - angleRightAboveHorizon)).toBeLessThan(90)
    perspGizmo.handleGizmoMouseUp()
  })

  it('skips redundant rotate updates under rotationSnap and avoids empty commits when returning to 0°', async () => {
    const fixture = gizmoFixture()
    hoisted.editorStore.gizmoMode = 'rotate'
    hoisted.settings.rotationSnap = Math.PI / 4 // 45°
    fixture.controls.axis = 'Z'
    fixture.pivot.position.set(0, 0, 0)
    fixture.items[0]!.x = 100
    hoisted.editorStore.itemsMap = new Map(fixture.items.map((i) => [i.internalId, i]))

    const rad = (deg: number) => (deg * Math.PI) / 180
    const pt = (deg: number) => ({
      clientX: 500 + Math.cos(rad(deg)) * 200,
      clientY: 500 - Math.sin(rad(deg)) * 200,
    })

    fixture.gizmo.handleGizmoMouseDown(pt(0))
    // Small movement within snap deadband (< 22.5°) produces zero matrix updates.
    await fixture.gizmo.handleGizmoChange(pt(10))
    expect(fixture.previews).toHaveLength(0)

    // Crossing 45° emits one preview; further jitter inside same 45° bucket emits none.
    await fixture.gizmo.handleGizmoChange(pt(40))
    expect(fixture.previews).toHaveLength(1)
    await fixture.gizmo.handleGizmoChange(pt(50))
    expect(fixture.previews).toHaveLength(1)

    // Returning to 0° updates preview back to start and skips committing an empty transaction.
    await fixture.gizmo.handleGizmoChange(pt(5))
    expect(fixture.previews).toHaveLength(2)
    fixture.gizmo.handleGizmoMouseUp()
    expect(fixture.commits).toHaveLength(0)
  })

  it('scales rotate drag in O(|selection|) inside a 10,000-item scheme across continuous rAF frames', () => {
    const { flushOneFrame } = stubRafQueue()
    try {
      const fixture = gizmoFixture()
      const totalItems = 10_000
      const largeItems: AppItem[] = []
      for (let i = 0; i < totalItems; i++) {
        largeItems.push(item(`item-${i}`, (i % 100) * 100, Math.floor(i / 100) * 100, 1001))
      }

      hoisted.editorStore.activeScheme.items.value = largeItems
      hoisted.editorStore.itemsMap = new Map(largeItems.map((it) => [it.internalId, it]))
      hoisted.editorStore.activeScheme.selectedItemIds.value = new Set(['item-0'])
      hoisted.editorStore.gizmoMode = 'rotate'
      fixture.controls.axis = 'Z'
      fixture.pivot.position.set(0, 0, 0)

      const rad = (deg: number) => (deg * Math.PI) / 180
      const pt = (deg: number) => ({
        clientX: 500 + Math.cos(rad(deg)) * 200,
        clientY: 500 - Math.sin(rad(deg)) * 200,
      })

      const startMs = performance.now()
      fixture.gizmo.handleGizmoMouseDown(pt(0))
      for (let frame = 1; frame <= 60; frame++) {
        // Simulate 4 high-polling pointermove events per frame.
        for (let sub = 1; sub <= 4; sub++) {
          fixture.gizmo.handleGizmoChange(pt(frame * 2 + sub * 0.5))
        }
        flushOneFrame()
      }
      fixture.gizmo.handleGizmoMouseUp()
      const elapsedMs = performance.now() - startMs

      // 1 leading preview + 60 flushed frames + 1 final mouseUp update = 62 updates; zero dropped frames!
      expect(fixture.previews.length).toBeGreaterThanOrEqual(61)
      expect(fixture.commits).toHaveLength(1)
      expect(elapsedMs).toBeLessThan(150)

      // Multi-selection rotation (2,000 items inside 10,000-item scheme) verifies composite pivot matrix accuracy & speed.
      const multiFixture = gizmoFixture()
      const multiSelectedIds = new Set<string>()
      for (let i = 0; i < 2000; i++) multiSelectedIds.add(`item-${i}`)
      hoisted.editorStore.activeScheme.items.value = largeItems
      hoisted.editorStore.itemsMap = new Map(largeItems.map((it) => [it.internalId, it]))
      hoisted.editorStore.activeScheme.selectedItemIds.value = multiSelectedIds
      hoisted.editorStore.gizmoMode = 'rotate'
      multiFixture.controls.axis = 'Z'
      multiFixture.pivot.position.set(100, -100, 0)

      // Pivot (100, -100, 0) projects to screen (600, 600) in the 1000x1000 [-500..500] ortho viewport.
      const multiPt = (deg: number) => ({
        clientX: 600 + Math.cos(rad(deg)) * 200,
        clientY: 600 - Math.sin(rad(deg)) * 200,
      })

      const multiStartMs = performance.now()
      multiFixture.gizmo.handleGizmoMouseDown(multiPt(0))
      multiFixture.gizmo.handleGizmoChange(multiPt(90))
      flushOneFrame()
      multiFixture.gizmo.handleGizmoMouseUp()
      const multiElapsedMs = performance.now() - multiStartMs

      // item-1 is at data (100, 0, 0) -> world (100, 0, 0). Around pivot (100, -100, 0), rel=(0, 100, 0).
      // Rotating +90° around +Z maps rel to (-100, 0, 0) -> world (0, -100, 0) -> data (0, 100, 0).
      const finalUpdates = multiFixture.commits[0]!.updates as Array<{
        id: string
        x: number
        y: number
        z: number
        rotation: { x: number; y: number; z: number }
      }>
      expect(finalUpdates).toHaveLength(2000)
      const item1Update = finalUpdates.find((u) => u.id === 'item-1')!
      expect(Math.abs(item1Update.x - 0)).toBeLessThan(1e-3)
      expect(Math.abs(item1Update.y - 100)).toBeLessThan(1e-3)
      expect(Math.abs(item1Update.rotation.z - -90)).toBeLessThan(1e-3)
      expect(multiElapsedMs).toBeLessThan(250)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
