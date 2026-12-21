/**
 * 工作台快照 IndexedDB 持久化。
 *
 * 设计目标：降低硬断电 / 库级损坏导致「整桌快照全丢」的风险，同时避免超大方案每次小改动重写 20-40 MB 全量快照。
 *
 * - 主库（building-momo-workspace，v2）：
 *   - `snapshots` 表：单 key `latest`（全量检查点，携带 `walBaseSeq`）。
 *   - `wal` 表：`keyPath: 'seq'`，存放轻量增量日志条（`schemePatches` / `selectionStates` / `collectionViewStates` / `meta`）。
 *   - 全量检查点在同一 IDB 事务内原子覆写 `latest` 并清空旧 `wal`；恢复时顺序回放所有匹配当前 `walBaseSeq` 的新 WAL 记录。
 * - 冷备份库（building-momo-workspace-fallback）：单 key `latest`，主库全量检查点成功后异步镜像；
 *   与主库分属不同 IDB 文件，主库整库被 Chromium 删除时备份库通常仍可读取。
 *   fallback 仅作兜底，写入节流为最多每 30 秒一次；镜像时使用 durability: 'strict'。
 * - 主库使用浏览器默认 durability，避免频繁 autosave 的性能开销。
 *
 * 读写可在主线程（restore）与 Worker（autosave）中调用；IDB 按 origin + 库名隔离。
 */
import type { AppItem } from '@/types/editor'
import type {
  HomeSchemeSnapshot,
  WorkspaceSchemePatch,
  WorkspaceSnapshot,
  WorkspaceWalEntry,
  WorkspaceWalMeta,
} from '@/types/persistence'

/** 主库 */
const PRIMARY_DB = 'building-momo-workspace'
const PRIMARY_DB_VERSION = 2
/** 冷备份库：与监控历史等其它 IDB 库隔离 */
const FALLBACK_DB = 'building-momo-workspace-fallback'
const FALLBACK_DB_VERSION = 1
const STORE_NAME = 'snapshots'
const WAL_STORE_NAME = 'wal'
const KEY_LATEST = 'latest'
const KEY_WAL_META = 'wal-meta'

/** fallback 镜像最小间隔（毫秒）；主库仍每次全量检查点都写 */
const FALLBACK_MIN_INTERVAL_MS = 30_000

/** 旧版 idb-keyval 默认库，仅用于读取迁移；新写入不再使用 */
const LEGACY_DB = 'keyval-store'
const LEGACY_STORE = 'keyval'
const LEGACY_KEY = 'workspace_snapshot'

export type WorkspaceSnapshotSource = 'primary' | 'fallback' | 'legacy'

export interface LoadedWorkspaceSnapshot {
  snapshot: WorkspaceSnapshot
  source: WorkspaceSnapshotSource
}

export class WorkspaceWalConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorkspaceWalConflictError'
  }
}

let primaryDbPromise: Promise<IDBDatabase> | null = null
let fallbackDbPromise: Promise<IDBDatabase> | null = null
let activeIndexedDb: IDBFactory | undefined
/** 上次成功写入 fallback 库的时间；0 表示本会话尚未写过 */
let lastFallbackSavedAt = 0

/** 仅用于测试重置模块级连接缓存。 */
export function resetWorkspaceSnapshotStore() {
  primaryDbPromise = null
  fallbackDbPromise = null
  lastFallbackSavedAt = 0
  activeIndexedDb = globalThis.indexedDB
}

function ensureDbCache() {
  if (activeIndexedDb !== globalThis.indexedDB) {
    resetWorkspaceSnapshotStore()
  }
}

function openDatabase(dbName: string, version: number, includeWal: boolean): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName, version)
    request.onerror = () =>
      reject(request.error ?? new Error(`Failed to open IndexedDB: ${dbName}`))
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME)
      }
      if (includeWal && !db.objectStoreNames.contains(WAL_STORE_NAME)) {
        db.createObjectStore(WAL_STORE_NAME, { keyPath: 'seq' })
      }
    }
    request.onsuccess = () => {
      const db = request.result
      db.onversionchange = () => {
        db.close()
        if (dbName === PRIMARY_DB) primaryDbPromise = null
        if (dbName === FALLBACK_DB) fallbackDbPromise = null
      }
      resolve(db)
    }
  })
}

function getPrimaryDb(): Promise<IDBDatabase> {
  ensureDbCache()
  if (!primaryDbPromise) {
    primaryDbPromise = openDatabase(PRIMARY_DB, PRIMARY_DB_VERSION, true)
  }
  return primaryDbPromise
}

