import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { expose } from 'comlink'
import type { WorkspaceWorkerApi } from '@/workers/workspace.worker'
import type { WorkspaceSnapshot } from '@/types/persistence'
import {
  WorkspaceWalConflictError,
  appendWorkspaceWalEntry,
  saveWorkspaceSnapshot,
} from '@/lib/persistence/workspaceSnapshotStore'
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

function createSnapshot(): WorkspaceSnapshot {
  return {
    version: 2,
    updatedAt: 0,
    editor: {
      schemes: [
        {
          id: 'scheme-1',
          name: 'Scheme 1',
          items: [
            makeAppItem({ internalId: 'a', instanceId: 1001, x: 0, y: 0, z: 0 }),
            makeAppItem({ internalId: 'b', instanceId: 1002, x: 100, y: 0, z: 0 }),
            makeAppItem({ internalId: 'c', instanceId: 1003, x: 200, y: 0, z: 0 }),
          ],
          selectedItemIds: new Set(),
          groupOrigins: new Map(),
          lastModified: 10,
        },
      ],
    },
    tab: {
      tabs: [{ id: 'tab-1', type: 'scheme', title: 'Scheme 1', schemeId: 'scheme-1' }],
      activeTabId: 'tab-1',
    },
  }
}

async function flushMicrotasks(turns = 4) {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve()
  }
}

