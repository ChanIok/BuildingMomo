import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, ref, type EffectScope } from 'vue'
import { useEditorStore } from '@/stores/editorStore'
import { useCommandStore } from '@/stores/commandStore'
import { useGameDataStore } from '@/stores/gameDataStore'
import { useEditorSelection } from '@/composables/editor/useEditorSelection'
import { useClipboard } from '@/composables/editor/useClipboard'
import { useEditorRemoval } from '@/composables/editor/useEditorRemoval'
import { useTransformSelection } from '@/composables/panels/useTransformSelection'
import { resolveSelectionReference } from '@/lib/scheme/selectionReference'
import { hasEditorOperationTargets } from '@/lib/scheme/collectionTargets'
import type { AppItem } from '@/types/editor'
import { makeAppItem } from '../../fixtures/item'

vi.mock('@/composables/app/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: ref('zh') }),
}))
vi.mock('@/composables/renderer/useThreeModelManager', () => ({
  getThreeModelManager: () => ({
    getModelBoundingBox: () => null,
  }),
}))
vi.mock('@/composables/fileOps/useFileOperations', () => ({
  useFileOperations: () => ({
    canRestoreWatchMode: ref(false),
    isRestoringWatchMode: ref(false),
    isPickingWatchDirectory: ref(false),
  }),
}))

let scope: EffectScope

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() })
  setActivePinia(createPinia())
  scope = effectScope()
})

afterEach(() => {
  scope.stop()
  vi.unstubAllGlobals()
})

function setupScheme() {
  const store = useEditorStore()
  store.createScheme('selection perf')
  const scheme = store.activeScheme!
  scheme.items.value = [
    makeAppItem({
      internalId: 'g1-a',
      instanceId: 1001,
      gameId: 10,
      groupId: 1,
      x: 10,
      y: 20,
      z: 30,
    }),
    makeAppItem({
      internalId: 'g1-b',
      instanceId: 1002,
      gameId: 10,
      groupId: 1,
      x: 50,
      y: 60,
      z: 70,
    }),
    makeAppItem({
      internalId: 'g2-a',
      instanceId: 1003,
      gameId: 20,
      groupId: 2,
      x: 100,
      y: 0,
      z: 0,
    }),
    makeAppItem({
      internalId: 'loose',
      instanceId: 1004,
      gameId: 30,
      groupId: 0,
      x: -20,
      y: 10,
      z: 5,
    }),
  ]
  scheme.maxGroupId.value = 2
  scheme.maxInstanceId.value = 1004
  store.triggerSceneUpdate()
  return { store, scheme, selection: useEditorSelection() }
}

