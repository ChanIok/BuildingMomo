import type { CollectionTree } from '@/lib/scheme/collectionTree'
import { ref, toRaw, watch, type WatchStopHandle } from 'vue'
import type { AppItem } from '@/types/editor'
import type { useEditorStore } from '@/stores/editorStore'
import type { useSettingsStore } from '@/stores/settingsStore'
import type { useNotification } from '@/composables/app/useNotification'
import {
  isAutoSavePausedByOtherTab,
  isHydratingWorkspace,
} from '@/composables/workspace/workspaceTabState'
import { SCHEME_HISTORY_DIR_NAME, SCHEME_HISTORY_ROOT_DIR_NAME } from '@/types/schemeHistory'
import type { SchemeHistoryEntry, SchemeHistorySlot } from '@/types/schemeHistory'
import {
  buildSchemeHistoryFile,
  historyBaseName,
  nextHistorySlot,
  parseSchemeHistoryFile,
  schemeHistoryFileName,
  selectSchemeHistoryToPrune,
} from '@/lib/scheme/schemeHistory'

type TranslateFn = (key: string, params?: Record<string, string | number>) => string

/** 单个方案的最小写入间隔 */
const WRITE_THROTTLE_MS = 30_000
/** 后台检查脏方案的间隔 */
const FLUSH_INTERVAL_MS = 10_000
/** 历史方案数上限（备份不单独计数） */
const MAX_HISTORY_SCHEMES = 100
/** 历史文件保留期限 */
const MAX_HISTORY_AGE_MS = 90 * 24 * 60 * 60 * 1000

interface CreateSchemeHistoryOpsParams {
  editorStore: ReturnType<typeof useEditorStore>
  settingsStore: ReturnType<typeof useSettingsStore>
  notification: ReturnType<typeof useNotification>
  t: TranslateFn
  getRootDirHandle: () => FileSystemDirectoryHandle | null
}

/**
 * 方案历史：把「被编辑过的方案」按方案为单位写入 BuildingMomo/history 目录。
 *
 * 每个方案至多四个槽位。继续编辑满半小时后，下一次正常写入改用下一槽位，
 * 上一槽位自然成为历史备份，不额外复制整份方案。
 *
 * 两条写入保护：
 * - 空方案不写：避免一次空状态把磁盘上唯一一份兜底冲掉。
 * - 云方案不写：云方案的权威数据在服务端。
 */
