import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import {
  WorkspaceWalConflictError,
  appendWorkspaceWalEntry,
  applyWorkspaceWalEntries,
  loadWorkspaceSnapshotCandidates,
  resetWorkspaceSnapshotStore,
  saveWorkspaceSnapshot,
} from '@/lib/persistence/workspaceSnapshotStore'
import type { WorkspaceSnapshot, WorkspaceWalEntry } from '@/types/persistence'
import { makeAppItem } from '../../fixtures/item'

function makeBaseSnapshot(walBaseSeq = 1, walCheckpointId = 'cp-1'): WorkspaceSnapshot {
  return {
    version: 2,
    updatedAt: 1000,
    walBaseSeq,
    walCheckpointId,
    editor: {
      schemes: [
        {
          id: 'scheme-1',
          name: 'Base',
          items: [
            makeAppItem({ internalId: 'i1', instanceId: 1001, x: 10, y: 20, z: 30 }),
            makeAppItem({ internalId: 'i2', instanceId: 1002, x: 40, y: 50, z: 60 }),
            makeAppItem({ internalId: 'i3', instanceId: 1003, x: 70, y: 80, z: 90 }),
          ],
          selectedItemIds: new Set(),
          groupOrigins: new Map(),
          lastModified: 1000,
        },
      ],
    },
    tab: {
      tabs: [{ id: 'tab-1', type: 'scheme', title: 'Base', schemeId: 'scheme-1' }],
      activeTabId: 'tab-1',
    },
  }
}

