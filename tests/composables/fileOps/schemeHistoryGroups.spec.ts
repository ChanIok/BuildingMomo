import { afterEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick, ref } from 'vue'
import { useCollectionPanel } from '@/composables/panels/useCollectionPanel'
import { useEditorStore } from '@/stores/editorStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useEditorGroups } from '@/composables/editor/useEditorGroups'
import { createSchemeHistoryOps } from '@/composables/fileOps/schemeHistory'
import { makeAppItem } from '../../fixtures/item'

vi.mock('@/composables/app/useI18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function setup() {
  vi.useFakeTimers()
  const events = new EventTarget()
  vi.stubGlobal('window', {
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    setInterval: globalThis.setInterval,
  })
  vi.stubGlobal('document', events)
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() })
  setActivePinia(createPinia())
  const store = useEditorStore()
  store.createScheme('test')
  const scheme = store.activeScheme!
  scheme.items.value = [makeAppItem({ groupId: 7 })]
  const files = new Map<string, File>()
  const write = vi.fn()
  function handle(name: string) {
    return {
      name,
      kind: 'file',
      getFile: async () => files.get(name)!,
      createWritable: async () => {
        let content: string
        return {
          write: async (data: string) => {
            write(data)
            content = data
          },
          close: async () => files.set(name, new File([content], name)),
        }
      },
    }
  }
  const directory = {
    queryPermission: vi.fn().mockResolvedValue('granted'),
    requestPermission: vi.fn(),
    getDirectoryHandle: vi.fn(),
    getFileHandle: async (name: string) => handle(name),
    removeEntry: async (name: string) => files.delete(name),
    values: async function* () {
      for (const name of files.keys()) yield handle(name)
    },
  }
  directory.getDirectoryHandle.mockResolvedValue(directory)
  const createOps = () =>
    createSchemeHistoryOps({
      editorStore: store,
      settingsStore: useSettingsStore(),
      notification: {} as never,
      t: (key) => key,
      getRootDirHandle: () => directory as never,
    })
  return { scheme, store, directory, files, write, createOps }
}

it('writes a group-only rename even when items and the scheme name are unchanged', async () => {
  const { scheme, directory, write, createOps } = setup()
  const ops = createOps()
  ops.start()
  try {
    ops.markDirty(scheme.id)
    await ops.flushNow(true)
    expect(write).toHaveBeenCalledTimes(1)
    const items = scheme.items.value
    useEditorGroups().renameGroup(7, 'Walls')
    expect(scheme.items.value).toBe(items)
    await nextTick()
    await vi.advanceTimersByTimeAsync(0)
    expect(write).toHaveBeenCalledTimes(2)
    expect(JSON.parse(write.mock.calls[1]![0]).collectionTree.groups).toEqual([
      { groupId: 7, name: 'Walls', collectionId: null, order: 7 },
    ])
    useCollectionPanel(ref('')).createCollection()
    expect(scheme.items.value).toBe(items)
    await nextTick()
    await vi.advanceTimersByTimeAsync(0)
    expect(write).toHaveBeenCalledTimes(3)
    expect(JSON.parse(write.mock.calls[2]![0]).collectionTree.nodes).toHaveLength(1)
    expect(directory.requestPermission).not.toHaveBeenCalled()
  } finally {
    ops.stop()
  }
})