function getFallbackDb(): Promise<IDBDatabase> {
  ensureDbCache()
  if (!fallbackDbPromise) {
    fallbackDbPromise = openDatabase(FALLBACK_DB, FALLBACK_DB_VERSION, false)
  }
  return fallbackDbPromise
}

function getValue<T>(db: IDBDatabase, storeName: string, key: string): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly')
    const request = tx.objectStore(storeName).get(key)
    request.onsuccess = () => resolve(request.result as T | undefined)
    request.onerror = () => reject(request.error ?? new Error(`Failed to read ${key}`))
  })
}

function putValue(
  db: IDBDatabase,
  storeName: string,
  key: string,
  value: unknown,
  durability?: IDBTransactionDurability
): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = durability
      ? db.transaction(storeName, 'readwrite', { durability })
      : db.transaction(storeName, 'readwrite')
    tx.objectStore(storeName).put(value, key)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error(`Failed to write ${key}`))
    tx.onabort = () => reject(tx.error ?? new Error(`Failed to write ${key}`))
  })
}

/**
 * 原地应用增量家具补丁（先保序压实删除项，再按索引更新或尾部追加），并同步维护 id -> index 映射。
 */
export function applySchemePatchToItems(
  items: AppItem[],
  indexMap: Map<string, number>,
  patch: WorkspaceSchemePatch
): void {
  if (!Array.isArray(patch.removals) || !Array.isArray(patch.upserts)) {
    throw new Error(`Invalid WAL scheme patch for scheme ${patch.id}`)
  }

  if (patch.removals.length > 0) {
    const removalSet = new Set(patch.removals)
    let write = 0
    for (let read = 0, len = items.length; read < len; read++) {
      const existing = items[read]
      if (!existing || typeof existing.internalId !== 'string') {
        throw new Error(`Corrupt item in scheme ${patch.id} at index ${read}`)
      }
      if (removalSet.has(existing.internalId)) {
        indexMap.delete(existing.internalId)
        continue
      }
      if (write !== read) {
        items[write] = existing
        indexMap.set(existing.internalId, write)
      }
      write++
    }
    items.length = write
  }

  for (let i = 0, len = patch.upserts.length; i < len; i++) {
    const nextItem = patch.upserts[i]
    if (!nextItem || typeof nextItem.internalId !== 'string') {
      throw new Error(`Corrupt WAL upsert item in scheme ${patch.id} at index ${i}`)
    }
    const idx = indexMap.get(nextItem.internalId)
    if (idx !== undefined && items[idx]?.internalId === nextItem.internalId) {
      items[idx] = nextItem
    } else {
      indexMap.set(nextItem.internalId, items.length)
      items.push(nextItem)
    }
  }
}

/**
 * 将 WAL 增量日志按 seq 顺序回放到 base snapshot 之上。
 * 仅回放匹配当前 `walCheckpointId`（旧快照兼容无 checkpointId）且 `baseSeq === (snapshot.walBaseSeq ?? 0)`、`seq > baseSeq` 的记录。
 */