async function readStoreCount(dbName: string, version: number, storeName: string): Promise<number> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(dbName, version)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  try {
    return await new Promise<number>((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly')
      const req = tx.objectStore(storeName).count()
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
  } finally {
    db.close()
  }
}

describe('workspaceSnapshotStore WAL persistence, replay, conflicts & recovery', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory())
    resetWorkspaceSnapshotStore()
  })

  afterEach(() => {
    resetWorkspaceSnapshotStore()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('appends sequential WAL deltas, replays them on reload, and clears WAL on compaction', async () => {
    const base = makeBaseSnapshot(1, 'cp-1')
    await saveWorkspaceSnapshot(base)
    expect(await readStoreCount('building-momo-workspace', 2, 'wal')).toBe(0)

    const meta = {
      tabs: base.tab.tabs,
      activeTabId: 'tab-1',
      schemes: [{ id: 'scheme-1', name: 'Renamed', lastModified: 1000 }],
    }

    const entry2: WorkspaceWalEntry = {
      seq: 2,
      baseSeq: 1,
      baseCheckpointId: 'cp-1',
      updatedAt: 2000,
      meta,
      schemePatches: [
        {
          id: 'scheme-1',
          upserts: [
            makeAppItem({ internalId: 'i1', instanceId: 1001, x: 110, y: 220, z: 330 }),
            makeAppItem({ internalId: 'i4', instanceId: 1004, x: 5, y: 6, z: 7 }),
          ],
          removals: ['i2'],
          lastModified: 2000,
        },
      ],
      collectionViewStates: [{ id: 'scheme-1', collapsedCollectionIds: new Set(['folder-a']) }],
      selectionStates: [{ id: 'scheme-1', selectedItemIds: new Set(['i1', 'i4']) }],
    }

    const entry3: WorkspaceWalEntry = {
      seq: 3,
      baseSeq: 1,
      baseCheckpointId: 'cp-1',
      updatedAt: 3000,
      meta,
      schemePatches: [
        {
          id: 'scheme-1',
          upserts: [makeAppItem({ internalId: 'i1', instanceId: 1001, x: 999, y: 888, z: 777 })],
          removals: [],
          lastModified: 3000,
        },
      ],
    }

    await appendWorkspaceWalEntry(entry2)
    await appendWorkspaceWalEntry(entry3)
    expect(await readStoreCount('building-momo-workspace', 2, 'wal')).toBe(2)

    const candidates = await loadWorkspaceSnapshotCandidates()
    expect(candidates[0]!.source).toBe('primary')
    const restored = candidates[0]!.snapshot
    expect(restored.updatedAt).toBe(3000)

    const scheme = restored.editor.schemes[0]!
    expect(scheme.name).toBe('Renamed')
    expect(scheme.items.map((i) => i.internalId)).toEqual(['i1', 'i3', 'i4'])
    expect(scheme.items[0]).toMatchObject({ x: 999, y: 888, z: 777 })
    expect(scheme.collapsedCollectionIds).toEqual(new Set(['folder-a']))
    expect(scheme.selectedItemIds).toEqual(new Set(['i1', 'i4']))

    // 全量检查点原子写入新 latest、更新 wal-meta 并清空 wal。
    restored.walBaseSeq = 4
    restored.walCheckpointId = 'cp-2'
    restored.updatedAt = 4000
    await saveWorkspaceSnapshot(restored)
    expect(await readStoreCount('building-momo-workspace', 2, 'wal')).toBe(0)

    const afterCompaction = await loadWorkspaceSnapshotCandidates()
    expect(afterCompaction[0]!.snapshot.walBaseSeq).toBe(4)
    expect(afterCompaction[0]!.snapshot.walCheckpointId).toBe('cp-2')
    expect(afterCompaction[0]!.snapshot.editor.schemes[0]!.items[0]!.x).toBe(999)
  })

  it('rejects conflicting multi-window WAL appends with WorkspaceWalConflictError', async () => {
    const windowA = makeBaseSnapshot(1, 'cp-window-a')
    await saveWorkspaceSnapshot(windowA)

    // 另一窗口写入新检查点，替换 latest 与 wal-meta。
    const windowB = makeBaseSnapshot(1, 'cp-window-b')
    windowB.updatedAt = 2000
    await saveWorkspaceSnapshot(windowB)

    const meta = {
      tabs: windowA.tab.tabs,
      activeTabId: 'tab-1',
      schemes: [{ id: 'scheme-1', name: 'Window A' }],
    }

    // 窗口 A 用旧 checkpointId 追加 WAL 必须拒绝且不污染窗口 B 的数据。
    await expect(
      appendWorkspaceWalEntry({
        seq: 2,
        baseSeq: 1,
        baseCheckpointId: 'cp-window-a',
        updatedAt: 2500,
        meta,
      })
    ).rejects.toBeInstanceOf(WorkspaceWalConflictError)

    // 窗口 B 正常追加 seq=2 后，重复或跳号 seq 同样被拒绝。
    await appendWorkspaceWalEntry({
      seq: 2,
      baseSeq: 1,
      baseCheckpointId: 'cp-window-b',
      updatedAt: 2600,
      meta: { ...meta, schemes: [{ id: 'scheme-1', name: 'Window B v2' }] },
    })
    await expect(
      appendWorkspaceWalEntry({
        seq: 2,
        baseSeq: 1,
        baseCheckpointId: 'cp-window-b',
        updatedAt: 2700,
        meta,
      })
    ).rejects.toBeInstanceOf(WorkspaceWalConflictError)
    await expect(
      appendWorkspaceWalEntry({
        seq: 4,
        baseSeq: 1,
        baseCheckpointId: 'cp-window-b',
        updatedAt: 2800,
        meta,
      })
    ).rejects.toBeInstanceOf(WorkspaceWalConflictError)

    const loaded = await loadWorkspaceSnapshotCandidates()
    expect(loaded[0]!.snapshot.walCheckpointId).toBe('cp-window-b')
    expect(loaded[0]!.snapshot.editor.schemes[0]!.name).toBe('Window B v2')
  })

  it('replays out-of-order entries in seq order and ignores mismatched checkpointId/baseSeq', () => {
    const base = makeBaseSnapshot(5, 'cp-5')
    const meta = {
      tabs: base.tab.tabs,
      activeTabId: 'tab-1',
      schemes: [{ id: 'scheme-1', name: 'Base' }],
    }

    const entries: WorkspaceWalEntry[] = [
      {
        seq: 7,
        baseSeq: 5,
        baseCheckpointId: 'cp-5',
        updatedAt: 7000,
        meta,
        schemePatches: [
          {
            id: 'scheme-1',
            upserts: [makeAppItem({ internalId: 'i1', x: 700 })],
            removals: [],
          },
        ],
      },
      {
        seq: 6,
        baseSeq: 5,
        baseCheckpointId: 'cp-5',
        updatedAt: 6000,
        meta,
        schemePatches: [
          {
            id: 'scheme-1',
            upserts: [makeAppItem({ internalId: 'i1', x: 600 })],
            removals: [],
          },
        ],
      },
      {
        seq: 8,
        baseSeq: 5,
        baseCheckpointId: 'cp-other-window',
        updatedAt: 9999,
        meta: { ...meta, schemes: [{ id: 'scheme-1', name: 'Wrong Window' }] },
      },
      {
        seq: 5,
        baseSeq: 5,
        baseCheckpointId: 'cp-5',
        updatedAt: 9999,
        meta: { ...meta, schemes: [{ id: 'scheme-1', name: 'Old Seq' }] },
      },
    ]

    const result = applyWorkspaceWalEntries(base, entries)
    expect(result.editor.schemes[0]!.name).toBe('Base')
    expect(result.editor.schemes[0]!.items[0]!.x).toBe(700)
    expect(result.updatedAt).toBe(7000)
  })

  it('falls back to fallback snapshot without hanging when primary WAL replay throws on corrupt data', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const base = makeBaseSnapshot(1, 'cp-corrupt')
    await saveWorkspaceSnapshot(base)
    // 等待异步 fallback 镜像完成。
    await new Promise((resolve) => setTimeout(resolve, 20))

    // 直接向主库 wal 表注入一条损坏记录（schemePatches 携带畸形元素）。
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('building-momo-workspace', 2)
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('wal', 'readwrite')
        tx.objectStore('wal').put({
          seq: 2,
          baseSeq: 1,
          baseCheckpointId: 'cp-corrupt',
          updatedAt: 9000,
          meta: {
            tabs: base.tab.tabs,
            activeTabId: 'tab-1',
            schemes: [{ id: 'scheme-1', name: 'Corrupt' }],
          },
          schemePatches: [{ id: 'scheme-1', upserts: [null], removals: [] }],
        })
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
      })
    } finally {
      db.close()
    }

    const candidates = await loadWorkspaceSnapshotCandidates()
    expect(candidates).toHaveLength(1)
    expect(candidates[0]!.source).toBe('fallback')
    expect(candidates[0]!.snapshot.editor.schemes[0]!.items).toHaveLength(3)
    expect(warnSpy).toHaveBeenCalled()
  })

  it('upgrades an existing v1 primary database cleanly without losing latest snapshot', async () => {
    const v1Base = makeBaseSnapshot(0)
    delete v1Base.walBaseSeq
    delete v1Base.walCheckpointId

    const v1Db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('building-momo-workspace', 1)
      req.onupgradeneeded = () => {
        req.result.createObjectStore('snapshots')
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = v1Db.transaction('snapshots', 'readwrite')
        tx.objectStore('snapshots').put(v1Base, 'latest')
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
      })
    } finally {
      v1Db.close()
    }

    const loaded = await loadWorkspaceSnapshotCandidates()
    expect(loaded).toHaveLength(1)
    expect(loaded[0]!.source).toBe('primary')
    expect(loaded[0]!.snapshot.editor.schemes[0]!.items).toHaveLength(3)
    expect(await readStoreCount('building-momo-workspace', 2, 'wal')).toBe(0)
  })
})
