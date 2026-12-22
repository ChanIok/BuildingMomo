import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, type EffectScope } from 'vue'
import { useEditorStore } from '@/stores/editorStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useTabStore } from '@/stores/tabStore'
import { useNotificationStore } from '@/stores/notificationStore'
import {
  isAutoSavePausedByOtherTab,
  requestWorkspaceAutoSaveTakeover,
  useWorkspaceWorker,
} from '@/composables/workspace/useWorkspaceWorker'
import { createSchemeHistoryOps } from '@/composables/fileOps/schemeHistory'
import { createWorkspaceTabLock } from '@/lib/persistence/workspaceTabLock'
import type { WorkspaceSnapshot } from '@/types/persistence'
import type { WorkspaceWorkerApi } from '@/workers/workspace.worker'
import { makeAppItem } from '../../fixtures/item'
import { createFakeBroadcastHub, createFakeLockManager } from '../../fixtures/tabLock'

const state = vi.hoisted(() => ({
  disposers: [] as Array<() => void>,
  loadCandidates: vi.fn(),
  api: {
    initWorkspace: vi
      .fn<(snapshot: WorkspaceSnapshot) => Promise<void>>()
      .mockResolvedValue(undefined),
    updateState: vi.fn<WorkspaceWorkerApi['updateState']>().mockResolvedValue({}),
    updateSettings: vi.fn().mockResolvedValue({}),
    revalidate: vi.fn<WorkspaceWorkerApi['revalidate']>().mockResolvedValue(null),
    flushSave: vi.fn<WorkspaceWorkerApi['flushSave']>().mockResolvedValue(undefined),
  },
}))