describe('O(|selected|) selection helpers and guards', () => {
  it('treats clearSelection as a true no-op when selection and entries are already empty', () => {
    const { store, scheme, selection } = setupScheme()
    const versionBefore = store.selectionVersion
    selection.clearSelection()
    expect(store.selectionVersion).toBe(versionBefore)
    expect(scheme.history.value).toBeUndefined()

    // 仅存在显式空集合选中时仍需清空并记录版本变化。
    scheme.collectionTree.value = {
      nodes: [{ id: 'empty', name: 'Empty', parentId: null, order: 0 }],
      groups: [],
    }
    scheme.selectedEntries.value = [{ kind: 'collection', id: 'empty' }]
    selection.clearSelection()
    expect(scheme.selectedEntries.value).toBeNull()
    expect(store.selectionVersion).toBe(versionBefore + 1)
  })

  it('tracks selectedItems, selectedCountByGroup, and isItemEditable via O(|selected|) indices', () => {
    const { store, scheme, selection } = setupScheme()
    expect(store.selectedItems).toEqual([])
    expect(store.selectedCountByGroup.size).toBe(0)

    selection.updateSelection(['g1-a', 'loose'], false)
    expect(store.selectedItems.map((item) => item.internalId).sort()).toEqual([
      'g1-a',
      'g1-b',
      'loose',
    ])
    expect(store.selectedCountByGroup.get(1)).toBe(2)
    expect(store.selectedCountByGroup.get(0)).toBe(1)
    expect(store.selectedCountByGroup.has(2)).toBe(false)

    // 忽略过期 ID
    scheme.selectedItemIds.value = new Set(['g2-a', 'missing-id'])
    store.triggerSelectionUpdate()
    expect(store.selectedItems.map((item) => item.internalId)).toEqual(['g2-a'])
    expect(store.selectedCountByGroup.get(2)).toBe(1)

    expect(store.isItemEditable('g2-a')).toBe(true)
    expect(store.isItemEditable('missing-id')).toBe(false)
    store.setGroupLocked(2, true)
    expect(store.isItemEditable('g2-a')).toBe(false)
    store.setGroupLocked(2, false)
    store.setGroupHidden(2, true)
    expect(store.isItemEditable('g2-a')).toBe(false)
  })

  it('fast-exits resolveSelectionReference without scanning items when groupOrigins has no entry', () => {
    const { store, scheme, selection } = setupScheme()
    selection.updateSelection(['g1-a'], false)

    let itemReads = 0
    const trackedItems = new Proxy(scheme.items.value, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) itemReads++
        return Reflect.get(target, prop, receiver)
      },
    })
    const proxyScheme = { ...scheme, items: ref(trackedItems as AppItem[]) }
    const indices = {
      itemsMap: store.itemsMap,
      groupsMap: store.groupsMap,
      ungroupedItemIds: store.ungroupedItemIds,
    }

    // groupOrigins 为空 -> O(1) 返回 null，零次遍历 items。
    expect(resolveSelectionReference(proxyScheme, scheme.selectedItemIds.value, indices)).toBeNull()
    expect(itemReads).toBe(0)

    // 其它组有原点但当前选中组无原点 -> 仍 O(1) 返回 null，零次遍历 items。
    scheme.groupOrigins.value = new Map([[2, 'g2-a']])
    expect(resolveSelectionReference(proxyScheme, scheme.selectedItemIds.value, indices)).toBeNull()
    expect(itemReads).toBe(0)

    // 当前组有原点 -> 通过 indices O(|group|) 命中原点且零次扫描 items。
    scheme.groupOrigins.value = new Map([[1, 'g1-b']])
    const resolved = resolveSelectionReference(proxyScheme, scheme.selectedItemIds.value, indices)
    expect(resolved).toMatchObject({ kind: 'group', id: 1 })
    expect(resolved?.item.internalId).toBe('g1-b')
    expect(itemReads).toBe(0)

    // 部分选中不返回组原点。
    selection.updateSelection(['g1-a'], false, { skipGroupExpansion: true })
    expect(resolveSelectionReference(proxyScheme, scheme.selectedItemIds.value, indices)).toBeNull()
    expect(itemReads).toBe(0)
  })

  it('computes canCopy, canRemove, hasEditorOperationTargets, and edit.ungroup.enabled in O(|selected|)', () => {
    const { store, scheme, selection } = setupScheme()
    const clipboard = useClipboard()
    const removal = useEditorRemoval()
    const commands = useCommandStore()

    expect(clipboard.canCopy()).toBe(false)
    expect(clipboard.canCut()).toBe(false)
    expect(removal.canRemove()).toBe(false)
    expect(commands.isCommandEnabled('edit.ungroup')).toBe(false)

    // 仅选中散件：可复制/删除，但不可解组。
    selection.updateSelection(['loose'], false)
    expect(clipboard.canCopy()).toBe(true)
    expect(clipboard.canCut()).toBe(true)
    expect(removal.canRemove()).toBe(true)
    expect(commands.isCommandEnabled('edit.ungroup')).toBe(false)

    // 选中分组物品：可解组。
    selection.updateSelection(['g1-a'], false)
    expect(commands.isCommandEnabled('edit.ungroup')).toBe(true)

    // 显式选中空集合：存在操作目标但无物品可解组。
    scheme.collectionTree.value = {
      nodes: [{ id: 'empty', name: 'Empty', parentId: null, order: 0 }],
      groups: [],
    }
    scheme.selectedItemIds.value = new Set()
    scheme.selectedEntries.value = [{ kind: 'collection', id: 'empty' }]
    store.triggerSelectionUpdate()
    expect(
      hasEditorOperationTargets(scheme, store.isItemEditable, undefined, {
        itemsMap: store.itemsMap,
        groupsMap: store.groupsMap,
        ungroupedItemIds: store.ungroupedItemIds,
      })
    ).toBe(true)
    expect(clipboard.canCopy()).toBe(true)
    expect(clipboard.canCut()).toBe(true)
    expect(removal.canRemove()).toBe(true)
    expect(commands.isCommandEnabled('edit.ungroup')).toBe(false)
  })

  it('evaluates bboxBounds lazily in useTransformSelection only when read', () => {
    const { selection } = setupScheme()
    const gameDataStore = useGameDataStore()
    const sizeSpy = vi.spyOn(gameDataStore, 'getFurnitureSize').mockReturnValue([100, 100, 100])

    const transform = scope.run(() => useTransformSelection())!
    selection.updateSelection(['g1-a'], false)

    // 读取 selectionInfo 的基础字段（center/bounds/scale）不触发 bboxBounds 计算。
    const info = transform.selectionInfo.value
    expect(info).not.toBeNull()
    expect(info!.count).toBe(2)
    expect(info!.bounds).toEqual({
      min: { x: 10, y: 20, z: 30 },
      max: { x: 50, y: 60, z: 70 },
    })
    expect(sizeSpy).not.toHaveBeenCalled()

    // 仅在显式读取 bboxBounds 时才按选区计算包围盒。
    const bbox = info!.bboxBounds
    expect(bbox).not.toBeNull()
    expect(sizeSpy).toHaveBeenCalledTimes(2)
  })

  it('reactively updates selectionInfo.scale and bboxBounds when furniture scale frames load late', () => {
    const { store, scheme, selection } = setupScheme()
    const gameDataStore = useGameDataStore()
    vi.spyOn(gameDataStore, 'getFurnitureSize').mockReturnValue([100, 100, 100])
    scheme.items.value = [
      makeAppItem({
        internalId: 'scaled',
        gameId: 705,
        extra: { Scale: { X: 2, Y: 4, Z: 1 } },
      }),
    ]
    store.triggerSceneUpdate()

    const transform = scope.run(() => useTransformSelection())!
    selection.updateSelection(['scaled'], false)

    // 目录加载前默认按交换轴显示 (Scale.Y, Scale.X, Scale.Z)。
    expect(transform.selectionInfo.value?.scale).toEqual({ x: 4, y: 2, z: 1 })
    const bboxBefore = transform.selectionInfo.value?.bboxBounds

    gameDataStore.syncFurnitureModels([
      { id: 705, directScale: true, root_offset: { x: 0, y: 0, z: 0 }, meshes: [] } as never,
    ])

    // 目录同步后，directScale=true 物品应自动刷新为 (Scale.X, Scale.Y, Scale.Z) 并重算 bboxBounds。
    expect(transform.selectionInfo.value?.scale).toEqual({ x: 2, y: 4, z: 1 })
    expect(transform.selectionInfo.value?.bboxBounds).not.toEqual(bboxBefore)

    gameDataStore.clearCache()
  })
})
