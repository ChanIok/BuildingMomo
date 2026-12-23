import { describe, expect, it, vi } from 'vitest'
import { expose } from 'comlink'
import type { WorkspaceWorkerApi } from '@/workers/workspace.worker'
import type { WorkspaceSnapshot } from '@/types/persistence'
import { saveWorkspaceSnapshot } from '@/lib/persistence/workspaceSnapshotStore'
import { makeAppItem } from '../fixtures/item'

vi.mock('comlink', () => ({ expose: vi.fn() }))
vi.mock('@/lib/persistence/workspaceSnapshotStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/persistence/workspaceSnapshotStore')>()
  return {
    ...actual,
    saveWorkspaceSnapshot: vi.fn().mockResolvedValue(undefined),
    appendWorkspaceWalEntry: vi.fn().mockResolvedValue(undefined),
  }
})

await import('@/workers/workspace.worker')
const api = vi.mocked(expose).mock.calls[0]![0] as WorkspaceWorkerApi

describe('workspace scale validation', () => {
  it.each(['X', 'Y', 'Z'] as const)('matches server rounding on Scale.%s', (axis) => {
    api.updateFurnitureConstraints({
      '1170000010': {
        scaleRange: [0.699999988079071, 1.2999999523162842],
        colorSchemes: [],
      },
    })
    const values = [0.699999958276, 0.699999958277, 0.7, 1.3, 1.30000001192, 1.300000011921]
    const items = values.map((value, i) =>
      makeAppItem({
        internalId: String(i),
        extra: { Scale: { X: 1, Y: 1, Z: 1, [axis]: value }, AttachID: 0 },
      })
    )

    const result = api.validate(items, {
      enableDuplicateDetection: false,
      enableLimitDetection: true,
    })
    expect(result.limitIssues.invalidScaleItemIds).toEqual(['0', '5'])
    expect(items.map((item) => item.extra.Scale[axis])).toEqual(values)
    expect(
      api.validate(items, {
        enableDuplicateDetection: false,
        enableLimitDetection: false,
      }).limitIssues.invalidScaleItemIds
    ).toEqual([])
  })

  it('accepts both midpoint ties for a fixed scale of 1', () => {
    api.updateFurnitureConstraints({
      '1170000010': { scaleRange: [1, 1], colorSchemes: [] },
    })
    const values = [
      0.999999970197, 0.9999999701976776123046875, 1.000000059604644775390625, 1.000000059605,
    ]
    const items = values.map((value, i) =>
      makeAppItem({
        internalId: String(i),
        extra: { Scale: { X: value, Y: value, Z: value }, AttachID: 0 },
      })
    )
    expect(
      api.validate(items, {
        enableDuplicateDetection: false,
        enableLimitDetection: true,
      }).limitIssues.invalidScaleItemIds
    ).toEqual(['0', '3'])
  })
})

