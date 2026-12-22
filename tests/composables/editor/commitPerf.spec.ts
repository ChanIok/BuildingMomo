import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import {
  createRenderer,
  createSSRApp,
  effectScope,
  h,
  nextTick,
  ref,
  ssrContextKey,
  watchEffect,
  type EffectScope,
} from 'vue'
import { renderToString } from 'vue/server-renderer'
import { useEditorStore } from '@/stores/editorStore'
import { useEditorManipulation } from '@/composables/editor/useEditorManipulation'
import { useEditorHistory } from '@/composables/editor/useEditorHistory'
import { useEditorSelection } from '@/composables/editor/useEditorSelection'
import { reconcileCollectionOrigins } from '@/lib/scheme/selectionReference'
import LightingPanel from '@/components/panels/LightingPanel.vue'
import { furnitureRender } from '@/composables/renderer/furnitureRenderState'
import type { AppItem } from '@/types/editor'
import { makeAppItem } from '../../fixtures/item'

vi.mock('@/composables/app/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: ref('zh') }),
}))
vi.mock('@/composables/fileOps/useFileOperations', () => ({
  useFileOperations: () => ({
    isFileSystemAccessSupported: false,
    canRestoreWatchMode: ref(false),
    isRestoringWatchMode: ref(false),
    isPickingWatchDirectory: ref(false),
    watchState: ref({ isActive: false }),
  }),
}))

let scope: EffectScope

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() })
  setActivePinia(createPinia())
  scope = effectScope()
  furnitureRender.value = null
})