export function applyWorkspaceWalEntries(
  baseSnapshot: WorkspaceSnapshot,
  entries: readonly WorkspaceWalEntry[]
): WorkspaceSnapshot {
  if (
    !baseSnapshot ||
    typeof baseSnapshot !== 'object' ||
    !Array.isArray(baseSnapshot.editor?.schemes) ||
    !baseSnapshot.tab
  ) {
    return baseSnapshot
  }

  const baseSeq =
    typeof baseSnapshot.walBaseSeq === 'number' && Number.isFinite(baseSnapshot.walBaseSeq)
      ? baseSnapshot.walBaseSeq
      : 0
  const baseCheckpointId =
    typeof baseSnapshot.walCheckpointId === 'string' && baseSnapshot.walCheckpointId.length > 0
      ? baseSnapshot.walCheckpointId
      : null

  const applicable = entries
    .filter((entry): entry is WorkspaceWalEntry => {
      if (!entry || typeof entry !== 'object') return false
      if (typeof entry.seq !== 'number' || !Number.isFinite(entry.seq)) return false
      if (entry.baseSeq !== baseSeq || entry.seq <= baseSeq) return false
      if (baseCheckpointId !== null) {
        return entry.baseCheckpointId === baseCheckpointId
      }
      return entry.baseCheckpointId === undefined
    })
    .sort((a, b) => a.seq - b.seq)

  if (applicable.length === 0) return baseSnapshot

  const schemeById = new Map<string, HomeSchemeSnapshot>()
  for (const scheme of baseSnapshot.editor.schemes) {
    if (scheme && typeof scheme.id === 'string') {
      schemeById.set(scheme.id, scheme)
    }
  }

  const itemIndexMaps = new Map<string, Map<string, number>>()
  const getItemIndexMap = (scheme: HomeSchemeSnapshot): Map<string, number> => {
    let map = itemIndexMaps.get(scheme.id)
    if (!map) {
      map = new Map<string, number>()
      for (let i = 0, len = scheme.items.length; i < len; i++) {
        const item = scheme.items[i]
        if (!item || typeof item.internalId !== 'string') {
          throw new Error(`Corrupt item in scheme ${scheme.id} at index ${i}`)
        }
        map.set(item.internalId, i)
      }
      itemIndexMaps.set(scheme.id, map)
    }
    return map
  }

  for (const entry of applicable) {
    if (entry.meta !== undefined) {
      if (!entry.meta || !Array.isArray(entry.meta.tabs) || !Array.isArray(entry.meta.schemes)) {
        throw new Error(`Corrupt WAL meta in entry ${entry.seq}`)
      }

      baseSnapshot.tab.tabs = entry.meta.tabs
      baseSnapshot.tab.activeTabId = entry.meta.activeTabId

      const nextSchemes: HomeSchemeSnapshot[] = []
      const nextById = new Map<string, HomeSchemeSnapshot>()
      for (const metaScheme of entry.meta.schemes) {
        if (!metaScheme || typeof metaScheme.id !== 'string') {
          throw new Error(`Corrupt WAL scheme meta in entry ${entry.seq}`)
        }
        const existing = schemeById.get(metaScheme.id)
        if (existing) {
          existing.name = metaScheme.name
          existing.filePath = metaScheme.filePath
          existing.lastModified = metaScheme.lastModified
          existing.source = metaScheme.source
          existing.cloudRoomCode = metaScheme.cloudRoomCode
          nextSchemes.push(existing)
          nextById.set(existing.id, existing)
        } else {
          const created: HomeSchemeSnapshot = {
            ...metaScheme,
            items: [],
            selectedItemIds: new Set(),
            currentViewConfig: undefined,
            viewState: undefined,
            groupOrigins: new Map(),
          }
          nextSchemes.push(created)
          nextById.set(created.id, created)
        }
      }

      baseSnapshot.editor.schemes = nextSchemes
      schemeById.clear()
      for (const [id, scheme] of nextById) schemeById.set(id, scheme)
      for (const id of itemIndexMaps.keys()) {
        if (!schemeById.has(id)) itemIndexMaps.delete(id)
      }
    }

    if (entry.schemePatches !== undefined && !Array.isArray(entry.schemePatches)) {
      throw new Error(`Corrupt WAL schemePatches in entry ${entry.seq}`)
    }
    for (const patch of entry.schemePatches ?? []) {
      const target = schemeById.get(patch.id)
      if (!target) continue
      if (!Array.isArray(target.items)) {
        throw new Error(`Corrupt items array in scheme ${patch.id}`)
      }
      applySchemePatchToItems(target.items, getItemIndexMap(target), patch)
      target.lastModified = patch.lastModified ?? entry.updatedAt
    }

    if (entry.collectionViewStates !== undefined && !Array.isArray(entry.collectionViewStates)) {
      throw new Error(`Corrupt WAL collectionViewStates in entry ${entry.seq}`)
    }
    for (const state of entry.collectionViewStates ?? []) {
      const target = schemeById.get(state.id)
      if (target) target.collapsedCollectionIds = state.collapsedCollectionIds
    }

    if (entry.selectionStates !== undefined && !Array.isArray(entry.selectionStates)) {
      throw new Error(`Corrupt WAL selectionStates in entry ${entry.seq}`)
    }
    for (const state of entry.selectionStates ?? []) {
      const target = schemeById.get(state.id)
      if (target) {
        target.selectedItemIds =
          state.selectedItemIds instanceof Set
            ? state.selectedItemIds
            : new Set(state.selectedItemIds)
      }
    }

    if (typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt)) {
      const currentUpdatedAt =
        typeof baseSnapshot.updatedAt === 'number' && Number.isFinite(baseSnapshot.updatedAt)
          ? baseSnapshot.updatedAt
          : -Infinity
      if (entry.updatedAt > currentUpdatedAt) {
        baseSnapshot.updatedAt = entry.updatedAt
      }
    }
  }

  return baseSnapshot
}