vi.mock('vue', async (original) => ({
  ...(await original<typeof import('vue')>()),
  onUnmounted: (dispose: () => void) => state.disposers.push(dispose),
}))
vi.mock('@/composables/app/useI18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('@/workers/client', () => ({ workerApi: state.api }))
vi.mock('@/lib/persistence/workspaceSnapshotStore', () => ({
  loadWorkspaceSnapshotCandidates: () => state.loadCandidates(),
}))

function buildSnapshot(name: string, updatedAt: number, x = 0): WorkspaceSnapshot {
  return {
    version: 2,
    updatedAt,
    editor: {
      schemes: [
        {
          id: 'scheme-1',
          name,
          items: [makeAppItem({ internalId: 'item-1', instanceId: 1001, x, y: 0, z: 0 })],
          selectedItemIds: new Set(),
          groupOrigins: new Map(),
          lastModified: updatedAt,
        },
      ],
    },
    tab: {
      tabs: [{ id: 'tab-1', type: 'scheme', title: name, schemeId: 'scheme-1' }],
      activeTabId: 'tab-1',
    },
  }
}

describe('useWorkspaceWorker multi-tab single-active-writer guard & takeover', () => {
  let scope: EffectScope
  let localStorageMap: Map<string, string>

  beforeEach(() => {
    localStorageMap = new Map<string, string>([['has_unsaved_session', 'true']])
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => localStorageMap.get(key) ?? null,
      setItem: (key: string, val: string) => localStorageMap.set(key, val),
      removeItem: (key: string) => localStorageMap.delete(key),
    })
    setActivePinia(createPinia())
    scope = effectScope()
    state.disposers = []
    vi.clearAllMocks()
    state.loadCandidates.mockResolvedValue([])
  })

  afterEach(() => {
    for (const dispose of state.disposers) dispose()
    scope.stop()
    vi.unstubAllGlobals()
  })

  it('acquires writer lock silently on first tab without popping any dialog', async () => {
    const locks = createFakeLockManager()
    const hub = createFakeBroadcastHub()
    const settingsStore = useSettingsStore()
    settingsStore.settings.enableAutoSave = true
    const notificationStore = useNotificationStore()

    const worker = scope.run(() =>
      useWorkspaceWorker({
        tabLock: { tabId: 'tab-1', locks, createChannel: hub.createChannel },
      })
    )!

    expect(await worker.acquireTabOwnership()).toBe('acquired')
    expect(isAutoSavePausedByOtherTab.value).toBe(false)
    expect(notificationStore.currentAlert).toBeNull()

    await worker.startMonitoring()
    expect(state.api.updateSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ enableAutoSave: true })
    )
  })

  it('pauses AutoSave, guards localStorage/schemeHistory, stays paused when Tab 1 closes, and reloads newer IDB snapshot on unedited takeover', async () => {
    const locks = createFakeLockManager()
    const hub = createFakeBroadcastHub()

    let storedSnapshot = buildSnapshot('v1-initial', 1000, 10)
    state.loadCandidates.mockImplementation(async () => [
      { snapshot: storedSnapshot, source: 'primary' as const },
    ])

    // Tab 1 持有写入锁，并在被要求让锁时把更新的快照刷入存储。
    const tab1BeforeYield = vi.fn(async () => {
      storedSnapshot = buildSnapshot('v2-from-tab1', 2000, 99)
    })
    const tab1Yielded = vi.fn()
    const tab1Lock = createWorkspaceTabLock({
      tabId: 'tab-1',
      locks,
      createChannel: hub.createChannel,
      onBeforeYield: tab1BeforeYield,
      onYielded: tab1Yielded,
    })
    expect(await tab1Lock.tryAcquireInitial()).toBe('acquired')

    // Tab 2 启动并恢复 v1-initial，随后检测到冲突 -> 自动暂停 AutoSave 并弹出确认框。
    const settingsStore = useSettingsStore()
    settingsStore.settings.enableAutoSave = true
    const editorStore = useEditorStore()
    const notificationStore = useNotificationStore()

    const tab2 = scope.run(() =>
      useWorkspaceWorker({
        tabLock: { tabId: 'tab-2', locks, createChannel: hub.createChannel },
      })
    )!

    await tab2.restore()
    expect(editorStore.schemes[0]!.name.value).toBe('v1-initial')
    expect(await tab2.acquireTabOwnership()).toBe('conflict')
    expect(isAutoSavePausedByOtherTab.value).toBe(true)

    await tab2.startMonitoring()
    expect(state.api.updateSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ enableAutoSave: false })
    )

    // 确认框类型为 workspace-multi-tab，点击“暂停保存（仅浏览）”后继续暂停。
    expect(notificationStore.currentAlert?.category).toBe('workspace-multi-tab')
    notificationStore.cancelCurrentAlert()
    await nextTick()
    expect(isAutoSavePausedByOtherTab.value).toBe(true)

    // 暂停期间不改写 localStorage.has_unsaved_session，也不执行 OPFS schemeHistory 落盘。
    const getRootDirHandle = vi.fn(() => null)
    const historyOps = createSchemeHistoryOps({
      editorStore,
      settingsStore,
      notification: {
        warning: vi.fn(),
        error: vi.fn(),
      } as never,
      t: (key) => key,
      getRootDirHandle,
    })
    historyOps.markDirty('scheme-1', false, true)
    await historyOps.flushNow(true)
    expect(getRootDirHandle).not.toHaveBeenCalled()

    // 显式接管：Tab 1 刷盘并让出锁 -> Tab 2 未编辑且 IDB 有更新快照，自动重载 v2-from-tab1 并开启 AutoSave。
    const takenOver = await requestWorkspaceAutoSaveTakeover()
    expect(takenOver).toBe(true)
    expect(tab1BeforeYield).toHaveBeenCalledOnce()
    expect(tab1Yielded).toHaveBeenCalledOnce()
    expect(tab1Lock.getState()).toBe('paused')
    expect(isAutoSavePausedByOtherTab.value).toBe(false)
    expect(editorStore.schemes[0]!.name.value).toBe('v2-from-tab1')
    expect(editorStore.schemes[0]!.items.value[0]!.x).toBe(99)
    expect(state.api.updateSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ enableAutoSave: true })
    )

    tab1Lock.dispose()
  })

  it('stays paused when Tab 1 closes and prompts overwrite confirmation when edited while paused against a newer IDB snapshot', async () => {
    const locks = createFakeLockManager()
    const hub = createFakeBroadcastHub()

    let storedSnapshot = buildSnapshot('v1-base', 1000, 0)
    state.loadCandidates.mockImplementation(async () => [
      { snapshot: storedSnapshot, source: 'primary' as const },
    ])

    const tab1Lock = createWorkspaceTabLock({
      tabId: 'tab-1',
      locks,
      createChannel: hub.createChannel,
    })
    await tab1Lock.tryAcquireInitial()

    const settingsStore = useSettingsStore()
    settingsStore.settings.enableAutoSave = true
    const editorStore = useEditorStore()
    const tabStore = useTabStore()
    const notificationStore = useNotificationStore()

    const tab2 = scope.run(() =>
      useWorkspaceWorker({
        tabLock: { tabId: 'tab-2', locks, createChannel: hub.createChannel },
      })
    )!

    await tab2.restore()
    expect(await tab2.acquireTabOwnership()).toBe('conflict')
    await tab2.startMonitoring()

    // 关闭初始提示，留在暂停态。
    notificationStore.cancelCurrentAlert()
    await nextTick()

    // Tab 1 写入更新快照后关闭：Tab 2 绝不能自动抢锁恢复 AutoSave。
    storedSnapshot = buildSnapshot('v2-tab1-saved-before-close', 5000, 500)
    tab1Lock.dispose()
    await nextTick()
    expect(isAutoSavePausedByOtherTab.value).toBe(true)

    // 用户在暂停态的 Tab 2 中进行了本地编辑。
    editorStore.renameScheme('scheme-1', 'tab2-local-edit')
    editorStore.triggerSceneUpdate()
    await nextTick()

    // 第一次点击接管：检测到 IDB 有更新快照 + 本页已编辑 -> 弹出覆盖确认框；取消则保持暂停且不写盘。
    state.api.flushSave.mockClear()
    const cancelPromise = tab2.requestTakeover()
    await vi.waitFor(() =>
      expect(notificationStore.currentAlert?.title).toBe('notification.multiTab.overwriteTitle')
    )
    notificationStore.cancelCurrentAlert()
    expect(await cancelPromise).toBe(false)
    expect(isAutoSavePausedByOtherTab.value).toBe(true)
    expect(state.api.flushSave).not.toHaveBeenCalled()
    expect(editorStore.schemes[0]!.name.value).toBe('tab2-local-edit')

    // 第二次点击接管并确认覆盖：使用本页内容重新初始化 Worker、开启 AutoSave 并立即刷盘。
    const confirmPromise = tab2.requestTakeover()
    await vi.waitFor(() =>
      expect(notificationStore.currentAlert?.title).toBe('notification.multiTab.overwriteTitle')
    )
    await notificationStore.confirmCurrentAlert()
    expect(await confirmPromise).toBe(true)
    expect(isAutoSavePausedByOtherTab.value).toBe(false)
    expect(editorStore.schemes[0]!.name.value).toBe('tab2-local-edit')
    expect(tabStore.tabs[0]!.title).toBe('tab2-local-edit')
    expect(state.api.initWorkspace).toHaveBeenLastCalledWith(
      expect.objectContaining({
        editor: expect.objectContaining({
          schemes: [expect.objectContaining({ name: 'tab2-local-edit' })],
        }),
      })
    )
    expect(state.api.updateSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ enableAutoSave: true })
    )
    expect(state.api.flushSave).toHaveBeenCalledOnce()
  })
})