afterEach(() => {
  scope.stop()
  furnitureRender.value = null
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('incremental itemsMap, itemIndexById & O(|moved|) commit', () => {
  it('updates species counts on replacement, append, truncation and rebuild, not transforms', () => {
    const store = useEditorStore()
    store.createScheme('load')
    const items = store.activeScheme!.items
    const a = makeAppItem({ internalId: 'a', gameId: 1 })
    const b = makeAppItem({ internalId: 'b', gameId: 1 })
    const c = makeAppItem({ internalId: 'c', gameId: 2 })
    items.value = [a, b]
    const initial = store.furnitureCounts
    expect([...initial]).toEqual([[1, 2]])
    items.value = [
      { ...a, x: 10 },
      { ...b, y: 20 },
    ]
    expect(store.furnitureCounts).toBe(initial)
    const moved = items.value[0]!
    items.value = [moved, { ...items.value[1]!, gameId: 2 }]
    expect([...store.furnitureCounts]).toEqual([
      [1, 1],
      [2, 1],
    ])
    const pair = items.value
    items.value = [...pair, c]
    expect(store.furnitureCounts.get(2)).toBe(2)
    items.value = pair
    expect(store.furnitureCounts.get(2)).toBe(1)
    items.value = [c]
    expect([...store.furnitureCounts]).toEqual([[2, 1]])
    store.createScheme('empty')
    expect(store.furnitureCounts.size).toBe(0)
  })

  it('maintains Map compatibility, reactive updates, and exact indices across transforms, swaps, appends, and removals', () => {
    const store = useEditorStore()
    store.createScheme('commit-perf')
    const scheme = store.activeScheme!
    const a = makeAppItem({ internalId: 'a', instanceId: 1001, x: 10, y: 20, z: 30 })
    const b = makeAppItem({ internalId: 'b', instanceId: 1002, x: 40, y: 50, z: 60 })
    const c = makeAppItem({ internalId: 'c', instanceId: 1003, x: 70, y: 80, z: 90 })
    scheme.items.value = [a, b, c]
    scheme.selectedItemIds.value = new Set(['b'])
    store.triggerSceneUpdate()

    expect(store.itemsMap).toBeInstanceOf(Map)
    expect(store.itemsMap.size).toBe(3)
    expect(store.itemIndexById.get('a')).toBe(0)
    expect(store.itemIndexById.get('b')).toBe(1)
    expect(store.itemIndexById.get('c')).toBe(2)

    // 下游只依赖 itemsMap 的响应式计算与 watchEffect 必须在提交后收到变更通知。
    const observedX: number[] = []
    scope.run(() => {
      watchEffect(
        () => {
          const item = store.itemsMap.get('b')
          if (item) observedX.push(item.x)
        },
        { flush: 'sync' }
      )
    })
    expect(observedX).toEqual([40])

    const manipulation = useEditorManipulation()
    const history = useEditorHistory()
    const beforeMapRef = store.itemsMap

    manipulation.commitBatchedTransform([
      {
        id: 'b',
        x: 140,
        y: 150,
        z: 160,
        rotation: { x: 0, y: 0, z: 45 },
        scale: { X: 1.5, Y: 1.5, Z: 1.5 },
      },
    ])

    expect(store.itemsMap).not.toBe(beforeMapRef)
    expect(store.itemsMap.get('a')).toBe(a)
    expect(store.itemsMap.get('c')).toBe(c)
    expect(store.itemsMap.get('b')).toMatchObject({ x: 140, y: 150, z: 160 })
    expect(store.itemsMap.get('b')!.extra.Scale).toEqual({ X: 1.5, Y: 1.5, Z: 1.5 })
    expect(store.selectedItems[0]!.x).toBe(140)
    expect(observedX).toEqual([40, 140])
    expect(manipulation.getSelectedItemsCenter()).toEqual({ x: 140, y: 150, z: 160 })

    // 撤销后恢复原位置且响应链再次触发。
    history.undo()
    expect(store.itemsMap.get('b')!.x).toBe(40)
    expect(observedX).toEqual([40, 140, 40])

    // 槽位交换（同长度但两个槽位 internalId 互换）不应误删任何条目。
    const current = scheme.items.value
    scheme.items.value = [current[2]!, current[1]!, current[0]!]
    expect(store.itemsMap.size).toBe(3)
    expect(store.itemIndexById.get('c')).toBe(0)
    expect(store.itemIndexById.get('b')).toBe(1)
    expect(store.itemIndexById.get('a')).toBe(2)

    // 尾部追加与尾部截断均保持索引与内容准确。
    const d = makeAppItem({ internalId: 'd', instanceId: 1004, x: 5 })
    scheme.items.value = [...scheme.items.value, d]
    expect(store.itemsMap.size).toBe(4)
    expect(store.itemsMap.get('d')).toBe(d)
    expect(store.itemIndexById.get('d')).toBe(3)

    scheme.items.value = scheme.items.value.slice(0, 3)
    expect(store.itemsMap.size).toBe(3)
    expect(store.itemsMap.has('d')).toBe(false)
    expect(store.itemIndexById.has('d')).toBe(false)

    // 中间删除后重建索引，后续槽位下标仍严格准确。
    scheme.items.value = [scheme.items.value[0]!, scheme.items.value[2]!]
    expect(store.itemsMap.size).toBe(2)
    expect(store.itemIndexById.get('c')).toBe(0)
    expect(store.itemIndexById.get('a')).toBe(1)
    expect(store.itemsMap.has('b')).toBe(false)
  })

  it('respects locked groups and preserves untouched item references in commitBatchedTransform', () => {
    const store = useEditorStore()
    store.createScheme('locked-commit')
    const scheme = store.activeScheme!
    const lockedItem = makeAppItem({ internalId: 'locked', groupId: 7, x: 10 })
    const openItem = makeAppItem({ internalId: 'open', groupId: 0, x: 20 })
    scheme.items.value = [lockedItem, openItem]
    store.setGroupLocked(7, true)
    store.triggerSceneUpdate()

    const manipulation = useEditorManipulation()
    manipulation.commitBatchedTransform([
      { id: 'locked', x: 999, y: 0, z: 0 },
      { id: 'open', x: 220, y: 10, z: 5 },
      { id: 'missing', x: 1, y: 2, z: 3 },
    ])

    expect(store.itemsMap.get('locked')).toBe(lockedItem)
    expect(store.itemsMap.get('open')).toMatchObject({ x: 220, y: 10, z: 5 })
  })

  it('reuses itemsMap in reconcileCollectionOrigins without scanning items array', () => {
    const store = useEditorStore()
    store.createScheme('origins')
    const scheme = store.activeScheme!
    scheme.items.value = [
      makeAppItem({ internalId: 'origin-1', groupId: 3 }),
      makeAppItem({ internalId: 'other-1', groupId: 4 }),
    ]
    scheme.collectionTree.value = {
      nodes: [{ id: 'col-1', name: 'Col', parentId: null, order: 0, originItemId: 'origin-1' }],
      groups: [{ groupId: 3, collectionId: 'col-1', order: 0 }],
    }
    store.triggerSceneUpdate()

    let itemArrayReads = 0
    const trackedItems = new Proxy(scheme.items.value, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) itemArrayReads++
        return Reflect.get(target, prop, receiver)
      },
    })

    const next = reconcileCollectionOrigins(
      scheme.collectionTree.value,
      trackedItems as AppItem[],
      store.itemsMap
    )
    expect(next).toBe(scheme.collectionTree.value)
    expect(itemArrayReads).toBe(0)
  })

  it('does not scan scene items in LightingPanel when closed and scopes to selection when open', async () => {
    const { createApp } = createRenderer<object, object>({
      createElement: () => ({}),
      createText: () => ({}),
      createComment: () => ({}),
      insert() {},
      remove() {},
      setText() {},
      setElementText() {},
      patchProp() {},
      parentNode: () => null,
      nextSibling: () => null,
    })

    const lampSpecSpy = vi.fn(() => ({ defaultState: 1, maxState: 1 }))
    furnitureRender.value = { getLampSpec: lampSpecSpy } as any

    const open = ref(false)
    const app = createApp({
      render: () => h(LightingPanel, { open: open.value }),
    })

    const pinia = createPinia()
    setActivePinia(pinia)
    app.use(pinia)
    app.provide(ssrContextKey, { modules: new Set() })

    const store = useEditorStore()
    store.createScheme('closed-lighting')
    const scheme = store.activeScheme!
    scheme.items.value = Array.from({ length: 200 }, (_, i) =>
      makeAppItem({ internalId: `lamp-${i}`, gameId: 101, instanceId: 1000 + i })
    )
    store.triggerSceneUpdate()

    app.mount({})
    try {
      expect(lampSpecSpy).not.toHaveBeenCalled()

      // 面板关闭期间选择与提交变换不应触发全场景灯具扫描。
      const selection = useEditorSelection()
      selection.updateSelection(['lamp-0'], false)
      const manipulation = useEditorManipulation()
      manipulation.commitBatchedTransform([{ id: 'lamp-0', x: 10, y: 20, z: 30 }])
      await nextTick()

      expect(lampSpecSpy).not.toHaveBeenCalled()

      // 通过公开 props 打开面板且选区含灯具时，仅扫描选区（1 次调用），不扫描全场景 200 件家具。
      const openApp = createSSRApp({
        render: () => h(LightingPanel, { open: true }),
      })
      openApp.use(pinia)
      await renderToString(openApp)
      expect(lampSpecSpy).toHaveBeenCalledTimes(1)
    } finally {
      app.unmount()
    }
  })
})
