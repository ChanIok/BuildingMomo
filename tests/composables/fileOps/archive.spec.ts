import { expect, it, vi } from 'vitest'
import { createArchiveOps } from '@/composables/fileOps/archive'
import {
  ARCHIVE_DEFAULT_GROUP_ID,
  ARCHIVE_INDEX_FILE_NAME,
  type ArchiveIndexFile,
} from '@/types/archive'

function setup() {
  const notification = { success: vi.fn(), error: vi.fn() }
  const write = vi.fn()
  const directory = {
    queryPermission: vi.fn().mockResolvedValue('granted'),
    requestPermission: async () => 'denied',
    getDirectoryHandle: async () => directory,
    getFileHandle: vi.fn(async () => ({
      createWritable: async () => ({ write, close: async () => {} }),
    })),
  }
  const ops = createArchiveOps({
    editorStore: {} as never,
    notification: notification as never,
    t: (key) => key,
    isWatchActive: () => true,
    getRootDirHandle: () => directory as never,
  })
  const state = ops.archiveState.value
  state.hasLoaded = true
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
  const ids = (groupId?: string) => ops.getArchiveEntries(groupId).map((item) => item.id)
  return { ops, state, ids, directory, notification, write }
}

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