describe('workspace.worker incremental patches, validation & WAL checkpointing', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('postMessage', vi.fn())
    vi.clearAllMocks()
  })

  afterEach(() => {
    api.updateSettings({ enableAutoSave: false })
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('writes base checkpoint once, appends coalesced WAL deltas with scheme-order duplicate parity, and compacts at 30s', async () => {
    const snapshot = createSnapshot()
    const meta = {
      tabs: snapshot.tab.tabs,
      activeTabId: 'tab-1',
      schemes: [{ id: 'scheme-1', name: 'Scheme 1', lastModified: 10 }],
    }

    await api.initWorkspace(snapshot)
    api.updateSettings({
      enableAutoSave: true,
      enableDuplicateDetection: true,
      enableLimitDetection: true,
    })

    // 首次自动保存写入基础检查点（携带 walBaseSeq 与 walCheckpointId）。
    await vi.advanceTimersByTimeAsync(2000)
    expect(saveWorkspaceSnapshot).toHaveBeenCalledTimes(1)
    expect(appendWorkspaceWalEntry).not.toHaveBeenCalled()
    const savedBase = vi.mocked(saveWorkspaceSnapshot).mock.calls[0]![0]
    const baseSeq = savedBase.walBaseSeq!
    const baseCheckpointId = savedBase.walCheckpointId!
    expect(baseSeq).toBeGreaterThan(0)
    expect(baseCheckpointId.length).toBeGreaterThan(0)

    // 2 秒防抖窗口内连续两次增量补丁：合并为 1 条 WAL 记录，且 duplicateGroups 顺序严格与方案数组一致（['a', 'b']）。
    const movedOnce = makeAppItem({ internalId: 'a', instanceId: 1001, x: 50, y: 0, z: 0 })
    const movedToDup = makeAppItem({ internalId: 'a', instanceId: 1001, x: 100, y: 0, z: 0 })

    const res1 = await api.updateState({
      meta,
      schemePatches: [{ id: 'scheme-1', upserts: [movedOnce], removals: [], lastModified: 100 }],
    })
    expect(res1.validation?.duplicateGroups).toEqual([])

    const res2 = await api.updateState({
      meta,
      schemePatches: [
        { id: 'scheme-1', upserts: [movedToDup], removals: ['c'], lastModified: 200 },
      ],
    })
    expect(res2.validation?.duplicateGroups).toEqual([['a', 'b']])
    expect(snapshot.editor.schemes[0]!.items.map((item) => item.internalId)).toEqual(['a', 'b'])

    await vi.advanceTimersByTimeAsync(2000)
    expect(saveWorkspaceSnapshot).toHaveBeenCalledTimes(1)
    expect(appendWorkspaceWalEntry).toHaveBeenCalledTimes(1)

    const walEntry = vi.mocked(appendWorkspaceWalEntry).mock.calls[0]![0]
    expect(walEntry.baseSeq).toBe(baseSeq)
    expect(walEntry.baseCheckpointId).toBe(baseCheckpointId)
    expect(walEntry.seq).toBe(baseSeq + 1)
    expect(walEntry.schemePatches).toHaveLength(1)
    expect(walEntry.schemePatches![0]!.upserts).toEqual([movedToDup])
    expect(walEntry.schemePatches![0]!.removals).toEqual(['c'])

    // 30 秒周期检查点自动压实为全量 latest，并分配新的 walCheckpointId 与递增 walBaseSeq。
    await vi.advanceTimersByTimeAsync(30_000)
    expect(saveWorkspaceSnapshot).toHaveBeenCalledTimes(2)
    const compacted = vi.mocked(saveWorkspaceSnapshot).mock.calls[1]![0]
    expect(compacted.walBaseSeq).toBeGreaterThan(walEntry.seq)
    expect(compacted.walCheckpointId).not.toBe(baseCheckpointId)
  })

  it('preserves mutations arriving while a full checkpoint write is in flight', async () => {
    const snapshot = createSnapshot()
    const meta = {
      tabs: snapshot.tab.tabs,
      activeTabId: 'tab-1',
      schemes: [{ id: 'scheme-1', name: 'Scheme 1', lastModified: 10 }],
    }

    let resolveCheckpoint!: () => void
    const checkpointStarted = new Promise<void>((resolve) => {
      vi.mocked(saveWorkspaceSnapshot).mockImplementationOnce(async () => {
        resolve()
        await new Promise<void>((done) => {
          resolveCheckpoint = done
        })
      })
    })

    await api.initWorkspace(snapshot)
    api.updateSettings({
      enableAutoSave: true,
      enableDuplicateDetection: false,
      enableLimitDetection: false,
    })

    // 触发首次全量检查点并在写盘过程中挂起。
    vi.advanceTimersByTime(2000)
    await checkpointStarted
    expect(saveWorkspaceSnapshot).toHaveBeenCalledTimes(1)
    const checkpointId = vi.mocked(saveWorkspaceSnapshot).mock.calls[0]![0].walCheckpointId!
    const baseSeq = vi.mocked(saveWorkspaceSnapshot).mock.calls[0]![0].walBaseSeq!

    // 检查点尚未落盘时，新编辑到达：必须进入 pendingWal 并在检查点完成后落盘，不得丢失。
    const midFlightItem = makeAppItem({ internalId: 'a', instanceId: 1001, x: 777, y: 0, z: 0 })
    await api.updateState({
      meta,
      schemePatches: [
        { id: 'scheme-1', upserts: [midFlightItem], removals: [], lastModified: 300 },
      ],
      immediate: true,
    })

    // 检查点尚未完成前不得并发触发第二笔写盘。
    expect(appendWorkspaceWalEntry).not.toHaveBeenCalled()

    // 释放检查点：序列化队列立刻续写包含 midFlightItem 的 WAL 记录。
    resolveCheckpoint()
    await flushMicrotasks()

    expect(appendWorkspaceWalEntry).toHaveBeenCalledTimes(1)
    const followUpWal = vi.mocked(appendWorkspaceWalEntry).mock.calls[0]![0]
    expect(followUpWal.baseCheckpointId).toBe(checkpointId)
    expect(followUpWal.baseSeq).toBe(baseSeq)
    expect(followUpWal.seq).toBe(baseSeq + 1)
    expect(followUpWal.schemePatches![0]!.upserts).toEqual([midFlightItem])
  })

  it('restores needsFullCheckpoint when an in-flight checkpoint rejects so follow-up saves do not lose data', async () => {
    const snapshot = createSnapshot()
    const meta = {
      tabs: snapshot.tab.tabs,
      activeTabId: 'tab-1',
      schemes: [{ id: 'scheme-1', name: 'Scheme 1', lastModified: 10 }],
    }

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      vi.mocked(saveWorkspaceSnapshot).mockRejectedValueOnce(new Error('Disk temporarily busy'))
      await api.initWorkspace(snapshot)
      api.updateSettings({ enableAutoSave: true })

      await vi.advanceTimersByTimeAsync(2000)
      expect(saveWorkspaceSnapshot).toHaveBeenCalledTimes(1)
      expect(appendWorkspaceWalEntry).not.toHaveBeenCalled()

      // 首次检查点失败后，后续轻量更新必须重新走全量检查点而非写无基线的 WAL。
      await api.updateState({
        meta,
        selectionStates: [{ id: 'scheme-1', selectedItemIds: new Set(['a']) }],
        immediate: true,
      })
      await flushMicrotasks()

      expect(appendWorkspaceWalEntry).not.toHaveBeenCalled()
      expect(saveWorkspaceSnapshot).toHaveBeenCalledTimes(2)
    } finally {
      errSpy.mockRestore()
    }
  })

  it('compacts to a full checkpoint when WAL entry count reaches 64 or full schemeData arrives', async () => {
    const snapshot = createSnapshot()
    const meta = {
      tabs: snapshot.tab.tabs,
      activeTabId: 'tab-1',
      schemes: [{ id: 'scheme-1', name: 'Scheme 1', lastModified: 10 }],
    }

    await api.initWorkspace(snapshot)
    api.updateSettings({
      enableAutoSave: true,
      enableDuplicateDetection: false,
      enableLimitDetection: false,
    })

    // 基础检查点
    await vi.advanceTimersByTimeAsync(2000)
    expect(saveWorkspaceSnapshot).toHaveBeenCalledTimes(1)

    // 连续触发 65 次独立 immediate WAL 写入：前 64 次走 WAL，第 65 次达到阈值压实为全量检查点。
    for (let i = 1; i <= 65; i++) {
      await api.updateState({
        meta,
        schemePatches: [
          {
            id: 'scheme-1',
            upserts: [makeAppItem({ internalId: 'a', instanceId: 1001, x: i, y: 0, z: 0 })],
            removals: [],
            lastModified: 100 + i,
          },
        ],
        immediate: true,
      })
      await flushMicrotasks()
    }

    expect(appendWorkspaceWalEntry).toHaveBeenCalledTimes(64)
    expect(saveWorkspaceSnapshot).toHaveBeenCalledTimes(2)

    // 收到全量 schemeData 时直接走全量检查点而非 WAL。
    await api.updateState({
      meta,
      schemeData: [
        {
          id: 'scheme-1',
          items: snapshot.editor.schemes[0]!.items,
          selectedItemIds: new Set(),
          groupOrigins: new Map(),
        },
      ],
      immediate: true,
    })
    await flushMicrotasks()
    expect(saveWorkspaceSnapshot).toHaveBeenCalledTimes(3)
    expect(appendWorkspaceWalEntry).toHaveBeenCalledTimes(64)
  })

  it('escalates to a full checkpoint with a fresh checkpointId on multi-window WAL conflict', async () => {
    const snapshot = createSnapshot()
    const meta = {
      tabs: snapshot.tab.tabs,
      activeTabId: 'tab-1',
      schemes: [{ id: 'scheme-1', name: 'Scheme 1', lastModified: 10 }],
    }

    await api.initWorkspace(snapshot)
    api.updateSettings({ enableAutoSave: true })
    await vi.advanceTimersByTimeAsync(2000)
    expect(saveWorkspaceSnapshot).toHaveBeenCalledTimes(1)
    const firstCheckpointId = vi.mocked(saveWorkspaceSnapshot).mock.calls[0]![0].walCheckpointId!

    vi.mocked(appendWorkspaceWalEntry).mockRejectedValueOnce(
      new WorkspaceWalConflictError('Another window updated checkpoint')
    )
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await api.updateState({
        meta,
        selectionStates: [{ id: 'scheme-1', selectedItemIds: new Set(['a']) }],
        immediate: true,
      })
      await flushMicrotasks()

      expect(appendWorkspaceWalEntry).toHaveBeenCalledTimes(1)
      expect(saveWorkspaceSnapshot).toHaveBeenCalledTimes(2)
      expect(vi.mocked(saveWorkspaceSnapshot).mock.calls[1]![0].walCheckpointId).not.toBe(
        firstCheckpointId
      )
    } finally {
      errSpy.mockRestore()
    }
  })
})
