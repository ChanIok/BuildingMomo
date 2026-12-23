import { UNCLASSIFIED } from '@/lib/scheme/collectionTree'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, type EffectScope } from 'vue'
import { useEditorStore } from '@/stores/editorStore'
import { useWorkspaceWorker } from '@/composables/workspace/useWorkspaceWorker'
import { useSettingsStore } from '@/stores/settingsStore'
import { useTabStore } from '@/stores/tabStore'
import { useValidationStore } from '@/stores/validationStore'
import { makeAppItem, groupNamesOf, setGroupNames } from '../../fixtures/item'
import type { WorkspaceSnapshot } from '@/types/persistence'
import type { WorkspaceWorkerApi } from '@/workers/workspace.worker'
import { useEditorOrganization } from '@/composables/editor/useEditorOrganization'
import { useEditorSelection } from '@/composables/editor/useEditorSelection'
import { useEditorManipulation } from '@/composables/editor/useEditorManipulation'
import { useEditorHistory } from '@/composables/editor/useEditorHistory'

const state = vi.hoisted(() => ({
  disposers: [] as Array<() => void>,
  load: vi.fn(),
  loadCandidates: vi.fn(),
  api: {
    initWorkspace: vi
      .fn<(snapshot: WorkspaceSnapshot) => Promise<void>>()
      .mockResolvedValue(undefined),
    updateState: vi.fn<WorkspaceWorkerApi['updateState']>().mockResolvedValue({}),
    updateSettings: vi.fn().mockResolvedValue({}),
    revalidate: vi.fn<WorkspaceWorkerApi['revalidate']>().mockResolvedValue(null),
  },
}))
vi.mock('vue', async (original) => ({
  ...(await original<typeof import('vue')>()),
  onUnmounted: (dispose: () => void) => state.disposers.push(dispose),
}))
vi.mock('@/composables/app/useI18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('@/workers/client', () => ({ workerApi: state.api }))
vi.mock('@/lib/persistence/workspaceSnapshotStore', () => ({
  loadWorkspaceSnapshot: state.load,
  loadWorkspaceSnapshotCandidates: async () => {
    if (state.loadCandidates.getMockImplementation()) {
      return state.loadCandidates()
    }
    const loaded = await state.load()
    return loaded ? [loaded] : []
  },
}))

let scope: EffectScope
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() })
  setActivePinia(createPinia())
  scope = effectScope()
  state.disposers = []
  vi.clearAllMocks()
  state.loadCandidates.mockReset()
})
afterEach(() => {
  for (const dispose of state.disposers) dispose()
  scope.stop()
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('saves names and personal group flags in workspace snapshots and restores protected selections safely', async () => {
  const store = useEditorStore()
  store.createScheme('groups')
  const scheme = store.activeScheme!
  scheme.items.value = [
    makeAppItem({ groupId: 7 }),
    makeAppItem({ internalId: 'loose', groupId: 0 }),
  ]
  scheme.hiddenGroupIds.value = new Set([0, 7])
  scheme.lockedGroupIds.value = new Set([0, 7])
  scheme.collectionTree.value = {
    nodes: [{ id: 'house', name: 'House', parentId: null, order: 0 }],
    groups: [{ groupId: 7, collectionId: 'house', order: 0 }],
  }
  setGroupNames(scheme, [[7, 'Walls']])
  scheme.collapsedCollectionIds.value = new Set(['house', UNCLASSIFIED])
  scheme.hiddenCollectionIds.value = new Set(['house', UNCLASSIFIED])
  scheme.lockedCollectionIds.value = new Set(['house', UNCLASSIFIED])
  scheme.selectedItemIds.value = new Set(['item-1'])
  const workspace = scope.run(() => useWorkspaceWorker())!
  await workspace.startMonitoring()
  const snapshot = structuredClone(state.api.initWorkspace.mock.calls[0]![0])
  expect(snapshot.editor.schemes[0]!.collectionTree?.groups).toContainEqual({
    groupId: 7,
    name: 'Walls',
    collectionId: 'house',
    order: 0,
  })
  expect(snapshot.editor.schemes[0]!.hiddenGroupIds).toEqual(new Set([0, 7]))
  expect(snapshot.editor.schemes[0]!.collectionTree).toEqual(scheme.collectionTree.value)
  expect(snapshot.editor.schemes[0]!.collapsedCollectionIds).toEqual(
    new Set(['house', UNCLASSIFIED])
  )
  await vi.runOnlyPendingTimersAsync()
  expect(state.api.updateState.mock.calls.at(-1)![0].schemeData?.[0]).toMatchObject({
    collectionTree: scheme.collectionTree.value,
    lockedGroupIds: new Set([0, 7]),
  })
  state.load.mockResolvedValue({ snapshot, source: 'primary' })
  await workspace.restore()
  expect(groupNamesOf(store.activeScheme!).get(7)).toBe('Walls')
  expect(store.activeScheme!.hiddenGroupIds.value).toEqual(new Set([0, 7]))
  expect(store.isItemVisible('loose')).toBe(false)
  expect(store.effectiveLockedGroupIds.has(0)).toBe(true)
  expect(store.renderItemIds).toEqual(new Set())
  expect(store.activeScheme!.lockedGroupIds.value).toEqual(new Set([0, 7]))
  expect(store.activeScheme!.collectionTree.value.groups[0]?.collectionId).toBe('house')
  expect(store.activeScheme!.hiddenCollectionIds.value).toEqual(new Set(['house', UNCLASSIFIED]))
  expect(store.activeScheme!.lockedCollectionIds.value).toEqual(new Set(['house', UNCLASSIFIED]))
  expect(store.activeScheme!.collapsedCollectionIds.value).toEqual(new Set(['house', UNCLASSIFIED]))
  expect(store.activeScheme!.selectedItemIds.value.size).toBe(0)
})

it('persists and restores a direct organization with collection IDs, member assignments and unaffected origins', async () => {
  const store = useEditorStore()
  store.createScheme('organized')
  const scheme = store.activeScheme!
  scheme.items.value = [
    makeAppItem({ internalId: 'a' }),
    makeAppItem({ internalId: 'b', instanceId: 1001, groupId: 7 }),
  ]
  scheme.groupOrigins.value = new Map([[7, 'b']])
  const organization = scope.run(() => useEditorOrganization())!
  const result = organization.organize(
    {
      collections: [{ id: 'house', name: 'House', parentId: null }],
      groups: [{ id: 'single', name: 'Single', collectionId: 'house', itemIds: ['a'] }],
    },
    { schemeId: scheme.id, sceneVersion: store.sceneVersion }
  )
  expect(result.regroupedItemCount).toBe(1)
  const expected = structuredClone({
    items: scheme.items.value,
    tree: scheme.collectionTree.value,
    origins: scheme.groupOrigins.value,
  })
  const workspace = scope.run(() => useWorkspaceWorker())!
  await workspace.startMonitoring()
  const saved = structuredClone(state.api.initWorkspace.mock.calls[0]![0])
  expect(saved.editor.schemes[0]!.collectionTree).toEqual(expected.tree)
  state.load.mockResolvedValue({ snapshot: saved, source: 'primary' })
  await workspace.restore()
  expect(store.activeScheme!.items.value).toEqual(expected.items)
  expect(store.activeScheme!.collectionTree.value).toEqual(expected.tree)
  expect(store.activeScheme!.groupOrigins.value).toEqual(expected.origins)
  expect(store.activeScheme!.maxGroupId.value).toBe(8)
})

it('coalesces folds into lightweight state without resending furniture or clearing validation', async () => {
  const store = useEditorStore()
  store.createScheme('folds')
  const scheme = store.activeScheme!
  scheme.items.value = Array.from({ length: 500 }, (_, i) =>
    makeAppItem({ internalId: `item-${i}`, groupId: i + 1 })
  )
  const workspace = scope.run(() => useWorkspaceWorker())!
  await workspace.startMonitoring()
  await vi.advanceTimersByTimeAsync(300)
  state.api.updateState.mockClear()
  scheme.collapsedCollectionIds.value = new Set(['a'])
  scheme.collapsedCollectionIds.value = new Set(['b'])
  await vi.advanceTimersByTimeAsync(300)
  expect(state.api.updateState).toHaveBeenCalledTimes(1)
  const payload = state.api.updateState.mock.calls[0]![0]
  expect(payload.schemeData).toBeUndefined()
  expect(payload.collectionViewStates).toEqual([
    { id: scheme.id, collapsedCollectionIds: new Set(['b']) },
  ])
})

it('coalesces selection changes into lightweight selectionStates without resending furniture', async () => {
  const store = useEditorStore()
  store.createScheme('selection-sync')
  const scheme = store.activeScheme!
  scheme.items.value = Array.from({ length: 500 }, (_, i) =>
    makeAppItem({ internalId: `item-${i}`, groupId: i + 1 })
  )
  const workspace = scope.run(() => useWorkspaceWorker())!
  await workspace.startMonitoring()
  await vi.advanceTimersByTimeAsync(300)
  state.api.updateState.mockClear()

  const selection = useEditorSelection()
  selection.updateSelection(['item-0'], false)
  selection.updateSelection(['item-1'], false)
  await vi.advanceTimersByTimeAsync(300)

  expect(state.api.updateState).toHaveBeenCalledTimes(1)
  const selectPayload = state.api.updateState.mock.calls[0]![0]
  expect(selectPayload.schemeData).toBeUndefined()
  expect(selectPayload.selectionStates).toEqual([
    { id: scheme.id, selectedItemIds: new Set(['item-1']) },
  ])

  // 取消选择同样走轻量 selectionStates 通道，不回传家具列表。
  state.api.updateState.mockClear()
  selection.clearSelection()
  await vi.advanceTimersByTimeAsync(300)

  expect(state.api.updateState).toHaveBeenCalledTimes(1)
  const clearPayload = state.api.updateState.mock.calls[0]![0]
  expect(clearPayload.schemeData).toBeUndefined()
  expect(clearPayload.selectionStates).toEqual([{ id: scheme.id, selectedItemIds: new Set() }])

  // 同一个防抖窗口内既有场景编辑又有选区变化时，正常下发 schemeData。
  state.api.updateState.mockClear()
  selection.updateSelection(['item-2'], false)
  store.triggerSceneUpdate()
  await vi.advanceTimersByTimeAsync(300)

  expect(state.api.updateState).toHaveBeenCalledTimes(1)
  const mergedPayload = state.api.updateState.mock.calls[0]![0]
  expect(mergedPayload.schemeData?.map((s) => s.id)).toEqual([scheme.id])
  expect(mergedPayload.selectionStates).toEqual([
    { id: scheme.id, selectedItemIds: new Set(['item-2']) },
  ])
})

it('emits bounded schemePatches instead of full schemeData on transform commits, undo/redo, and tab switches', async () => {
  const store = useEditorStore()
  store.createScheme('large-a')
  const schemeA = store.activeScheme!
  schemeA.items.value = Array.from({ length: 200 }, (_, i) =>
    makeAppItem({ internalId: `a-${i}`, instanceId: 1000 + i, x: i * 10, y: 0, z: 0 })
  )
  store.createScheme('large-b')
  const schemeB = store.activeScheme!
  schemeB.items.value = Array.from({ length: 100 }, (_, i) =>
    makeAppItem({ internalId: `b-${i}`, instanceId: 2000 + i, x: i * 10, y: 0, z: 0 })
  )

  const workspace = scope.run(() => useWorkspaceWorker())!
  await workspace.startMonitoring()
  await vi.advanceTimersByTimeAsync(300)
  state.api.updateState.mockClear()

  const manipulation = useEditorManipulation()
  const history = useEditorHistory()

  // 1. 同一防抖窗口内连续提交两次变换 -> 合并为单条 schemePatches，不发送全量 schemeData。
  manipulation.commitBatchedTransform([
    { id: 'b-0', x: 500, y: 10, z: 20 },
    { id: 'b-1', x: 600, y: 30, z: 40 },
  ])
  manipulation.commitBatchedTransform([{ id: 'b-0', x: 550, y: 15, z: 25 }])
  await vi.advanceTimersByTimeAsync(300)

  expect(state.api.updateState).toHaveBeenCalledTimes(1)
  const patchPayload = state.api.updateState.mock.calls[0]![0]
  expect(patchPayload.schemeData).toBeUndefined()
  expect(patchPayload.schemePatches).toHaveLength(1)
  expect(patchPayload.schemePatches![0]!.id).toBe(schemeB.id)
  expect(patchPayload.schemePatches![0]!.removals).toEqual([])
  expect(patchPayload.schemePatches![0]!.upserts.map((i) => i.internalId).sort()).toEqual([
    'b-0',
    'b-1',
  ])
  expect(patchPayload.schemePatches![0]!.upserts.find((i) => i.internalId === 'b-0')!.x).toBe(550)

  // 2. 撤销同样走 schemePatches 通道。
  state.api.updateState.mockClear()
  history.undo()
  await vi.advanceTimersByTimeAsync(300)

  const undoPayload = state.api.updateState.mock.calls[0]![0]
  expect(undoPayload.schemeData).toBeUndefined()
  expect(undoPayload.schemePatches![0]!.upserts.map((i) => i.internalId)).toEqual(['b-0'])
  expect(undoPayload.schemePatches![0]!.upserts[0]!.x).toBe(500)

  // 3. 切回已同步且未修改的方案 A -> 不重复发送全量 schemeData，且随后在 A 上提交立即走 schemePatches。
  state.api.updateState.mockClear()
  const tabStore = useTabStore()
  const tabA = tabStore.tabs.find((t) => t.schemeId === schemeA.id)!
  tabStore.activeTabId = tabA.id
  await nextTick()
  await vi.advanceTimersByTimeAsync(300)

  expect(state.api.updateState.mock.calls.at(-1)![0].schemeData).toBeUndefined()
  expect(state.api.updateState.mock.calls.at(-1)![0].schemePatches).toBeUndefined()

  state.api.updateState.mockClear()
  manipulation.commitBatchedTransform([{ id: 'a-5', x: 777, y: 0, z: 0 }])
  await vi.advanceTimersByTimeAsync(300)

  const patchAfterSwitch = state.api.updateState.mock.calls[0]![0]
  expect(patchAfterSwitch.schemeData).toBeUndefined()
  expect(patchAfterSwitch.schemePatches).toHaveLength(1)
  expect(patchAfterSwitch.schemePatches![0]!.id).toBe(schemeA.id)
  expect(patchAfterSwitch.schemePatches![0]!.upserts.map((i) => i.internalId)).toEqual(['a-5'])

  // 4. 非家具结构（如 groupOrigins）发生变化时安全回退全量 schemeData。
  state.api.updateState.mockClear()
  schemeA.groupOrigins.value = new Map([[1, 'a-0']])
  store.triggerSceneUpdate()
  await vi.advanceTimersByTimeAsync(300)

  const fallbackPayload = state.api.updateState.mock.calls[0]![0]
  expect(fallbackPayload.schemeData?.map((s) => s.id)).toEqual([schemeA.id])
  expect(fallbackPayload.schemePatches).toBeUndefined()

  // 5. 超过 4096 项的超大单次变更安全回退全量 schemeData。
  schemeA.items.value = Array.from({ length: 4200 }, (_, i) =>
    makeAppItem({ internalId: `big-${i}`, instanceId: 10000 + i, x: i, y: 0, z: 0 })
  )
  store.triggerSceneUpdate()
  await vi.advanceTimersByTimeAsync(300)
  state.api.updateState.mockClear()

  manipulation.commitBatchedTransform(
    Array.from({ length: 4100 }, (_, i) => ({ id: `big-${i}`, x: i + 1, y: 0, z: 0 }))
  )
  await vi.advanceTimersByTimeAsync(300)

  const oversizedPayload = state.api.updateState.mock.calls[0]![0]
  expect(oversizedPayload.schemeData?.map((s) => s.id)).toEqual([schemeA.id])
  expect(oversizedPayload.schemePatches).toBeUndefined()
})

it('retains pending folds across a scheme switch and merges content with view updates', async () => {
  const store = useEditorStore()
  store.createScheme('first')
  const first = store.activeScheme!
  const workspace = scope.run(() => useWorkspaceWorker())!
  await workspace.startMonitoring()
  await vi.advanceTimersByTimeAsync(300)
  state.api.updateState.mockClear()
  first.collapsedCollectionIds.value = new Set(['first-folder'])
  store.createScheme('second')
  const second = store.activeScheme!
  second.collapsedCollectionIds.value = new Set(['second-folder'])
  second.items.value = [makeAppItem()]
  store.triggerSceneUpdate()
  await nextTick()
  await vi.advanceTimersByTimeAsync(300)
  expect(state.api.updateState).toHaveBeenCalledTimes(1)
  const payload = state.api.updateState.mock.calls[0]![0]
  expect(payload.schemeData?.find((s) => s.id === second.id)?.items).toEqual(second.items.value)
  expect(payload.collectionViewStates).toEqual([
    { id: first.id, collapsedCollectionIds: new Set(['first-folder']) },
    { id: second.id, collapsedCollectionIds: new Set(['second-folder']) },
  ])
  expect(payload.immediate).toBe(true)
})

it('reads the latest folds after monitoring is disabled and resumed instead of replaying an old queued value', async () => {
  const store = useEditorStore()
  store.createScheme('resume')
  const scheme = store.activeScheme!
  const workspace = scope.run(() => useWorkspaceWorker())!
  await workspace.startMonitoring()
  await vi.advanceTimersByTimeAsync(300)
  state.api.updateState.mockClear()
  scheme.collapsedCollectionIds.value = new Set(['old'])
  const settings = useSettingsStore().settings
  settings.enableAutoSave = false
  settings.enableDuplicateDetection = false
  settings.enableLimitDetection = false
  await nextTick()
  scheme.collapsedCollectionIds.value = new Set(['latest'])
  settings.enableAutoSave = true
  await nextTick()
  await vi.advanceTimersByTimeAsync(300)
  const payload = state.api.updateState.mock.calls.at(-1)![0]
  expect(payload.schemeData?.find((s) => s.id === scheme.id)?.collapsedCollectionIds).toEqual(
    new Set(['latest'])
  )
  expect(payload.collectionViewStates).toEqual([
    { id: scheme.id, collapsedCollectionIds: new Set(['latest']) },
  ])
})

it('restores a published version-1 workspace without collection metadata', async () => {
  const store = useEditorStore()
  store.createScheme('legacy')
  const scheme = store.activeScheme!
  scheme.items.value = [makeAppItem({ groupId: 7 })]
  const workspace = scope.run(() => useWorkspaceWorker())!
  await workspace.startMonitoring()
  const legacy = structuredClone(state.api.initWorkspace.mock.calls[0]![0]) as WorkspaceSnapshot
  legacy.version = 1
  delete legacy.editor.schemes[0]!.collectionTree
  state.load.mockResolvedValue({ snapshot: legacy, source: 'primary' })
  await workspace.restore()
  expect(store.activeScheme!.collectionTree.value).toEqual({ nodes: [], groups: [] })
  setGroupNames(store.activeScheme!, [[7, 'Walls']])
  await vi.runOnlyPendingTimersAsync()
  const update = state.api.updateState.mock.calls.at(-1)![0].schemeData![0]!
  expect(update.collectionTree?.groups[0]?.name).toBe('Walls')
})

it('syncs a background organization before switching back and keeps unrelated furniture out of later updates', async () => {
  const editor = useEditorStore()
  editor.createScheme('A')
  const a = editor.activeScheme!
  a.items.value = [makeAppItem({ internalId: 'a' })]
  editor.createScheme('B')
  const b = editor.activeScheme!
  b.items.value = [makeAppItem({ internalId: 'b' })]
  const workspace = scope.run(() => useWorkspaceWorker())!
  await workspace.startMonitoring()
  await vi.advanceTimersByTimeAsync(300)
  const saved = structuredClone(state.api.initWorkspace.mock.calls[0]![0])
  state.api.updateState.mockClear()
  const organization = scope.run(() => useEditorOrganization())!
  organization.organize(
    {
      collections: [],
      groups: [{ id: 'x', name: 'Background', collectionId: null, itemIds: ['a'] }],
    },
    { schemeId: a.id, sceneVersion: editor.sceneVersion }
  )
  await vi.advanceTimersByTimeAsync(300)
  const payload = state.api.updateState.mock.calls[0]![0]
  const content = payload.schemeData!.find((s) => s.id === a.id)!
  expect(content.items[0]?.groupId).toBe(1)
  expect(content.collectionTree?.groups[0]?.name).toBe('Background')
  expect(editor.activeScheme).toBe(b)
  Object.assign(
    saved.editor.schemes.find((s) => s.id === a.id)!,
    structuredClone(content)
  )
  state.load.mockResolvedValue({ snapshot: saved, source: 'primary' })
  await workspace.restore()
  expect(editor.getSchemeById(a.id)!.items.value[0]?.groupId).toBe(1)
  expect(editor.getSchemeById(a.id)!.collectionTree.value.groups[0]?.name).toBe('Background')
  await vi.advanceTimersByTimeAsync(300)
  state.api.updateState.mockClear()
  editor.triggerSceneUpdate()
  await vi.advanceTimersByTimeAsync(300)
  expect(state.api.updateState.mock.calls.at(-1)![0].schemeData?.map((s) => s.id)).toEqual([b.id])

  // A background edit also reaches the worker while a document is in focus.
  useTabStore().openDocTab('faq')
  organization.organize(
    {
      collections: [],
      groups: [{ id: 'y', name: 'From document', collectionId: null, itemIds: ['a'] }],
    },
    { schemeId: a.id, sceneVersion: editor.sceneVersion }
  )
  await vi.advanceTimersByTimeAsync(300)
  expect(editor.activeScheme).toBeNull()
  expect(
    state.api.updateState.mock.calls.at(-1)![0].schemeData?.find((s) => s.id === a.id)?.items[0]
      ?.groupId
  ).toBe(2)
})

it('falls back to older snapshot candidates when primary fails validation or hydration', async () => {
  const store = useEditorStore()
  store.createScheme('good-fallback')
  const scheme = store.activeScheme!
  scheme.items.value = [makeAppItem({ internalId: 'ok-1' })]
  const workspace = scope.run(() => useWorkspaceWorker())!
  await workspace.startMonitoring()
  const validSnapshot = structuredClone(state.api.initWorkspace.mock.calls[0]![0])

  store.schemes = []
  useTabStore().tabs = []

  const invalidVersionSnapshot = {
    ...structuredClone(validSnapshot),
    version: 999,
    updatedAt: 3000,
  }
  const corruptItemsSnapshot = {
    ...structuredClone(validSnapshot),
    updatedAt: 2000,
    editor: {
      schemes: [
        {
          ...structuredClone(validSnapshot.editor.schemes[0]!),
          items: [null as unknown as ReturnType<typeof makeAppItem>],
        },
      ],
    },
  }
  validSnapshot.updatedAt = 1000

  state.loadCandidates.mockResolvedValue([
    { snapshot: invalidVersionSnapshot, source: 'primary' },
    { snapshot: corruptItemsSnapshot, source: 'fallback' },
    { snapshot: validSnapshot, source: 'legacy' },
  ])

  await workspace.restore()
  expect(store.schemes).toHaveLength(1)
  expect(store.schemes[0]!.name.value).toBe('good-fallback')
  expect(store.schemes[0]!.items.value).toHaveLength(1)
})

it('preserves has_unsaved_session and blocks empty autosave overwrite when all candidates fail', async () => {
  const storage = new Map<string, string>([['has_unsaved_session', 'true']])
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, val: string) => storage.set(key, val),
    removeItem: (key: string) => storage.delete(key),
  })

  const settingsStore = useSettingsStore()
  settingsStore.settings.enableAutoSave = true
  const store = useEditorStore()
  const workspace = scope.run(() => useWorkspaceWorker())!

  state.loadCandidates.mockResolvedValue([
    { snapshot: { version: 999, updatedAt: 2000, editor: {}, tab: {} }, source: 'primary' },
  ])

  await workspace.restore()
  expect(storage.get('has_unsaved_session')).toBe('true')

  await workspace.startMonitoring()
  await vi.advanceTimersByTimeAsync(500)
  // Worker must keep autosave disabled and receive no empty updateState overwrite.
  expect(state.api.updateSettings).toHaveBeenLastCalledWith(
    expect.objectContaining({ enableAutoSave: false })
  )
  expect(state.api.updateState).not.toHaveBeenCalled()
  expect(storage.get('has_unsaved_session')).toBe('true')

  // Once the user creates new content, protection unlocks and autosave resumes.
  store.createScheme('fresh')
  await vi.advanceTimersByTimeAsync(500)
  expect(state.api.updateState).toHaveBeenCalled()
  expect(state.api.updateSettings).toHaveBeenLastCalledWith(
    expect.objectContaining({ enableAutoSave: true })
  )
})

