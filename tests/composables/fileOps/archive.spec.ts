import { expect, it, vi } from 'vitest'
import { createArchiveOps } from '@/composables/fileOps/archive'
import {
  ARCHIVE_DEFAULT_GROUP_ID,
  ARCHIVE_INDEX_FILE_NAME,
  type ArchiveIndexFile,
} from '@/types/archive'

function setup({ loaded = true } = {}) {
  const notification = { success: vi.fn(), error: vi.fn() }
  const openArchivedSchemeSnapshot = vi.fn()
  const files = new Map<string, string>()
  const write = vi.fn((text: string) => {
    files.set(ARCHIVE_INDEX_FILE_NAME, text)
  })
  const read = vi.fn(async (name: string) => {
    const text = files.get(name)
    if (text === undefined) throw new DOMException('missing', 'NotFoundError')
    return new File([text], name, { lastModified: 123 })
  })
  const handle = (name: string) => ({
    kind: 'file',
    name,
    getFile: () => read(name),
    createWritable: async () => ({ write, close: async () => {} }),
  })
  const directory = {
    queryPermission: vi.fn().mockResolvedValue('granted'),
    requestPermission: async () => 'denied',
    getDirectoryHandle: async () => directory,
    getFileHandle: vi.fn(async (name: string, options?: FileSystemGetFileOptions) => {
      if (!files.has(name) && !options?.create) throw new DOMException('missing', 'NotFoundError')
      return handle(name)
    }),
    values: vi.fn(function* () {
      for (const name of files.keys()) if (name !== ARCHIVE_INDEX_FILE_NAME) yield handle(name)
    }),
  }
  const ops = createArchiveOps({
    editorStore: { openArchivedSchemeSnapshot } as never,
    notification: notification as never,
    t: (key) => key,
    isWatchActive: () => true,
    getRootDirHandle: () => directory as never,
  })
  const state = ops.archiveState.value
  state.hasLoaded = loaded
  state.index.groups = [ARCHIVE_DEFAULT_GROUP_ID, 'mine', 'empty'].map((id, order) => ({
    id,
    name: id,
    order,
    createdAt: 1,
  }))
  state.index.entries = ['a', 'x', 'b', 'c', 'd'].map((id, i) => ({
    id,
    name: id,
    groupId: id === 'x' ? 'mine' : ARCHIVE_DEFAULT_GROUP_ID,
    schemeFile: id + '.json',
    order: Math.max(0, i - 1),
    createdAt: 1,
    updatedAt: 1,
    itemCount: 1,
  }))
  files.set(ARCHIVE_INDEX_FILE_NAME, JSON.stringify(state.index))
  for (const entry of state.index.entries) {
    files.set(entry.schemeFile, JSON.stringify({ scheme: { name: entry.name, items: [{}] } }))
  }
  const ids = (groupId?: string) => ops.getArchiveEntries(groupId).map((item) => item.id)
  return {
    ops,
    state,
    ids,
    directory,
    notification,
    write,
    read,
    files,
    openArchivedSchemeSnapshot,
  }
}

it('reads only the index on connection, reuses local changes, and opens just the requested file', async () => {
  const { ops, directory, read, openArchivedSchemeSnapshot } = setup({ loaded: false })
  expect(await ops.loadArchiveIndex()).toBe(true)
  expect(read.mock.calls).toEqual([[ARCHIVE_INDEX_FILE_NAME]])
  expect(directory.values).toHaveBeenCalledTimes(1)

  await ops.renameEntry('b', 'Renamed')
  const calls = directory.queryPermission.mock.calls.length
  expect(await ops.loadArchiveIndex()).toBe(true)
  expect(directory.queryPermission).toHaveBeenCalledTimes(calls)
  expect(directory.values).toHaveBeenCalledTimes(1)
  expect(await ops.openArchiveEntry('b')).toBe(true)
  expect(read.mock.calls).toEqual([[ARCHIVE_INDEX_FILE_NAME], ['b.json']])
  expect(openArchivedSchemeSnapshot).toHaveBeenCalledWith(expect.objectContaining({ name: 'b' }), {
    archiveEntryId: 'b',
    archiveName: 'Renamed',
  })
})

it('recovers only unindexed files and removes duplicate and missing entries on connection', async () => {
  const { ops, files, read, write } = setup({ loaded: false })
  const index: ArchiveIndexFile = JSON.parse(files.get(ARCHIVE_INDEX_FILE_NAME)!)
  index.entries.push({ ...index.entries[0]!, id: 'duplicate' })
  files.set(ARCHIVE_INDEX_FILE_NAME, JSON.stringify(index))
  files.delete('d.json')
  files.set(
    'new.json',
    JSON.stringify({ archivedAt: 42, scheme: { name: 'Garden', items: [1, 2] } })
  )
  files.set('broken.JSON', '{')
  files.set('notes.txt', 'ignore')
  expect(await ops.loadArchiveIndex()).toBe(true)
  expect(read.mock.calls).toEqual([[ARCHIVE_INDEX_FILE_NAME], ['new.json'], ['broken.JSON']])
  expect(ops.getArchiveEntries(ARCHIVE_DEFAULT_GROUP_ID)).toMatchObject([
    { id: 'a' },
    { id: 'b' },
    { id: 'c' },
    { name: 'Garden', order: 3, itemCount: 2, updatedAt: 42 },
    { name: 'broken', order: 4, itemCount: 0, updatedAt: 123 },
  ])
  read.mockClear()
  ops.resetArchive()
  await ops.loadArchiveIndex()
  expect(read.mock.calls).toEqual([[ARCHIVE_INDEX_FILE_NAME]])
  expect(write).toHaveBeenCalledTimes(1)
})