it('rotates on an edit, persists the interval across restarts and opens a backup without writing it', async () => {
  const { store, scheme, directory, files, write, createOps } = setup()
  const start = Date.now()
  const minute = 60_000
  let ops = createOps()
  const save = async (minutes: number) => {
    vi.setSystemTime(start + minutes * minute)
    scheme.items.value = [makeAppItem({ x: minutes })]
    ops.markDirty(scheme.id)
    await ops.flushNow()
  }
  await save(0)
  await save(29)
  expect(files.size).toBe(1)
  ops = createOps()
  await save(30)
  await ops.loadHistoryList()
  expect(ops.entries.value[0]!.backups[0]!.updatedAt).toBe(start + 29 * minute)
  await save(60)
  await save(90)
  await save(120)
  expect(files.size).toBe(4)
  expect(write).toHaveBeenCalledTimes(6)
  expect(directory.requestPermission).not.toHaveBeenCalled()
  expect(ops.entries.value).toHaveLength(1)
  const [entry] = ops.entries.value
  expect(entry!.backups.map((slot) => (slot.updatedAt - start) / minute)).toEqual([90, 60, 30])
  ops = createOps()
  await ops.loadHistoryList()
  expect(ops.entries.value).toEqual([entry])
  ops.start()
  try {
    const backup = entry!.backups[1]!
    await ops.openHistoryFile(backup.fileName, backup.updatedAt)
    const copy = store.activeScheme!
    expect(copy.id).not.toBe(scheme.id)
    expect(copy.items.value[0]!.x).toBe(60)
    expect(scheme.items.value[0]!.x).toBe(120)
    await nextTick()
    await ops.flushNow(true)
    expect(files.size).toBe(4)
    copy.items.value = [makeAppItem({ x: 42 })]
    await nextTick()
    await ops.flushNow(true)
    expect(files.size).toBe(5)
    await ops.loadHistoryList()
    await ops.deleteHistoryFile(scheme.id)
    expect([...files.keys()]).toEqual([`${copy.id}.json`])
    await ops.clearHistory()
    expect(files.size).toBe(0)
  } finally {
    ops.stop()
  }
})

it('retains a legacy single-file scheme when the first rotation is due and ignores invalid slots', async () => {
  const { scheme, files, createOps } = setup()
  const legacy = {
    version: 1,
    schemeId: scheme.id,
    name: 'legacy',
    updatedAt: Date.now() - 31 * 60_000,
    items: [makeAppItem({ x: 1 })],
    groupOrigins: [],
  }
  const base = `${scheme.id}.json`
  const original = new File([JSON.stringify(legacy)], base)
  files.set(base, original)
  files.set(`${scheme.id}~2.json`, new File(['{}'], 'invalid'))
  const ops = createOps()
  await ops.loadHistoryList()
  expect(ops.entries.value).toMatchObject([{ name: 'legacy', backups: [] }])
  ops.markDirty(scheme.id)
  await ops.flushNow()
  expect(files.get(base)).toBe(original)
  expect(ops.entries.value).toMatchObject([{ name: 'test', backups: [{ name: 'legacy' }] }])
})

it('keeps the last good file on rotation failure and retries without another edit', async () => {
  const { scheme, files, write, createOps } = setup()
  const ops = createOps()
  ops.markDirty(scheme.id)
  await ops.flushNow()
  vi.setSystemTime(Date.now() + 30 * 60_000)
  scheme.items.value = [makeAppItem({ x: 100 })]
  ops.markDirty(scheme.id)
  write.mockImplementationOnce(() => {
    throw new Error('write failed')
  })
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    await ops.flushNow()
    expect(warn).toHaveBeenCalled()
    expect(files.size).toBe(1)
    await ops.flushNow()
    expect(files.size).toBe(2)
  } finally {
    warn.mockRestore()
  }
})

it('does not rotate for idle time, renames, empty or cloud schemes', async () => {
  const { scheme, files, createOps } = setup()
  const ops = createOps()
  ops.start()
  try {
    ops.markImported(scheme.id)
    await ops.flushNow()
    vi.setSystemTime(Date.now() + 60 * 60_000)
    scheme.name.value = 'renamed'
    await nextTick()
    await ops.flushNow(true)
    scheme.items.value = []
    await nextTick()
    await ops.flushNow(true)
    scheme.source.value = 'cloud'
    scheme.items.value = [makeAppItem({ x: 15 })]
    await nextTick()
    await ops.flushNow(true)
    expect(files.size).toBe(1)
    await ops.loadHistoryList()
    expect(ops.entries.value[0]).toMatchObject({ name: 'renamed', itemCount: 1, backups: [] })
  } finally {
    ops.stop()
  }
})
