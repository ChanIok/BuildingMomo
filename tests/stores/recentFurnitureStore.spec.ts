import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import { useEditorStore } from '@/stores/editorStore'
import { useGameDataStore } from '@/stores/gameDataStore'
import { useRecentFurnitureStore } from '@/stores/recentFurnitureStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useEditorSelection } from '@/composables/editor/useEditorSelection'
import { useEditorItemAdd } from '@/composables/editor/useEditorItemAdd'
import { useEditorHistory } from '@/composables/editor/useEditorHistory'
import { SLIDE_PATH_GAME_ID } from '@/lib/geometry/slidePath'
import { makeAppItem } from '../fixtures/item'

vi.mock('@/composables/app/useI18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))

let pinia: ReturnType<typeof createPinia>
beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} })
  pinia = createPinia()
  setActivePinia(pinia)
})
afterEach(() => {
  disposePinia(pinia)
  vi.unstubAllGlobals()
})

function setup() {
  const editor = useEditorStore()
  editor.createScheme('Recent furniture')
  const scheme = editor.activeScheme!
  const gameData = useGameDataStore()
  for (let id = 1; id <= 11; id++) {
    gameData.furnitureData[id] = {
      name_cn: `家具 ${id}`,
      name_en: `Furniture ${id}`,
      icon: String(id),
      size: [100, 100, 100],
      scaleRange: [1, 2],
      rotationAllowed: { x: true, y: true, z: true },
      categoryId: 1,
    }
  }
  scheme.items.value = Array.from({ length: 11 }, (_, index) =>
    makeAppItem({ internalId: `item-${index + 1}`, gameId: index + 1, instanceId: 1000 + index })
  )
  scheme.maxInstanceId.value = 1010
  editor.triggerSceneUpdate()
  const recent = useRecentFurnitureStore()
  const selection = useEditorSelection()
  async function select(...ids: string[]) {
    selection.updateSelection(ids, false)
    await nextTick()
  }
  return { editor, scheme, gameData, recent, select }
}

it('keeps ten distinct types in recent order without reacting to unchanged selection or transforms', async () => {
  const { editor, scheme, recent, select } = setup()
  for (let id = 1; id <= 11; id++) await select(`item-${id}`)
  expect(recent.recentIds).toEqual([11, 10, 9, 8, 7, 6, 5, 4, 3, 2])
  await select('item-5')
  expect(recent.recentIds).toEqual([5, 11, 10, 9, 8, 7, 6, 4, 3, 2])
  const ids = recent.recentIds
  scheme.items.value = scheme.items.value.map((item) =>
    item.internalId === 'item-5' ? { ...item, x: 100 } : item
  )
  editor.triggerSceneUpdate()
  editor.triggerSelectionUpdate()
  await nextTick()
  expect(recent.recentIds).toBe(ids)
})

it('ignores multiple selections, groups, unavailable furniture and special items', async () => {
  const { scheme, gameData, recent, select } = setup()
  await select('item-1')
  await select('item-2', 'item-3')
  await select()
  scheme.items.value = [
    ...scheme.items.value,
    makeAppItem({ internalId: 'unknown', gameId: 999 }),
    makeAppItem({ internalId: 'slide', gameId: SLIDE_PATH_GAME_ID }),
  ].map((item) =>
    item.internalId === 'item-4' || item.internalId === 'item-5' ? { ...item, groupId: 7 } : item
  )
  await select('item-4')
  gameData.furnitureData['6']!.combination = []
  await select('item-6')
  await select('unknown')
  await select('slide')
  expect(recent.recentIds).toEqual([1])
})

it('records with the display disabled, survives scheme changes, and accepts a late catalog', async () => {
  const { editor, gameData, recent, select } = setup()
  const settings = useSettingsStore()
  expect(settings.settings.showRecentFurniture).toBe(false)
  await select('item-1')
  const catalog = gameData.furnitureData
  gameData.furnitureData = {}
  await select('item-2')
  expect(recent.recentIds).toEqual([1])
  gameData.furnitureData = catalog
  await nextTick()
  expect(recent.recentIds).toEqual([2, 1])
  editor.createScheme('Another scheme')
  await nextTick()
  settings.settings.showRecentFurniture = true
  expect(recent.recentIds).toEqual([2, 1])
})

it('adds a default same-type item through the existing command and undoes it in one step', async () => {
  const { scheme, recent, select } = setup()
  await select('item-3')
  const count = scheme.items.value.length
  const { addFurnitureItem, getAddPositionFn } = useEditorItemAdd()
  getAddPositionFn.value = () => [10, 20, 30]
  try {
    const added = addFurnitureItem(recent.recentIds[0]!)!
    await nextTick()
    expect(added).toMatchObject({
      gameId: 3,
      x: 10,
      y: 20,
      z: 30,
      groupId: 0,
      rotation: { x: 0, y: 0, z: 0 },
      extra: { Scale: { X: 1, Y: 1, Z: 1 }, ColorMap: { '0': 0 } },
    })
    expect(scheme.items.value).toHaveLength(count + 1)
    expect(scheme.selectedItemIds.value).toEqual(new Set([added.internalId]))
    expect(recent.recentIds).toEqual([3])
    useEditorHistory().undo()
    expect(scheme.items.value).toHaveLength(count)
    expect(scheme.selectedItemIds.value).toEqual(new Set(['item-3']))
  } finally {
    getAddPositionFn.value = null
  }
})

it('records SLIDE_PATH_GAME_ID in recentIds when cataloged and initializes default non-aliased TempInfo.points on add', async () => {
  const { gameData, recent } = setup()
  gameData.furnitureData[SLIDE_PATH_GAME_ID] = {
    name_cn: '飞花道',
    name_en: 'Floral Path',
    icon: 'slide-path',
    size: [200, 400, 27],
    scaleRange: [1, 1],
    rotationAllowed: { x: false, y: false, z: true },
    categoryId: 2004,
  }

  const { addFurnitureItem, getAddPositionFn } = useEditorItemAdd()
  getAddPositionFn.value = () => [100, 200, 30]
  try {
    const first = addFurnitureItem(SLIDE_PATH_GAME_ID)!
    await nextTick()
    expect(recent.recentIds[0]).toBe(SLIDE_PATH_GAME_ID)
    expect(first.extra.TempInfo).toEqual({
      points: [
        [0, 0, 0],
        [0, 400, 0],
      ],
    })

    const second = addFurnitureItem(SLIDE_PATH_GAME_ID)!
    await nextTick()
    expect(second.extra.TempInfo).toEqual({
      points: [
        [0, 0, 0],
        [0, 400, 0],
      ],
    })
    expect(first.extra.TempInfo).not.toBe(second.extra.TempInfo)
    expect(first.extra.TempInfo!.points).not.toBe(second.extra.TempInfo!.points)
    expect(first.extra.TempInfo!.points[0]).not.toBe(second.extra.TempInfo!.points[0])
    expect(first.extra.TempInfo!.points[1]).not.toBe(second.extra.TempInfo!.points[1])
  } finally {
    getAddPositionFn.value = null
  }
})