async function readPrimaryRaw(
  db: IDBDatabase
): Promise<{ latest: WorkspaceSnapshot | undefined; walEntries: WorkspaceWalEntry[] }> {
  const hasWal = db.objectStoreNames.contains(WAL_STORE_NAME)
  if (!hasWal) {
    const latest = await getValue<WorkspaceSnapshot>(db, STORE_NAME, KEY_LATEST)
    return { latest, walEntries: [] }
  }

  return await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_NAME, WAL_STORE_NAME], 'readonly')
    let latest: WorkspaceSnapshot | undefined
    let walEntries: WorkspaceWalEntry[] = []

    const baseReq = tx.objectStore(STORE_NAME).get(KEY_LATEST)
    baseReq.onsuccess = () => {
      latest = baseReq.result as WorkspaceSnapshot | undefined
    }

    const walReq = tx.objectStore(WAL_STORE_NAME).getAll()
    walReq.onsuccess = () => {
      walEntries = (walReq.result as WorkspaceWalEntry[]) ?? []
    }

    tx.oncomplete = () => resolve({ latest, walEntries })
    tx.onerror = () => reject(tx.error ?? new Error('Failed to load primary snapshot + WAL'))
    tx.onabort = () => reject(tx.error ?? new Error('Failed to load primary snapshot + WAL'))
  })
}

async function loadFromPrimary(): Promise<WorkspaceSnapshot | undefined> {
  try {
    const db = await getPrimaryDb()
    const { latest, walEntries } = await readPrimaryRaw(db)
    if (!latest) return undefined
    return walEntries.length > 0 ? applyWorkspaceWalEntries(latest, walEntries) : latest
  } catch (error) {
    console.warn('[WorkspaceSnapshot] Primary load failed:', error)
    return undefined
  }
}

async function loadFromFallback(): Promise<WorkspaceSnapshot | undefined> {
  try {
    const db = await getFallbackDb()
    return await getValue<WorkspaceSnapshot>(db, STORE_NAME, KEY_LATEST)
  } catch (error) {
    console.warn('[WorkspaceSnapshot] Fallback load failed:', error)
    return undefined
  }
}

/** 兼容旧版 keyval-store 中的 workspace_snapshot 单 key */
async function loadLegacy(): Promise<WorkspaceSnapshot | undefined> {
  try {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(LEGACY_DB)
      request.onerror = () =>
        reject(request.error ?? new Error(`Failed to open legacy IndexedDB: ${LEGACY_DB}`))
      request.onsuccess = () => resolve(request.result)
    })

    if (!db.objectStoreNames.contains(LEGACY_STORE)) {
      return undefined
    }

    return await getValue<WorkspaceSnapshot>(db, LEGACY_STORE, LEGACY_KEY)
  } catch {
    return undefined
  }
}

async function mirrorToFallback(snapshot: WorkspaceSnapshot): Promise<void> {
  const db = await getFallbackDb()
  await putValue(db, STORE_NAME, KEY_LATEST, snapshot, 'strict')
}

async function maybeMirrorToFallback(snapshot: WorkspaceSnapshot): Promise<void> {
  const now = Date.now()
  if (lastFallbackSavedAt > 0 && now - lastFallbackSavedAt < FALLBACK_MIN_INTERVAL_MS) {
    return
  }

  await mirrorToFallback(snapshot)
  lastFallbackSavedAt = now
}

/**
 * 在同一事务内校验 `wal-meta` 检查点身份与连续序号后，以 `add` 追加一条轻量 WAL 增量记录。
 * 若检测到多窗口并发覆写或检查点失配，抛出 `WorkspaceWalConflictError` 供调用方升级为全量检查点。
 */
export async function appendWorkspaceWalEntry(entry: WorkspaceWalEntry): Promise<void> {
  const db = await getPrimaryDb()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_NAME, WAL_STORE_NAME], 'readwrite')
    const snapshotStore = tx.objectStore(STORE_NAME)
    const walStore = tx.objectStore(WAL_STORE_NAME)
    let conflictError: WorkspaceWalConflictError | null = null

    const metaReq = snapshotStore.get(KEY_WAL_META)
    metaReq.onsuccess = () => {
      const meta = metaReq.result as WorkspaceWalMeta | undefined
      const expectedCheckpoint = entry.baseCheckpointId
      if (
        !expectedCheckpoint ||
        !meta ||
        meta.checkpointId !== expectedCheckpoint ||
        meta.baseSeq !== entry.baseSeq ||
        meta.lastSeq + 1 !== entry.seq
      ) {
        conflictError = new WorkspaceWalConflictError(
          `WAL checkpoint conflict (expected ${expectedCheckpoint ?? 'none'}@${entry.baseSeq}->${entry.seq}, actual ${meta?.checkpointId ?? 'none'}@${meta?.baseSeq ?? 'none'}->${meta?.lastSeq ?? 'none'})`
        )
        tx.abort()
        return
      }

      const nextMeta: WorkspaceWalMeta = {
        checkpointId: meta.checkpointId,
        baseSeq: meta.baseSeq,
        lastSeq: entry.seq,
      }
      snapshotStore.put(nextMeta, KEY_WAL_META)
      walStore.add(entry)
    }

    tx.oncomplete = () => resolve()
    tx.onerror = () =>
      reject(conflictError ?? tx.error ?? new Error(`Failed to append WAL entry ${entry.seq}`))
    tx.onabort = () =>
      reject(conflictError ?? tx.error ?? new Error(`Failed to append WAL entry ${entry.seq}`))
  })
}

