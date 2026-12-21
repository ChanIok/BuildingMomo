import { describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useInputStore } from '@/stores/inputStore'
import { reactive, ref } from 'vue'
import { Matrix4, Object3D, OrthographicCamera } from 'three'
import type { AppItem } from '@/types/editor'

const hoisted = vi.hoisted(() => ({
  commits: [] as Array<{ updates: unknown; options: unknown }>,
  pasteCalls: 0,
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
    isItemVisible: () => true,
    itemsMap: new Map<string, AppItem>(),
  },
}))

// 只桩掉跨模块的接线，vue / three 保持真实实现，避免掩盖真实行为。
vi.mock('vue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue')>()
  return { ...actual, watch: () => () => {}, watchEffect: () => () => {}, onUnmounted: () => {} }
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
  useUIStore: () => ({
    activeSlidePathPoint: null,
    editorContainerRect: { left: 0, top: 0, width: 1000, height: 1000 },
  }),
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
    getSelectedItemsCenter: () => ({ x: 0, y: 0, z: 0 }),
    commitBatchedTransform: (updates: unknown, options: unknown) => {
      hoisted.commits.push({ updates, options })
    },
  }),
}))

vi.mock('@/composables/editor/useEditorHistory', () => ({
  useEditorHistory: () => ({ recordTransaction: () => {} }),
}))

vi.mock('@/composables/viewport/gizmo/gizmoAppearance', () => ({
  createGizmoAppearanceManager: () => () => {},
}))

// 飞花道相关导入在普通家具拖拽路径上不会被调用，但 ESM 要求命名导出必须存在。
vi.mock('@/lib/geometry/slidePath', () => ({
  isSlidePathItem: () => false,
  hasEditableSlidePath: () => false,
  shouldRenderAsSlidePath: () => false,
  getSlidePathWorldPoint: () => null,
  withSlidePathWorldPoint: (item: AppItem) => item,
}))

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

function gizmoFixture() {
  hoisted.commits.length = 0
  hoisted.pasteCalls = 0
  setActivePinia(createPinia())

  const items = [item('m', -160), item('t', 0)]
  const editorStore = hoisted.editorStore
  editorStore.activeSchemeId = 'scheme-1'
  editorStore.gizmoMode = 'translate'
  editorStore.activeScheme.items.value = items
  editorStore.activeScheme.selectedItemIds.value = new Set(['m'])
  editorStore.itemsMap = new Map(items.map((i) => [i.internalId, i]))

  const pivot = new Object3D()
  pivot.position.set(-160, 0, 0)

  const camera = new OrthographicCamera(-500, 500, 500, -500, 1, 2000)
  camera.position.set(0, 0, 1000)
  camera.lookAt(0, 0, 0)
  camera.updateMatrixWorld(true)

  const controls = { axis: 'X', dragging: false, pointerUp: vi.fn() }
  const previews: Array<{ matrices: Map<string, Matrix4>; preview: boolean }> = []
  const isTransformDragging = ref(false)

  const gizmo = useThreeTransformGizmo(
    { value: pivot } as any,
    (matrices, preview) => previews.push({ matrices, preview: preview ?? false }),
    isTransformDragging as any,
    undefined,
    { value: camera } as any,
    { value: { instance: controls } } as any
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
        expect(fixture.controls.pointerUp).toHaveBeenCalledWith(null)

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
})
