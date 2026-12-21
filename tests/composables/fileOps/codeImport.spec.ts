import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useEditorStore } from '@/stores/editorStore'
import { useTabStore } from '@/stores/tabStore'
import { useEditorItemAdd } from '@/composables/editor/useEditorItemAdd'
import { createCodeImportOps } from '@/composables/fileOps/codeImport'
import { serializeBuildData } from '@/lib/scheme/gameDataFormat'

vi.mock('@/composables/app/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}))

beforeEach(() => {
  setActivePinia(createPinia())
})

afterEach(() => {
  useEditorItemAdd().getAddPositionFn.value = null
  vi.unstubAllGlobals()
})

it('captures target scheme and placement position before awaiting combination code fetch', async () => {
  const editorStore = useEditorStore()
  const tabStore = useTabStore()
  const { getAddPositionFn } = useEditorItemAdd()

  editorStore.createScheme('Origin Scheme')
  const originScheme = editorStore.activeScheme!
  editorStore.createScheme('Other Scheme')
  const otherScheme = editorStore.activeScheme!
  const originTab = tabStore.tabs.find((t) => t.schemeId === originScheme.id)!
  const otherTab = tabStore.tabs.find((t) => t.schemeId === otherScheme.id)!
  tabStore.setActiveTab(originTab.id)

  let currentPos: [number, number, number] = [100, 200, 30]
  getAddPositionFn.value = () => [...currentPos] as [number, number, number]

  let resolveFetch!: (value: Response) => void
  vi.stubGlobal(
    'fetch',
    vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve
        })
    )
  )

  const notification = {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    loading: vi.fn(() => () => {}),
  }
  const ops = createCodeImportOps({
    editorStore,
    notification: notification as any,
    t: (key) => key,
    ensureResourcesReady: vi.fn(),
    preloadActiveSchemeResources: vi.fn(),
  })

  const pending = ops.importFromCode('COMBO123')

  // User switches tabs and moves camera before the network request finishes.
  tabStore.setActiveTab(otherTab.id)
  currentPos = [999, 888, 777]

  const snapshotItems = JSON.parse(
    serializeBuildData([
      {
        ItemID: 1170000010,
        InstanceID: 1001,
        Location: { X: 0, Y: 0, Z: 0 },
        Rotation: { Roll: 0, Pitch: 0, Yaw: 0 },
        GroupID: 0,
        Scale: { X: 1, Y: 1, Z: 1 },
        AttachID: 0,
      },
    ])
  ).Snapshots

  resolveFetch(
    new Response(
      JSON.stringify({
        type: 'combination',
        data: snapshotItems,
      }),
      { status: 200 }
    )
  )

  await pending

  expect(originScheme.items.value).toHaveLength(1)
  expect(originScheme.items.value[0]).toMatchObject({ x: 100, y: 200, z: 30 })
  expect(otherScheme.items.value).toHaveLength(0)
})
