import { ref } from 'vue'
import { buildArchivedSchemeSnapshot } from '@/lib/scheme/schemeSnapshot'
import type { useEditorStore } from '@/stores/editorStore'
import type { useNotification } from '@/composables/app/useNotification'
import type {
  ArchiveEntry,
  ArchiveGroup,
  ArchiveIndexFile,
  ArchiveMoveTarget,
  ArchiveState,
  ArchivedSchemeFile,
} from '@/types/archive'
import {
  ARCHIVE_DEFAULT_GROUP_ID,
  ARCHIVE_INDEX_FILE_NAME,
  ARCHIVE_INDEX_VERSION,
  ARCHIVE_SCHEME_VERSION,
  ARCHIVE_SCHEMES_DIR_NAME,
} from '@/types/archive'

type TranslateFn = (key: string, params?: Record<string, string | number>) => string

interface CreateArchiveOpsParams {
  editorStore: ReturnType<typeof useEditorStore>
  notification: ReturnType<typeof useNotification>
  t: TranslateFn
  isWatchActive: () => boolean
  getRootDirHandle: () => FileSystemDirectoryHandle | null
}

function generateUUID(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }

  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
    const r = (Math.random() * 16) | 0
    const v = c === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

function createDefaultArchiveIndex(defaultGroupName: string): ArchiveIndexFile {
  const now = Date.now()
  return {
    version: ARCHIVE_INDEX_VERSION,
    updatedAt: now,
    groups: [
      {
        id: ARCHIVE_DEFAULT_GROUP_ID,
        name: defaultGroupName,
        order: 0,
        createdAt: now,
      },
    ],
    entries: [],
  }
}

function compareByOrder<T extends { order: number; createdAt: number }>(left: T, right: T) {
  if (left.order !== right.order) {
    return left.order - right.order
  }
  return left.createdAt - right.createdAt
}

// 拖拽以相邻项为锚点；先移除源项再确定插入位置，避免向下移动时偏一位。
function reorder<T extends { id: string; order: number }>(
  items: T[],
  id: string,
  target: ArchiveMoveTarget,
  top = 0
) {
  const from = items.findIndex((item) => item.id === id)
  if (from < 0) return null
  const next = [...items]
  const [moving] = next.splice(from, 1)
  let to: number
  if (typeof target === 'object') {
    const anchor = next.findIndex((item) => item.id === target.id)
    if (anchor < 0) return null
    to = anchor + (target.position === 'after' ? 1 : 0)
  } else if (target === 'top') {
    if (from <= top) return null
    to = top
  } else {
    to = from + (target === 'up' ? -1 : 1)
  }
  if (to === from || to < 0 || to > next.length) return null
  next.splice(to, 0, moving!)
  return next.map((item, order) => (item.order === order ? item : { ...item, order }))
}

function normalizeArchiveIndex(raw: unknown, defaultGroupName: string): ArchiveIndexFile {
  const fallback = createDefaultArchiveIndex(defaultGroupName)
  if (!raw || typeof raw !== 'object') {
    return fallback
  }

  const source = raw as Partial<ArchiveIndexFile>
  const groups = Array.isArray(source.groups)
    ? source.groups
        .filter((group): group is ArchiveGroup => !!group && typeof group === 'object')
        .map((group, index) => ({
          id: typeof group.id === 'string' && group.id ? group.id : generateUUID(),
          name:
            typeof group.name === 'string' && group.name.trim()
              ? group.name.trim()
              : `${defaultGroupName} ${index + 1}`,
          order: typeof group.order === 'number' ? group.order : index,
          createdAt: typeof group.createdAt === 'number' ? group.createdAt : Date.now(),
        }))
    : []

  if (!groups.some((group) => group.id === ARCHIVE_DEFAULT_GROUP_ID)) {
    groups.unshift(fallback.groups[0]!)
  }

  const groupIds = new Set(groups.map((group) => group.id))
  const entries = Array.isArray(source.entries)
    ? source.entries
        .filter((entry): entry is ArchiveEntry => !!entry && typeof entry === 'object')
        .map((entry, index) => ({
          id: typeof entry.id === 'string' && entry.id ? entry.id : generateUUID(),
          name:
            typeof entry.name === 'string' && entry.name.trim()
              ? entry.name.trim()
              : `Archive ${index + 1}`,
          groupId:
            typeof entry.groupId === 'string' && groupIds.has(entry.groupId)
              ? entry.groupId
              : ARCHIVE_DEFAULT_GROUP_ID,
          schemeFile:
            typeof entry.schemeFile === 'string' && entry.schemeFile
              ? entry.schemeFile
              : `${generateUUID()}.json`,
          order: typeof entry.order === 'number' ? entry.order : index,
          createdAt: typeof entry.createdAt === 'number' ? entry.createdAt : Date.now(),
          updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : Date.now(),
          sourceFileName:
            typeof entry.sourceFileName === 'string' && entry.sourceFileName
              ? entry.sourceFileName
              : undefined,
          itemCount: typeof entry.itemCount === 'number' ? entry.itemCount : 0,
        }))
    : []

  groups.sort(compareByOrder)
  entries.sort(compareByOrder)

  return {
    version: ARCHIVE_INDEX_VERSION,
    updatedAt: typeof source.updatedAt === 'number' ? source.updatedAt : Date.now(),
    groups,
    entries,
  }
}