it('blocks writes after a failed load until a successful retry', async () => {
  const { ops, state, files, write, directory } = setup({ loaded: false })
  const saved = files.get(ARCHIVE_INDEX_FILE_NAME)!
  files.set(ARCHIVE_INDEX_FILE_NAME, '')
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    expect(await ops.loadArchiveIndex()).toBe(false)
    expect(state.loadError).toBe(true)
    expect(await ops.renameEntry('a', 'unsafe')).toBe(false)
    expect(write).not.toHaveBeenCalled()
    expect(directory.values).not.toHaveBeenCalled()
    files.set(ARCHIVE_INDEX_FILE_NAME, saved)
    expect(await ops.loadArchiveIndex()).toBe(true)
    expect(state.loadError).toBe(false)
  } finally {
    log.mockRestore()
  }
})

it('discards an in-flight scan when disconnecting and reloads on reconnect', async () => {
  const { ops, files, read, directory, write } = setup({ loaded: false })
  const pending = Promise.withResolvers<File>()
  const started = Promise.withResolvers<void>()
  read.mockImplementationOnce(() => {
    started.resolve()
    return pending.promise
  })
  const firstLoad = ops.loadArchiveIndex()
  await started.promise
  expect(await ops.loadArchiveIndex()).toBe(false)
  expect(await ops.moveEntry('a', 'down')).toBe(false)
  ops.resetArchive()
  expect(ops.archiveState.value.index.entries).toHaveLength(0)
  files.delete('a.json')
  expect(await ops.loadArchiveIndex()).toBe(true)
  const latest = ops.archiveState.value.index
  pending.resolve(new File(['{}'], ARCHIVE_INDEX_FILE_NAME))
  expect(await firstLoad).toBe(false)
  expect(ops.archiveState.value.index).toBe(latest)
  expect(directory.queryPermission).toHaveBeenCalledTimes(2)
  expect(write).toHaveBeenCalledTimes(1)
})

it('inserts by anchor in either direction and shares order with menu actions', async () => {
  const { ops, ids, write, directory } = setup()
  await ops.moveEntry('a', { id: 'd', position: 'after' })
  expect(ids()).toEqual(['b', 'c', 'd', 'a'])
  expect(write).toHaveBeenCalledTimes(1)
  expect(directory.getFileHandle).toHaveBeenCalledWith(ARCHIVE_INDEX_FILE_NAME, { create: true })
  await ops.moveEntry('d', { id: 'b', position: 'before' })
  await ops.moveEntry('c', 'up')
  expect(ids()).toEqual(['d', 'c', 'b', 'a'])
  expect(ids('mine')).toEqual(['x'])
  await ops.moveEntry('b', { id: 'c', position: 'after' })
  await ops.moveEntry('b', { id: 'x', position: 'before' })
  expect(write).toHaveBeenCalledTimes(3)
})

it('reorders groups without changing the selection or default group protections', async () => {
  const { ops, state, write } = setup()
  ops.setSelectedGroup('mine')
  await ops.moveGroup(ARCHIVE_DEFAULT_GROUP_ID, { id: 'empty', position: 'after' })
  expect(state.index.groups.map((g) => g.id)).toEqual(['mine', 'empty', ARCHIVE_DEFAULT_GROUP_ID])
  expect(state.selectedGroupId).toBe('mine')
  expect(await ops.renameGroup(ARCHIVE_DEFAULT_GROUP_ID, 'test')).toBe(false)
  expect(write).toHaveBeenCalledTimes(1)
})

it('inserts at the destination head and persists consecutive per-group orders', async () => {
  const { ops, ids, write } = setup()
  await ops.moveEntryToGroup('b', 'mine')
  expect(ids()).toEqual(['a', 'c', 'd'])
  expect(ids('mine')).toEqual(['b', 'x'])
  const saved: ArchiveIndexFile = JSON.parse(write.mock.calls[0]![0])
  expect(Object.fromEntries(saved.entries.map((item) => [item.id, item.order]))).toEqual({
    a: 0,
    b: 0,
    c: 1,
    d: 2,
    x: 1,
  })
  await ops.moveEntryToGroup('x', 'empty')
  expect(ids('empty')).toEqual(['x'])
  expect(write).toHaveBeenCalledTimes(2)
})

it('never publishes a move if the index cannot be read or written', async () => {
  const { ops, state, directory, notification, write } = setup()
  const original = state.index
  directory.queryPermission.mockResolvedValue('denied')
  expect(await ops.moveEntryToGroup('a', 'mine')).toBe(false)
  expect(notification.error).toHaveBeenCalled()
  expect(notification.success).not.toHaveBeenCalled()
  state.loadError = true
  directory.queryPermission.mockResolvedValue('granted')
  expect(await ops.moveGroup('empty', 'up')).toBe(false)
  expect(state.index).toBe(original)
  expect(write).not.toHaveBeenCalled()
})
