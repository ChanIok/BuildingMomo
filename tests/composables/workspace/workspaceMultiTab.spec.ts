import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, type EffectScope } from 'vue'
import { useEditorStore } from '@/stores/editorStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useTabStore } from '@/stores/tabStore'
import { useNotificationStore } from '@/stores/notificationStore'
import { useWorkspaceWorker } from '@/composables/workspace/useWorkspaceWorker'
import {
  isAutoSavePausedByOtherTab,
  requestWorkspaceAutoSaveTakeover,
} from '@/composables/workspace/workspaceTabState'
import { createSchemeHistoryOps } from '@/composables/fileOps/schemeHistory'
import {
  createWorkspaceTabLock,
  type WorkspaceTabLock,
  type WorkspaceTabLockOptions,
} from '@/lib/persistence/workspaceTabLock'
import type { WorkspaceSnapshot } from '@/types/persistence'
import type { WorkspaceWorkerApi } from '@/workers/workspace.worker'
import { makeAppItem } from '../../fixtures/item'
import { createFakeBroadcastHub, createFakeLockManager } from '../../fixtures/tabLock'

const state = vi.hoisted(() => ({
  disposers: [] as Array<() => void>,
  loadCandidates: vi.fn(),
  api: {
    initWorkspace: vi
      .fn<
        (snapshot: WorkspaceSnapshot, options?: { alreadyPersisted?: boolean }) => Promise<void>
      >()
      .mockResolvedValue(undefined),
    updateState: vi.fn<WorkspaceWorkerApi['updateState']>().mockResolvedValue({}),
    updateSettings: vi.fn().mockResolvedValue({}),
    revalidate: vi.fn<WorkspaceWorkerApi['revalidate']>().mockResolvedValue(null),
    flushSave: vi
      .fn<WorkspaceWorkerApi['flushSave']>()
      .mockResolvedValue({ ok: true, updatedAt: 9000 }),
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
    walBaseSeq: 1,
    walCheckpointId: `cp-${updatedAt}`,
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
  const createdLocks: WorkspaceTabLock[] = []

  function makeLock(options: WorkspaceTabLockOptions): WorkspaceTabLock {
    const lock = createWorkspaceTabLock(options)
    createdLocks.push(lock)
    return lock
  }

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
    state.api.flushSave.mockResolvedValue({ ok: true, updatedAt: 9000 })
  })

  afterEach(() => {
    while (createdLocks.length > 0) {
      createdLocks.pop()!.dispose()
    }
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

  it('preserves localStorage marker while paused, guards schemeHistory, reloads same-ID snapshot bumping sceneVersion, and skips spurious checkpoint', async () => {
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
    const tab1Lock = makeLock({
      tabId: 'tab-1',
      locks,
      createChannel: hub.createChannel,
      onBeforeYield: tab1BeforeYield,
      onYielded: tab1Yielded,
    })
    expect(await tab1Lock.tryAcquireInitial()).toBe('acquired')

    // Tab 2 按 App.vue 顺序：先协商锁（不弹窗），再 restore，再 startMonitoring，最后弹窗。
    const settingsStore = useSettingsStore()
    settingsStore.settings.enableAutoSave = true
    const editorStore = useEditorStore()
    const notificationStore = useNotificationStore()

    const tab2 = scope.run(() =>
      useWorkspaceWorker({
        tabLock: { tabId: 'tab-2', locks, createChannel: hub.createChannel },
      })
    )!

    expect(await tab2.acquireTabOwnership({ promptOnConflict: false })).toBe('conflict')
    expect(isAutoSavePausedByOtherTab.value).toBe(true)

    // 即使次标签页当前无任何方案且 restore 为空，也绝不能删掉主标签页的 has_unsaved_session。
    state.loadCandidates.mockResolvedValueOnce([])
    await tab2.restore()
    expect(localStorageMap.get('has_unsaved_session')).toBe('true')

    // 恢复 v1-initial 后启动监控并弹出确认框。
    await tab2.restore()
    expect(editorStore.schemes[0]!.name.value).toBe('v1-initial')
    await tab2.startMonitoring()
    expect(state.api.updateSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ enableAutoSave: false })
    )

    void tab2.promptConflictTakeover()
    expect(notificationStore.currentAlert?.category).toBe('workspace-multi-tab')
    notificationStore.cancelCurrentAlert()
    await nextTick()
    expect(isAutoSavePausedByOtherTab.value).toBe(true)

    // 暂停期间 OPFS schemeHistory 不执行落盘。
    const getRootDirHandle = vi.fn(() => null)
    const historyOps = createSchemeHistoryOps({
      editorStore,
      settingsStore,
      notification: { warning: vi.fn(), error: vi.fn() } as never,
      t: (key) => key,
      getRootDirHandle,
    })
    historyOps.markDirty('scheme-1', false, true)
    await historyOps.flushNow(true)
    expect(getRootDirHandle).not.toHaveBeenCalled()

    // 显式接管：Tab 1 刷盘并让出锁 -> Tab 2 未编辑且 IDB 有更新的同 ID 快照，
    // 自动重载 v2-from-tab1、递增 sceneVersion（驱动 3D 重建）、initWorkspace 带 alreadyPersisted: true。
    const sceneVersionBeforeReload = editorStore.sceneVersion
    state.api.flushSave.mockClear()

    const takenOver = await requestWorkspaceAutoSaveTakeover()
    expect(takenOver).toBe(true)
    expect(tab1BeforeYield).toHaveBeenCalledOnce()
    expect(tab1Yielded).toHaveBeenCalledOnce()
    expect(tab1Lock.getState()).toBe('paused')
    expect(isAutoSavePausedByOtherTab.value).toBe(false)
    expect(editorStore.schemes[0]!.name.value).toBe('v2-from-tab1')
    expect(editorStore.schemes[0]!.items.value[0]!.x).toBe(99)
    expect(editorStore.sceneVersion).toBeGreaterThan(sceneVersionBeforeReload)
    expect(state.api.initWorkspace).toHaveBeenLastCalledWith(
      expect.objectContaining({ updatedAt: 2000, walCheckpointId: 'cp-2000' }),
      { alreadyPersisted: true }
    )
    expect(state.api.flushSave).not.toHaveBeenCalled()
    expect(state.api.updateSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ enableAutoSave: true })
    )
  })

  it('checks overwrite BEFORE taking lock so cancelling leaves Tab 1 as active owner, and overwrites cleanly on confirm', async () => {
    const locks = createFakeLockManager()
    const hub = createFakeBroadcastHub()

    let storedSnapshot = buildSnapshot('v1-base', 1000, 0)
    state.loadCandidates.mockImplementation(async () => [
      { snapshot: storedSnapshot, source: 'primary' as const },
    ])

    const tab1BeforeYield = vi.fn()
    const tab1Lock = makeLock({
      tabId: 'tab-1',
      locks,
      createChannel: hub.createChannel,
      onBeforeYield: tab1BeforeYield,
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

    expect(await tab2.acquireTabOwnership({ promptOnConflict: false })).toBe('conflict')
    await tab2.restore()
    await tab2.startMonitoring()

    // Tab 1 写入更新快照（仍在运行且持有锁），Tab 2 在暂停态修改本地内容。
    storedSnapshot = buildSnapshot('v2-tab1-newer', 5000, 500)
    editorStore.renameScheme('scheme-1', 'tab2-local-edit')
    editorStore.triggerSceneUpdate()
    await nextTick()

    // 第一次点击接管并取消：在请求锁之前先弹窗，取消后 Tab 1 仍为 owner 且未被要求让锁。
    state.api.flushSave.mockClear()
    const cancelPromise = tab2.requestTakeover()
    await vi.waitFor(() =>
      expect(notificationStore.currentAlert?.title).toBe('notification.multiTab.overwriteTitle')
    )
    notificationStore.cancelCurrentAlert()
    expect(await cancelPromise).toBe(false)
    expect(tab1Lock.getState()).toBe('owner')
    expect(tab1BeforeYield).not.toHaveBeenCalled()
    expect(isAutoSavePausedByOtherTab.value).toBe(true)
    expect(state.api.flushSave).not.toHaveBeenCalled()

    // 第二次点击接管并确认覆盖：请求 Tab 1 让锁后以本页内容覆盖并立即刷盘。
    const confirmPromise = tab2.requestTakeover()
    await vi.waitFor(() =>
      expect(notificationStore.currentAlert?.title).toBe('notification.multiTab.overwriteTitle')
    )
    await notificationStore.confirmCurrentAlert()
    expect(await confirmPromise).toBe(true)
    expect(tab1BeforeYield).toHaveBeenCalledOnce()
    expect(tab1Lock.getState()).toBe('paused')
    expect(isAutoSavePausedByOtherTab.value).toBe(false)
    expect(editorStore.schemes[0]!.name.value).toBe('tab2-local-edit')
    expect(tabStore.tabs[0]!.title).toBe('tab2-local-edit')
    expect(state.api.flushSave).toHaveBeenCalledOnce()
    expect(state.api.updateSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ enableAutoSave: true })
    )
  })

  it('aborts takeover cleanly if ownership epoch is revoked during in-flight async finalization', async () => {
    const locks = createFakeLockManager()
    const hub = createFakeBroadcastHub()

    const storedSnapshot = buildSnapshot('v1-base', 1000, 0)
    state.loadCandidates.mockResolvedValue([
      { snapshot: storedSnapshot, source: 'primary' as const },
    ])

    const tab1Lock = makeLock({
      tabId: 'tab-1',
      locks,
      createChannel: hub.createChannel,
    })
    const tab3Lock = makeLock({
      tabId: 'tab-3',
      locks,
      createChannel: hub.createChannel,
    })
    await tab1Lock.tryAcquireInitial()

    const settingsStore = useSettingsStore()
    settingsStore.settings.enableAutoSave = true

    const tab2 = scope.run(() =>
      useWorkspaceWorker({
        tabLock: { tabId: 'tab-2', locks, createChannel: hub.createChannel },
      })
    )!

    expect(await tab2.acquireTabOwnership({ promptOnConflict: false })).toBe('conflict')
    await tab2.restore()
    await tab2.startMonitoring()

    // 在 Tab 2 执行 takeover 内的 initWorkspace 异步期间，Tab 3 抢占锁导致 Tab 2 epoch 失效。
    let resumeInit!: () => void
    state.api.initWorkspace.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resumeInit = resolve
        })
    )
    state.api.flushSave.mockClear()

    const tab2Takeover = tab2.requestTakeover()
    await vi.waitFor(() => expect(resumeInit).toBeTypeOf('function'))

    const tab3Takeover = tab3Lock.takeOver()
    expect(await tab3Takeover).toBe('acquired')
    expect(tab3Lock.getState()).toBe('owner')

    // 释放挂起的 initWorkspace：Tab 2 检测到 epoch 失效必须直接中止，不得恢复 owner 或写盘。
    resumeInit()
    expect(await tab2Takeover).toBe(false)
    expect(isAutoSavePausedByOtherTab.value).toBe(true)
    expect(state.api.flushSave).not.toHaveBeenCalled()
    expect(state.api.updateSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ enableAutoSave: false })
    )
  })

  it('reconciles IDB freshness when toggling enableAutoSave OFF -> ON after another tab wrote a newer snapshot', async () => {
    const locks = createFakeLockManager()
    const hub = createFakeBroadcastHub()

    let storedSnapshot = buildSnapshot('v1-old', 1000, 0)
    state.loadCandidates.mockImplementation(async () => [
      { snapshot: storedSnapshot, source: 'primary' as const },
    ])

    const settingsStore = useSettingsStore()
    settingsStore.settings.enableAutoSave = false
    const editorStore = useEditorStore()
    const notificationStore = useNotificationStore()

    const tab2 = scope.run(() =>
      useWorkspaceWorker({
        tabLock: { tabId: 'tab-2', locks, createChannel: hub.createChannel },
      })
    )!

    // Tab 2 启动时 AutoSave 为关，加载了旧状态并产生一次本地修改；此时另一标签页保存了更新的快照并已关闭。
    expect(await tab2.acquireTabOwnership({ promptOnConflict: false })).toBe('acquired')
    await tab2.restore()
    storedSnapshot = buildSnapshot('v2-other-tab', 6000, 300)
    editorStore.renameScheme('scheme-1', 'local-while-off')
    editorStore.triggerSceneUpdate()
    await nextTick()

    // 在设置中将 enableAutoSave 从 false 切到 true：因存在离线期间本地编辑且 IDB 更新，必须弹覆盖确认而非静默覆盖。
    settingsStore.settings.enableAutoSave = true
    await vi.waitFor(() =>
      expect(notificationStore.currentAlert?.title).toBe('notification.multiTab.overwriteTitle')
    )
    notificationStore.cancelCurrentAlert()
    await vi.waitFor(() => expect(isAutoSavePausedByOtherTab.value).toBe(true))
    expect(editorStore.schemes[0]!.name.value).toBe('local-while-off')
  })
})