function ensureName(value: string, fallback: string): string {
  const trimmed = value.trim()
  return trimmed || fallback
}

function fallbackNameFromSchemeFile(schemeFile: string): string {
  return schemeFile.replace(/\.json$/i, '')
}

async function queryPermissionState(handle: FileSystemHandle): Promise<PermissionState> {
  const options = { mode: 'readwrite' as const }
  return (await (handle as any).queryPermission(options)) as PermissionState
}

async function verifyPermission(handle: FileSystemHandle): Promise<boolean> {
  const options = { mode: 'readwrite' as const }
  if ((await queryPermissionState(handle)) === 'granted') return true
  if ((await (handle as any).requestPermission(options)) === 'granted') return true
  return false
}

function createArchiveState(defaultGroupName: string): ArchiveState {
  return {
    index: createDefaultArchiveIndex(defaultGroupName),
    hasLoaded: false,
    isLoading: false,
    selectedGroupId: ARCHIVE_DEFAULT_GROUP_ID,
    loadError: false,
  }
}

export function createArchiveOps(params: CreateArchiveOpsParams) {
  const { editorStore, notification, t, isWatchActive, getRootDirHandle } = params
  const archiveState = ref(createArchiveState(t('archive.defaultGroup')))
  let archiveRoot = getRootDirHandle()
  let operatingState: ArchiveState | null = null

  function resetArchive(root: FileSystemDirectoryHandle | null = null) {
    archiveRoot = root
    archiveState.value = createArchiveState(t('archive.defaultGroup'))
  }

  function currentState() {
    const root = getRootDirHandle()
    if (root !== archiveRoot) resetArchive(root)
    return archiveState.value
  }

  async function getArchiveHandles() {
    const state = archiveState.value
    if (!isWatchActive()) {
      notification.warning(t('fileOps.archive.notReady'))
      return null
    }

    const rootDirHandle = getRootDirHandle()
    if (!rootDirHandle) {
      notification.warning(t('fileOps.archive.notReady'))
      return null
    }

    const hasPermission = await verifyPermission(rootDirHandle)
    if (!hasPermission) {
      notification.error(t('fileOps.archive.noPermission'))
      return null
    }

    const archiveDirHandle = await rootDirHandle.getDirectoryHandle('BuildingMomo', {
      create: true,
    })
    const schemesDirHandle = await archiveDirHandle.getDirectoryHandle(ARCHIVE_SCHEMES_DIR_NAME, {
      create: true,
    })

    return {
      isCurrent: () => state === archiveState.value && rootDirHandle === getRootDirHandle(),
      archiveDirHandle,
      schemesDirHandle,
    }
  }

  type ArchiveHandles = NonNullable<Awaited<ReturnType<typeof getArchiveHandles>>>

  async function readIndexFromDisk({ archiveDirHandle }: ArchiveHandles) {
    let fileHandle: FileSystemFileHandle
    try {
      fileHandle = await archiveDirHandle.getFileHandle(ARCHIVE_INDEX_FILE_NAME)
    } catch (error) {
      if (error && typeof error === 'object' && 'name' in error && error.name === 'NotFoundError') {
        return null
      }
      throw error
    }
    // 只有索引不存在时才能初始化；空文件或损坏的 JSON 必须进入读取失败状态。
    const file = await fileHandle.getFile()
    return normalizeArchiveIndex(JSON.parse(await file.text()), t('archive.defaultGroup'))
  }

  async function writeIndexToDisk(index: ArchiveIndexFile, handles: ArchiveHandles) {
    if (!handles.isCurrent()) return false
    const fileHandle = await handles.archiveDirHandle.getFileHandle(ARCHIVE_INDEX_FILE_NAME, {
      create: true,
    })
    const writable = await fileHandle.createWritable()
    await writable.write(JSON.stringify(index, null, 2))
    await writable.close()
    return handles.isCurrent()
  }

  async function readArchivedSchemeFile(file: File): Promise<ArchivedSchemeFile> {
    return JSON.parse(await file.text()) as ArchivedSchemeFile
  }

  async function reconcileArchiveIndexWithDisk(index: ArchiveIndexFile, handles: ArchiveHandles) {
    // 只枚举文件名和句柄。每个文件仅匹配一条索引，同时剔除丢失和重复的条目。
    const unmatched = new Map<string, FileSystemFileHandle>()
    for await (const handle of (handles.schemesDirHandle as any).values()) {
      if (handle.kind === 'file' && handle.name.toLowerCase().endsWith('.json')) {
        unmatched.set(handle.name, handle)
      }
    }
    const retainedEntries = index.entries.filter((entry) => unmatched.delete(entry.schemeFile))
    const recoveredCount = unmatched.size
    let changed = retainedEntries.length !== index.entries.length || recoveredCount > 0
    let nextDefaultOrder = retainedEntries.filter(
      (entry) => entry.groupId === ARCHIVE_DEFAULT_GROUP_ID
    ).length

    // 已有条目的名称、分组和数量来自索引，仅在恢复孤儿文件时解析方案正文。
    for (const [schemeFile, fileHandle] of unmatched) {
      const file = await fileHandle.getFile()
      let timestamp = file.lastModified
      let name = fallbackNameFromSchemeFile(schemeFile)
      let itemCount = 0

      try {
        const { archivedAt, scheme } = await readArchivedSchemeFile(file)
        if (typeof archivedAt === 'number') timestamp = archivedAt
        if (typeof scheme?.name === 'string') name = ensureName(scheme.name, name)
        if (Array.isArray(scheme?.items)) itemCount = scheme.items.length
      } catch {
        // 孤儿修复不应被单个损坏文件中断；无法解析时降级使用文件名和时间。
      }
      retainedEntries.push({
        id: generateUUID(),
        name: ensureName(name, t('scheme.unnamed')),
        groupId: ARCHIVE_DEFAULT_GROUP_ID,
        schemeFile,
        order: nextDefaultOrder,
        createdAt: timestamp,
        updatedAt: timestamp,
        itemCount,
      })
      nextDefaultOrder += 1
    }

    const orderCounters = new Map<string, number>()
    const normalizedEntries = retainedEntries.sort(compareByOrder).map((entry) => {
      const nextOrder = orderCounters.get(entry.groupId) ?? 0
      orderCounters.set(entry.groupId, nextOrder + 1)
      if (entry.order !== nextOrder) {
        changed = true
        return { ...entry, order: nextOrder }
      }
      return entry
    })

    return {
      index: {
        ...index,
        updatedAt: changed ? Date.now() : index.updatedAt,
        entries: normalizedEntries,
      },
      changed,
      recoveredCount,
    }
  }

  async function runExclusive(task: (handles: ArchiveHandles) => Promise<boolean>) {
    const state = currentState()
    if (operatingState === state || state.isLoading || state.loadError) return false
    if (!state.hasLoaded && !(await loadArchiveIndex())) return false
    if (state !== archiveState.value) return false

    operatingState = state
    try {
      const handles = await getArchiveHandles()
      if (!handles?.isCurrent()) return false
      return await task(handles)
    } finally {
      if (operatingState === state) operatingState = null
    }
  }

  function syncState(index: ArchiveIndexFile) {
    const groups = [...index.groups].sort(compareByOrder)
    const entries = [...index.entries].sort(compareByOrder)
    const nextSelectedGroupId = groups.some(
      (group) => group.id === archiveState.value.selectedGroupId
    )
      ? archiveState.value.selectedGroupId
      : ARCHIVE_DEFAULT_GROUP_ID

    // 尽量保留 archiveState 外层对象引用，减少整个 Popover 的联动刷新。
    archiveState.value.index = {
      ...index,
      groups,
      entries,
    }

    if (archiveState.value.selectedGroupId !== nextSelectedGroupId) {
      archiveState.value.selectedGroupId = nextSelectedGroupId
    }
  }

  async function loadArchiveIndex() {
    const state = currentState()
    if (state.hasLoaded) return true
    if (state.isLoading) return false

    state.isLoading = true
    try {
      const handles = await getArchiveHandles()
      if (!handles) {
        state.loadError = true
        return false
      }
      if (!handles.isCurrent()) return false
      const index = await readIndexFromDisk(handles)
      if (!handles.isCurrent()) return false
      const reconciled = await reconcileArchiveIndexWithDisk(
        index ?? createDefaultArchiveIndex(t('archive.defaultGroup')),
        handles
      )
      if (!handles.isCurrent()) return false
      if (!index || reconciled.changed) {
        if (!(await writeIndexToDisk(reconciled.index, handles))) return false
      }

      syncState(reconciled.index)
      state.hasLoaded = true
      state.loadError = false
      if (reconciled.recoveredCount > 0) {
        notification.success(t('archive.toast.recovered', { n: reconciled.recoveredCount }))
      }
      return true
    } catch (error) {
      if (state !== archiveState.value) return false
      console.error('[Archive] Failed to load archive index:', error)
      state.loadError = true
      notification.error(t('fileOps.archive.loadFailed'))
      return false
    } finally {
      state.isLoading = false
    }
  }

  function setSelectedGroup(groupId: string) {
    if (archiveState.value.index.groups.some((group) => group.id === groupId)) {
      archiveState.value.selectedGroupId = groupId
    }
  }

  function getArchiveEntries(groupId: string = archiveState.value.selectedGroupId) {
    return archiveState.value.index.entries
      .filter((entry) => entry.groupId === groupId)
      .sort(compareByOrder)
  }

  async function createGroup(name: string) {
    return runExclusive(async (handles) => {
      const nextName = ensureName(name, t('archive.newGroup'))
      const nextIndex: ArchiveIndexFile = {
        ...archiveState.value.index,
        updatedAt: Date.now(),
        groups: [
          ...archiveState.value.index.groups,
          {
            id: generateUUID(),
            name: nextName,
            order: archiveState.value.index.groups.length,
            createdAt: Date.now(),
          },
        ],
      }

      if (!(await writeIndexToDisk(nextIndex, handles))) return false
      syncState(nextIndex)
      archiveState.value.selectedGroupId = nextIndex.groups[nextIndex.groups.length - 1]!.id
      return true
    })
  }

  async function renameGroup(groupId: string, name: string) {
    return runExclusive(async (handles) => {
      if (groupId === ARCHIVE_DEFAULT_GROUP_ID) return false

      const nextName = ensureName(name, t('archive.newGroup'))
      const nextIndex: ArchiveIndexFile = {
        ...archiveState.value.index,
        updatedAt: Date.now(),
        groups: archiveState.value.index.groups.map((group) =>
          group.id === groupId ? { ...group, name: nextName } : group
        ),
      }

      if (!(await writeIndexToDisk(nextIndex, handles))) return false
      syncState(nextIndex)
      return true
    })
  }

  async function deleteGroup(groupId: string) {
    return runExclusive(async (handles) => {
      if (groupId === ARCHIVE_DEFAULT_GROUP_ID) {
        notification.warning(t('archive.defaultGroupLocked'))
        return false
      }

      const groupEntries = archiveState.value.index.entries.filter(
        (entry) => entry.groupId === groupId
      )
      for (const entry of groupEntries) {
        if (!handles.isCurrent()) return false
        try {
          await (handles.schemesDirHandle as any).removeEntry(entry.schemeFile)
        } catch (error) {
          const exceptionName =
            error && typeof error === 'object' && 'name' in error
              ? String((error as { name?: unknown }).name)
              : ''
          // 条目文件可能已被外部删除；这类情况继续清理索引即可。
          if (exceptionName !== 'NotFoundError') {
            throw error
          }
        }
      }

      const nextIndex: ArchiveIndexFile = {
        ...archiveState.value.index,
        updatedAt: Date.now(),
        groups: archiveState.value.index.groups
          .filter((group) => group.id !== groupId)
          .map((group, index) => ({ ...group, order: index })),
        entries: archiveState.value.index.entries
          .filter((entry) => entry.groupId !== groupId)
          .map((item, _, list) => {
            const before = list.filter((entryItem) => entryItem.groupId === item.groupId)
            const order = before.findIndex((entryItem) => entryItem.id === item.id)
            return { ...item, order }
          }),
      }

      if (!(await writeIndexToDisk(nextIndex, handles))) return false
      syncState(nextIndex)
      archiveState.value.selectedGroupId = ARCHIVE_DEFAULT_GROUP_ID
      notification.success(t('archive.toast.groupDeleted'))
      return true
    })
  }

  async function commitMove(handles: ArchiveHandles, index: ArchiveIndexFile) {
    try {
      if (!(await writeIndexToDisk(index, handles))) return false
    } catch (error) {
      console.error('[Archive] Failed to move:', error)
      notification.error(t('archive.moveFailed'))
      return false
    }
    syncState(index)
    return true
  }

  async function moveGroup(groupId: string, target: ArchiveMoveTarget) {
    return runExclusive(async (handles) => {
      const index = archiveState.value.index
      const top = index.groups[0]?.id === ARCHIVE_DEFAULT_GROUP_ID ? 1 : 0
      const groups = reorder(index.groups, groupId, target, top)
      if (!groups) return false
      return commitMove(handles, { ...index, updatedAt: Date.now(), groups })
    })
  }

  async function archiveScheme(schemeId: string, groupId: string = ARCHIVE_DEFAULT_GROUP_ID) {
    return runExclusive(async (handles) => {
      const scheme = editorStore.schemes.find((item) => item.id === schemeId)
      if (!scheme) return false

      const entryId = generateUUID()
      const schemeFile = `${entryId}.json`
      const snapshot = buildArchivedSchemeSnapshot(scheme)
      const archivedSchemeFile: ArchivedSchemeFile = {
        version: ARCHIVE_SCHEME_VERSION,
        archivedAt: Date.now(),
        scheme: snapshot,
      }

      const schemeFileHandle = await handles.schemesDirHandle.getFileHandle(schemeFile, {
        create: true,
      })
      const schemeWritable = await schemeFileHandle.createWritable()
      await schemeWritable.write(JSON.stringify(archivedSchemeFile, null, 2))
      await schemeWritable.close()

      const now = Date.now()
      const nextIndex: ArchiveIndexFile = {
        ...archiveState.value.index,
        updatedAt: now,
        entries: [
          {
            id: entryId,
            name: scheme.name.value,
            groupId,
            schemeFile,
            order: 0,
            createdAt: now,
            updatedAt: now,
            sourceFileName: scheme.filePath.value,
            itemCount: scheme.items.value.length,
          },
          ...archiveState.value.index.entries.map((entry) =>
            entry.groupId === groupId ? { ...entry, order: entry.order + 1 } : entry
          ),
        ],
      }

      if (!(await writeIndexToDisk(nextIndex, handles))) return false
      syncState(nextIndex)
      archiveState.value.selectedGroupId = groupId
      notification.success(t('archive.toast.saved'))
      return true
    })
  }

  async function openArchiveEntry(entryId: string) {
    return runExclusive(async (handles) => {
      const entry = archiveState.value.index.entries.find((item) => item.id === entryId)
      if (!entry) return false

      let snapshot: ArchivedSchemeFile['scheme'] | undefined
      try {
        const file = await handles.schemesDirHandle.getFileHandle(entry.schemeFile)
        snapshot = (await readArchivedSchemeFile(await file.getFile()))?.scheme
      } catch {
        // 连接期间文件可能已在应用外被删除或损坏。
      }
      if (!handles.isCurrent()) return false
      if (!snapshot) {
        notification.error(t('archive.openFailed'))
        return false
      }

      editorStore.openArchivedSchemeSnapshot(snapshot, {
        archiveEntryId: entry.id,
        archiveName: entry.name,
      })
      return true
    })
  }

  // 用当前工作区方案更新某个已存在的方案集条目。
  // 这里只覆盖快照正文与元信息，不改变条目的名称、分组和排序。
  async function updateArchiveEntryFromScheme(
    entryId: string,
    schemeId: string = editorStore.activeSchemeId || ''
  ) {
    return runExclusive(async (handles) => {
      if (!schemeId) return false

      const entry = archiveState.value.index.entries.find((item) => item.id === entryId)
      if (!entry) return false

      const scheme = editorStore.schemes.find((item) => item.id === schemeId)
      if (!scheme) return false

      const snapshot = buildArchivedSchemeSnapshot(scheme)
      const archivedSchemeFile: ArchivedSchemeFile = {
        version: ARCHIVE_SCHEME_VERSION,
        archivedAt: Date.now(),
        scheme: snapshot,
      }

      const schemeFileHandle = await handles.schemesDirHandle.getFileHandle(entry.schemeFile, {
        create: true,
      })
      const writable = await schemeFileHandle.createWritable()
      await writable.write(JSON.stringify(archivedSchemeFile, null, 2))
      await writable.close()

      const nextIndex: ArchiveIndexFile = {
        ...archiveState.value.index,
        updatedAt: Date.now(),
        entries: archiveState.value.index.entries.map((item) =>
          item.id === entryId
            ? {
                ...item,
                name: ensureName(scheme.name.value, t('scheme.unnamed')),
                updatedAt: Date.now(),
                itemCount: scheme.items.value.length,
                sourceFileName: scheme.filePath.value,
              }
            : item
        ),
      }

      if (!(await writeIndexToDisk(nextIndex, handles))) return false
      syncState(nextIndex)
      notification.success(t('archive.toast.updated'))
      return true
    })
  }

  async function renameEntry(entryId: string, name: string) {
    return runExclusive(async (handles) => {
      const nextName = ensureName(name, t('scheme.unnamed'))
      const nextIndex: ArchiveIndexFile = {
        ...archiveState.value.index,
        updatedAt: Date.now(),
        entries: archiveState.value.index.entries.map((entry) =>
          entry.id === entryId ? { ...entry, name: nextName, updatedAt: Date.now() } : entry
        ),
      }

      if (!(await writeIndexToDisk(nextIndex, handles))) return false
      syncState(nextIndex)
      return true
    })
  }

  async function deleteEntry(entryId: string) {
    return runExclusive(async (handles) => {
      const entry = archiveState.value.index.entries.find((item) => item.id === entryId)
      if (!entry) return false

      await (handles.schemesDirHandle as any).removeEntry(entry.schemeFile)

      const nextIndex: ArchiveIndexFile = {
        ...archiveState.value.index,
        updatedAt: Date.now(),
        entries: archiveState.value.index.entries
          .filter((item) => item.id !== entryId)
          .map((item, _, list) => {
            const before = list.filter((entryItem) => entryItem.groupId === item.groupId)
            const order = before.findIndex((entryItem) => entryItem.id === item.id)
            return { ...item, order }
          }),
      }

      if (!(await writeIndexToDisk(nextIndex, handles))) return false
      syncState(nextIndex)
      return true
    })
  }

  async function moveEntry(entryId: string, target: ArchiveMoveTarget) {
    return runExclusive(async (handles) => {
      const entry = archiveState.value.index.entries.find((item) => item.id === entryId)
      if (!entry) return false

      const reordered = reorder(getArchiveEntries(entry.groupId), entryId, target)
      if (!reordered) return false
      return commitMove(handles, {
        ...archiveState.value.index,
        updatedAt: Date.now(),
        entries: [
          ...archiveState.value.index.entries.filter((item) => item.groupId !== entry.groupId),
          ...reordered,
        ],
      })
    })
  }

  async function moveEntryToGroup(entryId: string, targetGroupId: string) {
    return runExclusive(async (handles) => {
      const entry = archiveState.value.index.entries.find((item) => item.id === entryId)
      if (!entry) return false
      if (entry.groupId === targetGroupId) return false

      const targetGroup = archiveState.value.index.groups.find(
        (group) => group.id === targetGroupId
      )
      if (!targetGroup) return false

      const now = Date.now()
      // 目标组首位留给移动项；只补齐来源组留下的空位。
      const entries = archiveState.value.index.entries.map((item) => {
        if (item.id === entryId)
          return { ...item, groupId: targetGroupId, order: 0, updatedAt: now }
        if (item.groupId === targetGroupId) return { ...item, order: item.order + 1 }
        if (item.groupId === entry.groupId && item.order > entry.order) {
          return { ...item, order: item.order - 1 }
        }
        return item
      })

      if (!(await commitMove(handles, { ...archiveState.value.index, updatedAt: now, entries })))
        return false
      notification.success(t('archive.toast.moved', { group: targetGroup.name }))
      return true
    })
  }

  return {
    archiveState,
    resetArchive,
    loadArchiveIndex,
    setSelectedGroup,
    getArchiveEntries,
    createGroup,
    renameGroup,
    deleteGroup,
    moveGroup,
    archiveScheme,
    openArchiveEntry,
    updateArchiveEntryFromScheme,
    renameEntry,
    deleteEntry,
    moveEntry,
    moveEntryToGroup,
  }
}