/**
 * 保存全量工作台快照（检查点）。
 *
 * 写入顺序：主库在同一事务内原子写入 latest、更新 wal-meta 并清空旧 wal → 异步镜像 fallback（strict，最多每 30 秒一次）。
 */
export async function saveWorkspaceSnapshot(snapshot: WorkspaceSnapshot): Promise<void> {
  const db = await getPrimaryDb()
  const hasWal = db.objectStoreNames.contains(WAL_STORE_NAME)
  const baseSeq =
    typeof snapshot.walBaseSeq === 'number' && Number.isFinite(snapshot.walBaseSeq)
      ? snapshot.walBaseSeq
      : 0
  const walMeta: WorkspaceWalMeta | null = snapshot.walCheckpointId
    ? { checkpointId: snapshot.walCheckpointId, baseSeq, lastSeq: baseSeq }
    : null

  if (hasWal) {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_NAME, WAL_STORE_NAME], 'readwrite')
      const snapshotStore = tx.objectStore(STORE_NAME)
      snapshotStore.put(snapshot, KEY_LATEST)
      if (walMeta) {
        snapshotStore.put(walMeta, KEY_WAL_META)
      } else {
        snapshotStore.delete(KEY_WAL_META)
      }
      tx.objectStore(WAL_STORE_NAME).clear()
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error ?? new Error(`Failed to write ${KEY_LATEST}`))
      tx.onabort = () => reject(tx.error ?? new Error(`Failed to write ${KEY_LATEST}`))
    })
  } else {
    await putValue(db, STORE_NAME, KEY_LATEST, snapshot)
  }

  // 不阻塞 autosave 主路径；fallback 失败不影响本次主库写入结果
  void maybeMirrorToFallback(snapshot).catch((error) => {
    console.warn('[WorkspaceSnapshot] Fallback mirror failed:', error)
  })
}

/**
 * 按 updatedAt 降序加载所有可读的工作台快照候选（主库、fallback 库、legacy 单 key）。
 * 调用方可在最新候选校验或水合失败时依次回退到下一份候选。
 */
export async function loadWorkspaceSnapshotCandidates(): Promise<LoadedWorkspaceSnapshot[]> {
  const [primary, fallback, legacy] = await Promise.all([
    loadFromPrimary(),
    loadFromFallback(),
    loadLegacy(),
  ])

  const candidates: LoadedWorkspaceSnapshot[] = []
  if (primary) candidates.push({ snapshot: primary, source: 'primary' })
  if (fallback) candidates.push({ snapshot: fallback, source: 'fallback' })
  if (legacy) candidates.push({ snapshot: legacy, source: 'legacy' })

  const getUpdatedAt = (snapshot: WorkspaceSnapshot): number => {
    const value = snapshot?.updatedAt
    return typeof value === 'number' && Number.isFinite(value) ? value : -Infinity
  }

  candidates.sort((a, b) => getUpdatedAt(b.snapshot) - getUpdatedAt(a.snapshot))
  return candidates
}

/**
 * 加载工作台快照。
 *
 * 并行读取主库、fallback 库与 legacy 单 key，取 updatedAt 最新且可读的一份。
 * 若最终来源不是主库，输出 warn 便于排查断电 / 库损坏后的恢复路径。
 */
export async function loadWorkspaceSnapshot(): Promise<LoadedWorkspaceSnapshot | undefined> {
  const [best] = await loadWorkspaceSnapshotCandidates()
  if (!best) return undefined

  if (best.source !== 'primary') {
    console.warn(
      `[WorkspaceSnapshot] Restored from ${best.source}, last updated:`,
      new Date(best.snapshot.updatedAt).toLocaleString()
    )
  }

  return best
}