it('revalidates when an external validationStore write occurs and a subsequent worker updateState omits validation', async () => {
  const settingsStore = useSettingsStore()
  settingsStore.settings.enableDuplicateDetection = true
  settingsStore.settings.enableLimitDetection = true
  const store = useEditorStore()
  const validationStore = useValidationStore()
  const workspace = scope.run(() => useWorkspaceWorker())!

  const authoritative = {
    duplicateGroups: [['a', 'b']],
    limitIssues: {
      outOfBoundsItemIds: [],
      oversizedGroups: [],
      invalidScaleItemIds: [],
      invalidRotationItemIds: [],
      invalidColorItemIds: [],
      conflictingColorItemIds: [],
    },
  }
  const staleExternal = {
    duplicateGroups: [],
    limitIssues: {
      outOfBoundsItemIds: ['stale-id'],
      oversizedGroups: [],
      invalidScaleItemIds: [],
      invalidRotationItemIds: [],
      invalidColorItemIds: [],
      conflictingColorItemIds: [],
    },
  }

  store.createScheme('s1')
  state.api.updateSettings.mockResolvedValueOnce({ validation: authoritative })
  await workspace.startMonitoring()
  expect(validationStore.duplicateGroups).toEqual([['a', 'b']])

  // Normal no-op updateState returning {} does NOT trigger revalidate while no external write occurred.
  state.api.updateState.mockResolvedValueOnce({})
  store.triggerSelectionUpdate()
  await vi.advanceTimersByTimeAsync(400)
  expect(state.api.revalidate).not.toHaveBeenCalled()

  // External write (e.g. save-time validation) bumps externalWriteVersion; next updateState omitting validation reconciles via revalidate().
  validationStore.setValidationResults(staleExternal)
  expect(validationStore.limitIssues.outOfBoundsItemIds).toEqual(['stale-id'])

  state.api.updateState.mockResolvedValueOnce({})
  state.api.revalidate.mockResolvedValueOnce(authoritative)
  store.triggerSelectionUpdate()
  await vi.advanceTimersByTimeAsync(400)

  expect(state.api.revalidate).toHaveBeenCalledOnce()
  expect(validationStore.duplicateGroups).toEqual([['a', 'b']])
  expect(validationStore.limitIssues.outOfBoundsItemIds).toEqual([])
})