export function createSchemeHistoryOps(params: CreateSchemeHistoryOpsParams) {
  const { editorStore, settingsStore, notification, t, getRootDirHandle } = params

  const entries = ref<SchemeHistoryEntry[]>([])
  const isLoading = ref(false)
  /** 最近一次访问目录是否成功；用于面板提示「备份已暂停」 */
  const isDirectoryAvailable = ref(false)

  const dirtySchemeIds = new Set<string>()
  /** 需要绕过节流的方案：改名等低频显式操作，写完立即从本集合移除 */
  const urgentSchemeIds = new Set<string>()
  const editedIds = new Set<string>()
  const lastWriteAt = new Map<string, number>()
  /** schemeId → 上次成功写入的内容，用于跳过无变化的重复写入 */
  const writtenState = new Map<
    string,
    {
      items: AppItem[]
      name: string
      filePath?: string
      collectionTree: CollectionTree
      groupOrigins: Map<number, string>
      latest: SchemeHistorySlot
    }
  >()

  // 文件名在轮换后会被复用，列表读取、写入和清理不能交错。
  let pendingIO = Promise.resolve()
  function enqueue(task: () => Promise<void>) {
    pendingIO = pendingIO.then(task, task)
    return pendingIO
  }

  let listLoaded = false
  let currentRoot: FileSystemDirectoryHandle | null = null
  const summaries = new Map<string, { mtime: number; slot: SchemeHistorySlot }>()
  let flushTimer: number | null = null
  let itemsWatcher: WatchStopHandle | null = null
  let pausedWatcher: WatchStopHandle | null = null

  function getPermissionOptions() {
    return { mode: 'readwrite' as const }
  }

  /**
   * 获取历史目录句柄。
   * silent 模式只查询权限，绝不弹窗——后台自动写入不能打断编辑。
   * interactive 模式用于面板等由用户点击触发的路径，可以在权限失效时申请。
   */
  async function getHistoryDirHandle(
    mode: 'silent' | 'interactive' = 'silent'
  ): Promise<FileSystemDirectoryHandle | null> {
    const rootDirHandle = getRootDirHandle()
    if (!rootDirHandle) {
      isDirectoryAvailable.value = false
      return null
    }

    if (rootDirHandle !== currentRoot) {
      currentRoot = rootDirHandle
      listLoaded = false
      summaries.clear()
      writtenState.clear()
      lastWriteAt.clear()
      entries.value = []
    }

    const options = getPermissionOptions()
    let granted = (await (rootDirHandle as any).queryPermission(options)) === 'granted'
    if (!granted && mode === 'interactive') {
      granted = (await (rootDirHandle as any).requestPermission(options)) === 'granted'
    }
    if (!granted) {
      isDirectoryAvailable.value = false
      return null
    }

    try {
      const backupDirHandle = await rootDirHandle.getDirectoryHandle(SCHEME_HISTORY_ROOT_DIR_NAME, {
        create: true,
      })
      const historyDirHandle = await backupDirHandle.getDirectoryHandle(SCHEME_HISTORY_DIR_NAME, {
        create: true,
      })
      isDirectoryAvailable.value = true
      return historyDirHandle
    } catch (error) {
      console.warn('[SchemeHistory] Failed to open history directory:', error)
      isDirectoryAvailable.value = false
      return null
    }
  }

  /**
   * 标记方案为待写。
   * immediate 用于低频显式操作（改名、导入）：内容没变或是第一次进入工作台，
   * 等 30 秒节流没有必要。
   */
  function markDirty(schemeId: string, immediate = false, edited = true) {
    if (isHydratingWorkspace.value) return
    if (edited) editedIds.add(schemeId)
    dirtySchemeIds.add(schemeId)
    if (!immediate) return

    urgentSchemeIds.add(schemeId)
    // 不等后台轮询的 10 秒间隔，立刻落盘；flush 内部仍会跳过未到点的节流方案
    void flush()
  }

  /**
   * 数据第一次进入工作台（文件导入、方案码导入、监控导入、恢复误关闭的方案）。
   * 这些方案此前在磁盘上没有备份，立即写一份；后续编辑走正常的变更检测。
   */
  function markImported(schemeId: string) {
    markDirty(schemeId, true, false)
  }

  /** 只缓存摘要，避免反复解析未变化的完整家具列表。 */
  async function readSlot(handle: FileSystemFileHandle): Promise<SchemeHistorySlot | null> {
    const file = await handle.getFile()
    const cached = summaries.get(handle.name)
    if (cached?.mtime === file.lastModified) return cached.slot

    const content = await file.text()
    try {
      const data = parseSchemeHistoryFile(JSON.parse(content))
      if (!data) return null
      const slot = {
        schemeId: data.schemeId,
        fileName: handle.name,
        name: data.name,
        itemCount: data.items.length,
        updatedAt: data.updatedAt,
        slotStartedAt: data.slotStartedAt ?? data.updatedAt,
      }
      summaries.set(handle.name, { mtime: file.lastModified, slot })
      return slot
    } catch (error) {
      console.warn(`[SchemeHistory] Invalid file ${handle.name}:`, error)
      return null
    }
  }

  async function readEntries(directory: FileSystemDirectoryHandle, schemeId?: string) {
    const baseName = schemeId && schemeHistoryFileName(schemeId)
    const groups = new Map<string, SchemeHistorySlot[]>()
    for await (const handle of (directory as any).values()) {
      if (handle.kind !== 'file' || !handle.name.toLowerCase().endsWith('.json')) continue
      if (baseName && historyBaseName(handle.name) !== baseName) continue

      try {
        const slot = await readSlot(handle)
        if (!slot) continue
        const slots = groups.get(slot.schemeId) ?? []
        slots.push(slot)
        groups.set(slot.schemeId, slots)
      } catch (error) {
        // 列表中跳过不可读文件；写入前无法确定最新槽位时则保留原文件，稍后重试。
        if (schemeId) throw error
        console.warn(`[SchemeHistory] Failed to read ${handle.name}:`, error)
      }
    }
    const result: SchemeHistoryEntry[] = []
    for (const slots of groups.values()) {
      slots.sort((a, b) => b.updatedAt - a.updatedAt)
      result.push({ ...slots[0]!, backups: slots.slice(1) })
    }
    return result.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  function syncEntry(latest: SchemeHistorySlot) {
    if (!listLoaded) return
    const entry = entries.value.find((item) => item.schemeId === latest.schemeId)
    if (entry) {
      const { backups, ...old } = entry
      const next = [old, ...backups].filter((slot) => slot.fileName !== latest.fileName)
      Object.assign(entry, latest, { backups: next })
    } else {
      entries.value.push({ ...latest, backups: [] })
    }
    entries.value.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async function writeScheme(
    schemeId: string,
    historyDirHandle: FileSystemDirectoryHandle,
    now: number
  ): Promise<void> {
    const edited = editedIds.delete(schemeId)
    dirtySchemeIds.delete(schemeId)
    urgentSchemeIds.delete(schemeId)

    const scheme = editorStore.getSchemeById(schemeId)
    if (!scheme) return
    // 云方案的权威数据在服务端，不进本地历史
    const source = scheme.source.value
    if (source === 'cloud') return

    const items = toRaw(scheme.items.value) as AppItem[]
    // 空方案不写：一次空状态不能把磁盘上唯一一份兜底冲掉
    if (items.length === 0) return

    const name = scheme.name.value
    const filePath = scheme.filePath.value
    const collectionTree = scheme.collectionTree.value
    const groupOrigins = scheme.groupOrigins.value
    const previous = writtenState.get(schemeId)
    if (
      previous &&
      previous.items === items &&
      previous.collectionTree === collectionTree &&
      previous.groupOrigins === groupOrigins &&
      previous.name === name &&
      previous.filePath === filePath
    ) {
      return
    }

    try {
      const latest = previous?.latest ?? (await readEntries(historyDirHandle, schemeId))[0]
      const { fileName, slotStartedAt } = nextHistorySlot(schemeId, latest, now, edited)
      const snapshot = buildSchemeHistoryFile(
        {
          schemeId,
          source,
          name,
          filePath,
          lastModified: scheme.lastModified.value,
          items,
          currentViewConfig: toRaw(scheme.currentViewConfig.value),
          viewState: toRaw(scheme.viewState.value),
          collectionTree,
          groupOrigins,
        },
        now,
        slotStartedAt
      )
      const content = JSON.stringify(snapshot)
      const fileHandle = await historyDirHandle.getFileHandle(fileName, { create: true })
      const writable = await fileHandle.createWritable()
      await writable.write(content)
      await writable.close()
      const slot = {
        fileName,
        slotStartedAt,
        schemeId,
        name,
        itemCount: items.length,
        updatedAt: now,
      }
      summaries.delete(fileName)
      writtenState.set(schemeId, {
        items,
        name,
        filePath,
        collectionTree,
        groupOrigins,
        latest: slot,
      })
      lastWriteAt.set(schemeId, now)
      syncEntry(slot)
    } catch (error) {
      dirtySchemeIds.add(schemeId)
      if (edited) editedIds.add(schemeId)
      console.warn(`[SchemeHistory] Failed to write ${schemeId}:`, error)
    }
  }

  function forgetScheme(schemeId: string) {
    writtenState.delete(schemeId)
    lastWriteAt.delete(schemeId)
    entries.value = entries.value.filter((entry) => entry.schemeId !== schemeId)
  }

  /** 按条数与期限淘汰旧文件。用 mtime 排序，避免为淘汰去读文件内容。 */
  async function prune(historyDirHandle: FileSystemDirectoryHandle): Promise<void> {
    const candidates: Array<{ fileName: string; updatedAt: number }> = []

    try {
      for await (const dirEntry of (historyDirHandle as any).values()) {
        if (dirEntry.kind !== 'file') continue
        const fileName = String(dirEntry.name || '')
        if (!fileName.toLowerCase().endsWith('.json')) continue
        const file = await (dirEntry as FileSystemFileHandle).getFile()
        candidates.push({ fileName, updatedAt: file.lastModified })
      }

      const toDelete = selectSchemeHistoryToPrune(candidates, Date.now(), {
        maxCount: MAX_HISTORY_SCHEMES,
        maxAgeMs: MAX_HISTORY_AGE_MS,
      })
      if (toDelete.length === 0) return

      for (const fileName of toDelete) {
        await historyDirHandle.removeEntry(fileName)
        summaries.delete(fileName)
      }
      const removed = new Set(toDelete)
      for (const entry of entries.value) {
        if (removed.has(entry.fileName)) forgetScheme(entry.schemeId)
      }
      for (const [id, state] of writtenState) {
        if (removed.has(state.latest.fileName)) forgetScheme(id)
      }
      console.log(`[SchemeHistory] Pruned ${toDelete.length} old files`)
    } catch (error) {
      console.warn('[SchemeHistory] Failed to prune history:', error)
    }
  }

  /**
   * 写入所有到点的脏方案。
   * force 为 true 时忽略节流，用于切标签、关页面等「最后再落一次」的时机。
   */
  function flush(force = false) {
    return enqueue(() => flushPending(force))
  }

  async function flushPending(force: boolean) {
    if (!settingsStore.settings.enableAutoSave) return
    if (isAutoSavePausedByOtherTab.value) return
    if (dirtySchemeIds.size === 0) return

    const now = Date.now()
    const pending = [...dirtySchemeIds].filter(
      (schemeId) =>
        force ||
        urgentSchemeIds.has(schemeId) ||
        now - (lastWriteAt.get(schemeId) ?? 0) >= WRITE_THROTTLE_MS
    )
    if (pending.length === 0) return

    const historyDirHandle = await getHistoryDirHandle('silent')
    if (!historyDirHandle || isAutoSavePausedByOtherTab.value) return

    // 只有首次写入可能增加方案数；常规覆盖不必反复扫描整个目录。
    let shouldPrune = false
    for (const schemeId of pending) {
      if (isAutoSavePausedByOtherTab.value) return
      const firstWrite = !writtenState.has(schemeId)
      await writeScheme(schemeId, historyDirHandle, now)
      if (firstWrite && writtenState.has(schemeId)) shouldPrune = true
    }
    if (shouldPrune && !isAutoSavePausedByOtherTab.value) await prune(historyDirHandle)
  }

  /** 列出历史文件，按更新时间倒序。面板打开时调用。 */
  async function loadHistoryList(): Promise<void> {
    isLoading.value = true
    listLoaded = false
    try {
      const historyDirHandle = await getHistoryDirHandle('interactive')
      if (!historyDirHandle) {
        entries.value = []
        return
      }

      entries.value = await readEntries(historyDirHandle)
      listLoaded = true
    } catch (error) {
      console.warn('[SchemeHistory] Failed to list history:', error)
      entries.value = []
    } finally {
      isLoading.value = false
    }
  }

  /** 最新状态复用原方案，历史备份以独立副本打开，单纯查看不会标脏。 */
  async function openHistoryFile(fileName: string, backupTime?: number): Promise<void> {
    const historyDirHandle = await getHistoryDirHandle('interactive')
    if (!historyDirHandle) {
      notification.warning(t('fileOps.schemeHistory.noPermission'))
      return
    }

    try {
      const fileHandle = await historyDirHandle.getFileHandle(fileName)
      const historyFile = parseSchemeHistoryFile(
        JSON.parse(await (await fileHandle.getFile()).text())
      )
      // 面板打开期间该槽位可能已经轮换，不可把新内容误当成所选备份。
      if (!historyFile || (backupTime !== undefined && historyFile.updatedAt !== backupTime)) {
        notification.error(t('fileOps.schemeHistory.readFailed'))
        return
      }

      if (backupTime !== undefined) {
        editorStore.openArchivedSchemeSnapshot(historyFile, {
          archiveName: t('scheme.copyName', { name: historyFile.name || t('scheme.unnamed') }),
        })
      } else {
        editorStore.openArchivedSchemeSnapshot(historyFile, { schemeId: historyFile.schemeId })
      }
    } catch (error: any) {
      console.error('[SchemeHistory] Failed to open history file:', error)
      notification.error(
        t('fileOps.schemeHistory.openFailed', { reason: error?.message || 'Unknown error' })
      )
    }
  }

  /** 单条删除和清空都以方案为单位；先删旧备份，最后删最新状态。 */
  async function deleteHistory(schemeId?: string): Promise<void> {
    const directory = await getHistoryDirHandle('interactive')
    if (!directory) return

    try {
      for (const entry of entries.value) {
        if (schemeId && entry.schemeId !== schemeId) continue
        for (const slot of [...entry.backups, entry]) {
          await directory.removeEntry(slot.fileName)
          summaries.delete(slot.fileName)
        }
        forgetScheme(entry.schemeId)
        dirtySchemeIds.delete(entry.schemeId)
        urgentSchemeIds.delete(entry.schemeId)
        editedIds.delete(entry.schemeId)
      }
    } catch (error) {
      console.error('[SchemeHistory] Failed to delete history:', error)
      notification.error(t('fileOps.schemeHistory.deleteFailed'))
      await loadHistoryList()
    }
  }

  function handleVisibilityChange() {
    if (document.visibilityState === 'hidden') void flush(true)
  }

  function handlePageHide() {
    void flush(true)
  }

  /** 启动后台落盘；重复调用无效。 */
  function start() {
    if (flushTimer !== null) return

    // 按 id 比对，避免插入/删除方案时下标错位把无关方案标脏；同步 flush 确保恢复期 isHydratingWorkspace 生效
    itemsWatcher = watch(
      () =>
        editorStore.schemes.map((scheme) => ({
          id: scheme.id,
          items: scheme.items.value,
          collectionTree: scheme.collectionTree.value,
          groupOrigins: scheme.groupOrigins.value,
          name: scheme.name.value,
          filePath: scheme.filePath.value,
        })),
      (current, previous) => {
        if (isHydratingWorkspace.value) return
        const previousById = new Map((previous ?? []).map((entry) => [entry.id, entry]))

        for (const entry of current) {
          const before = previousById.get(entry.id)
          // 本会话新出现的方案（含从 IndexedDB 恢复的）不标脏，等它真的被编辑
          if (!before) continue

          if (before.items !== entry.items) {
            markDirty(entry.id)
          } else if (
            before.collectionTree !== entry.collectionTree ||
            before.groupOrigins !== entry.groupOrigins
          ) {
            markDirty(entry.id, true)
          } else if (before.name !== entry.name || before.filePath !== entry.filePath) {
            markDirty(entry.id, true, false)
          }
        }
      },
      { flush: 'sync' }
    )

    // 从暂停恢复自动保存权后清掉本地槽位缓存，避免复用另一标签页已轮换的旧槽位信息。
    pausedWatcher = watch(isAutoSavePausedByOtherTab, (paused, prevPaused) => {
      if (prevPaused && !paused) {
        writtenState.clear()
      }
    })

    flushTimer = window.setInterval(() => void flush(false), FLUSH_INTERVAL_MS)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    window.addEventListener('pagehide', handlePageHide)
  }

  function stop() {
    if (flushTimer !== null) {
      clearInterval(flushTimer)
      flushTimer = null
    }
    if (itemsWatcher) {
      itemsWatcher()
      itemsWatcher = null
    }
    if (pausedWatcher) {
      pausedWatcher()
      pausedWatcher = null
    }
    document.removeEventListener('visibilitychange', handleVisibilityChange)
    window.removeEventListener('pagehide', handlePageHide)
  }

  return {
    entries,
    isLoading,
    isDirectoryAvailable,
    start,
    stop,
    markDirty,
    markImported,
    flushNow: flush,
    loadHistoryList: () => enqueue(loadHistoryList),
    openHistoryFile: (fileName: string, backupTime?: number) =>
      enqueue(() => openHistoryFile(fileName, backupTime)),
    deleteHistoryFile: (schemeId: string) => enqueue(() => deleteHistory(schemeId)),
    clearHistory: () => enqueue(() => deleteHistory()),
  }
}