it('persists directory folds without furniture validation, replacement or modification timestamps', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('postMessage', vi.fn())
  const items = [makeAppItem({ internalId: 'one' }), makeAppItem({ internalId: 'two' })]
  const snapshot: WorkspaceSnapshot = {
    version: 1,
    updatedAt: 0,
    editor: {
      schemes: [
        {
          id: 'scheme',
          name: 'Scheme',
          items,
          selectedItemIds: new Set(),
          groupOrigins: new Map(),
          lastModified: 10,
        },
      ],
    },
    tab: {
      tabs: [{ id: 'tab', type: 'scheme', title: 'Scheme', schemeId: 'scheme' }],
      activeTabId: 'tab',
    },
  }
  const meta = {
    tabs: snapshot.tab.tabs,
    activeTabId: 'tab',
    schemes: [{ id: 'scheme', name: 'Scheme', lastModified: 10 }],
  }
  try {
    await api.initWorkspace(snapshot)
    api.updateSettings({
      enableAutoSave: true,
      enableDuplicateDetection: true,
      enableLimitDetection: true,
    })
    vi.mocked(saveWorkspaceSnapshot).mockClear()
    const result = await api.updateState({
      meta,
      collectionViewStates: [{ id: 'scheme', collapsedCollectionIds: new Set(['house']) }],
    })
    expect(result).toEqual({})
    expect(snapshot.editor.schemes[0]!.items).toBe(items)
    expect(snapshot.editor.schemes[0]!.lastModified).toBe(10)
    await vi.advanceTimersByTimeAsync(2000)
    expect(saveWorkspaceSnapshot).toHaveBeenCalledOnce()
    expect(
      vi.mocked(saveWorkspaceSnapshot).mock.calls[0]![0].editor.schemes[0]!.collapsedCollectionIds
    ).toEqual(new Set(['house']))
    const fullUpdate = await api.updateState({
      meta,
      schemeData: [
        {
          id: 'scheme',
          items,
          selectedItemIds: new Set(),
          currentViewConfig: undefined,
          viewState: undefined,
          groupOrigins: new Map(),
        },
      ],
      collectionViewStates: [],
    })
    expect(fullUpdate.validation?.duplicateGroups).toEqual([['one', 'two']])
    // 校验结果与上次返回完全一致时，纯元信息同步省略冗余的 validation 回传。
    expect(await api.updateState({ meta })).toEqual({})
    // 路径变化使校验器重建，必须返回新校验结果。
    expect(
      (
        await api.updateState({
          meta: {
            ...meta,
            schemes: [
              { id: 'scheme', name: 'Scheme', filePath: 'WORLDBUILD_1.json', lastModified: 10 },
            ],
          },
        })
      ).validation
    ).toBeDefined()
  } finally {
    api.updateSettings({ enableAutoSave: false })
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('saves every changed scheme but validates the focused one, not the last background update', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('postMessage', vi.fn())
  const snapshot: WorkspaceSnapshot = {
    version: 2,
    updatedAt: 0,
    editor: {
      schemes: ['a', 'b'].map((id) => ({
        id,
        name: id,
        items: [makeAppItem({ internalId: id })],
        selectedItemIds: new Set(),
        groupOrigins: new Map(),
      })),
    },
    tab: {
      tabs: [{ id: 'tab-b', type: 'scheme', schemeId: 'b', title: 'B' }],
      activeTabId: 'tab-b',
    },
  }
  try {
    await api.initWorkspace(snapshot)
    const initialSettings = api.updateSettings({
      enableAutoSave: true,
      enableDuplicateDetection: true,
      enableLimitDetection: false,
    })
    expect(initialSettings.validation?.duplicateGroups).toEqual([])
    vi.mocked(saveWorkspaceSnapshot).mockClear()
    const result = await api.updateState({
      meta: {
        tabs: snapshot.tab.tabs,
        activeTabId: 'tab-b',
        schemes: snapshot.editor.schemes.map(({ id, name }) => ({ id, name })),
      },
      schemeData: [
        {
          id: 'a',
          items: [
            makeAppItem({ internalId: 'a', groupId: 1 }),
            makeAppItem({ internalId: 'a2', groupId: 1 }),
          ],
          collectionTree: {
            nodes: [],
            groups: [{ groupId: 1, name: 'Background', collectionId: null, order: 0 }],
          },
          selectedItemIds: new Set(),
          groupOrigins: new Map(),
        },
      ],
    })
    // 后台方案变动不影响当前聚焦方案 b 的校验结果，不回传后台方案的重复项也不重复传输未变化的 validation。
    expect(result).toEqual({})
    expect(api.revalidate()?.duplicateGroups).toEqual([])
    await vi.advanceTimersByTimeAsync(2000)
    const saved = vi.mocked(saveWorkspaceSnapshot).mock.calls.at(-1)![0]
    expect(saved.editor.schemes.find((s) => s.id === 'a')!.items).toHaveLength(2)
    expect(saved.editor.schemes.find((s) => s.id === 'a')!.collectionTree?.groups[0]?.name).toBe(
      'Background'
    )
    expect(saved.editor.schemes.find((s) => s.id === 'b')!.items[0]?.groupId).toBe(0)
    expect(saved.tab.activeTabId).toBe('tab-b')
  } finally {
    api.updateSettings({ enableAutoSave: false })
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('persists selectionStates without validation or item replacement, while still validating tab switches', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('postMessage', vi.fn())
  const itemsA = [makeAppItem({ internalId: 'a1' }), makeAppItem({ internalId: 'a2' })]
  const itemsB = [makeAppItem({ internalId: 'b1' }), makeAppItem({ internalId: 'b2' })]
  const snapshot: WorkspaceSnapshot = {
    version: 2,
    updatedAt: 0,
    editor: {
      schemes: [
        {
          id: 'scheme-a',
          name: 'A',
          items: itemsA,
          selectedItemIds: new Set(),
          groupOrigins: new Map(),
          lastModified: 10,
        },
        {
          id: 'scheme-b',
          name: 'B',
          items: itemsB,
          selectedItemIds: new Set(),
          groupOrigins: new Map(),
          lastModified: 20,
        },
      ],
    },
    tab: {
      tabs: [
        { id: 'tab-a', type: 'scheme', title: 'A', schemeId: 'scheme-a' },
        { id: 'tab-b', type: 'scheme', title: 'B', schemeId: 'scheme-b' },
      ],
      activeTabId: 'tab-a',
    },
  }
  const metaFor = (activeTabId: string) => ({
    tabs: snapshot.tab.tabs,
    activeTabId,
    schemes: [
      { id: 'scheme-a', name: 'A', lastModified: 10 },
      { id: 'scheme-b', name: 'B', lastModified: 20 },
    ],
  })

  try {
    await api.initWorkspace(snapshot)
    api.updateSettings({
      enableAutoSave: true,
      enableDuplicateDetection: true,
      enableLimitDetection: true,
    })
    vi.mocked(saveWorkspaceSnapshot).mockClear()

    // 仅选区变更：跳过全量校验，不替换 items 引用，不改写 lastModified，仍触发自动保存。
    const selectionResult = await api.updateState({
      meta: metaFor('tab-a'),
      selectionStates: [{ id: 'scheme-a', selectedItemIds: new Set(['a1']) }],
    })
    expect(selectionResult).toEqual({})
    expect(snapshot.editor.schemes[0]!.items).toBe(itemsA)
    expect(snapshot.editor.schemes[0]!.lastModified).toBe(10)
    expect(snapshot.editor.schemes[0]!.selectedItemIds).toEqual(new Set(['a1']))

    await vi.advanceTimersByTimeAsync(2000)
    expect(saveWorkspaceSnapshot).toHaveBeenCalledOnce()
    expect(
      vi.mocked(saveWorkspaceSnapshot).mock.calls[0]![0].editor.schemes[0]!.selectedItemIds
    ).toEqual(new Set(['a1']))

    // 切换激活标签页即使伴随 selectionStates，仍须对新激活方案执行校验。
    const tabSwitchResult = await api.updateState({
      meta: metaFor('tab-b'),
      selectionStates: [{ id: 'scheme-b', selectedItemIds: new Set(['b1']) }],
    })
    expect(tabSwitchResult.validation?.duplicateGroups).toEqual([['b1', 'b2']])
    expect(snapshot.editor.schemes[1]!.selectedItemIds).toEqual(new Set(['b1']))
  } finally {
    api.updateSettings({ enableAutoSave: false })
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
