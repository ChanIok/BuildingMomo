import { useEditorRemoval } from '@/composables/editor/useEditorRemoval'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { buildDisplayWorldMatrixFromItem } from '@/lib/transform/scaleRenderCompensation'
import { useGameDataStore } from '@/stores/gameDataStore'
import { Matrix4, Object3D, Vector3 } from 'three'
import { matrixTransform } from '@/lib/transform/matrixTransform'
import { useThreeTransformGizmo } from '@/composables/viewport/gizmo/useThreeTransformGizmo'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref, shallowRef, type EffectScope } from 'vue'
import { useEditorStore } from '@/stores/editorStore'
import { useUIStore } from '@/stores/uiStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useEditorCollectionOrigins } from '@/composables/editor/useEditorCollectionOrigins'
import { useEditorManipulation } from '@/composables/editor/useEditorManipulation'
import { useEditorHistory } from '@/composables/editor/useEditorHistory'
import { useEditorSelection } from '@/composables/editor/useEditorSelection'
import { useCollectionPanel } from '@/composables/panels/useCollectionPanel'
import { useGroupPanel } from '@/composables/panels/useGroupPanel'
import { useGroupPanelSelection } from '@/composables/panels/useGroupPanelSelection'
import { useTransformSelection } from '@/composables/panels/useTransformSelection'
import { useClipboard } from '@/composables/editor/useClipboard'
import { resolveSelectionReference } from '@/lib/scheme/selectionReference'
import { readCollectionTree } from '@/lib/scheme/collectionTree'
import { buildSharedSchemeSnapshot } from '@/lib/scheme/schemeSnapshot'
import { makeAppItem } from '../../fixtures/item'

vi.mock('@/composables/app/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: ref('zh') }),
}))
vi.mock('@/composables/renderer/useThreeModelManager', () => ({
  getThreeModelManager: () => ({ getModelBoundingBox: () => null }),
}))

let scope: EffectScope
beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() })
  setActivePinia(createPinia())
  scope = effectScope()
})
afterEach(() => {
  scope.stop()
  vi.unstubAllGlobals()
})

function setup() {
  return scope.run(() => {
    const store = useEditorStore()
    store.createScheme('collection origins')
    const scheme = store.activeScheme!
    scheme.items.value = [
      makeAppItem({ internalId: 'a', instanceId: 1000, groupId: 7, x: 10 }),
      makeAppItem({ internalId: 'b', instanceId: 1001, groupId: 7, x: 30 }),
      makeAppItem({ internalId: 'c', instanceId: 1002, groupId: 8, x: 70 }),
      makeAppItem({ internalId: 'other', instanceId: 1003, groupId: 9, x: 300 }),
    ]
    scheme.collectionTree.value = {
      nodes: [
        { id: 'house', name: 'House', parentId: null, order: 0 },
        { id: 'floor', name: 'Floor', parentId: 'house', order: 0 },
      ],
      groups: [
        { groupId: 7, collectionId: 'floor', order: 0 },
        { groupId: 8, collectionId: 'floor', order: 1 },
      ],
    }
    scheme.groupOrigins.value = new Map([
      [7, 'b'],
      [8, 'c'],
    ])
    scheme.maxGroupId.value = 9
    scheme.maxInstanceId.value = 1003
    store.triggerSceneUpdate()
    const origins = useEditorCollectionOrigins()
    const panel = useGroupPanel()
    const query = ref('')
    const directory = useCollectionPanel(query, panel)
    const selection = useGroupPanelSelection(directory, panel.groups, query)
    const select = (id: string) =>
      selection.select(
        { kind: 'collection', id },
        {
          shiftKey: false,
          ctrlKey: false,
          metaKey: false,
        }
      )
    return {
      store,
      scheme,
      origins,
      directory,
      selection,
      select,
      history: useEditorHistory(),
      manipulation: useEditorManipulation(),
      transform: useTransformSelection(),
      clipboard: useClipboard(),
    }
  })!
}

it('sets immutable metadata without moving items; tracks explicit parent/child choices even with identical members', () => {
  const { store, scheme, origins, select, history, transform } = setup()
  const items = scheme.items.value
  expect(origins.setCollectionOrigin('house', 'other')).toBe(false)
  origins.setCollectionOrigin('house', 'a')
  origins.setCollectionOrigin('floor', 'c')
  origins.clearCollectionOrigin('house')
  expect(scheme.collectionTree.value.nodes[0]!.originItemId).toBeUndefined()
  history.undo()
  expect(scheme.items.value).toBe(items)
  expect(readCollectionTree(scheme.collectionTree.value).nodes[0]!.originItemId).toBe('a')
  select('house')
  expect(transform.selectionInfo.value).toMatchObject({
    center: { x: 10 },
    originItemId: 'a',
    originCollectionName: 'House',
  })
  const version = store.sceneVersion
  select('floor')
  expect(transform.selectionInfo.value?.originItemId).toBe('c')
  history.undo()
  expect(resolveSelectionReference(scheme)?.id).toBe('house')
  history.redo()
  expect(resolveSelectionReference(scheme)?.id).toBe('floor')
  expect(store.sceneVersion).toBe(version)
  useEditorSelection().updateSelection(['a', 'b', 'c'], false)
  expect(resolveSelectionReference(scheme)).toBeNull()
  useEditorSelection().updateSelection(['a', 'b'], false)
  expect(resolveSelectionReference(scheme)?.item.internalId).toBe('b')
})

it('uses one reference for position, absolute orientation, scaling and custom pivots without changing groups', () => {
  const { store, scheme, origins, select, manipulation, history } = setup()
  origins.setCollectionOrigin('house', 'a')
  select('house')
  const other = store.itemsMap.get('other')
  manipulation.setSelectedPosition({ x: 100, y: 20, z: 0 })
  expect(store.itemsMap.get('b')).toMatchObject({ x: 120, y: 20, groupId: 7 })
  expect(store.itemsMap.get('c')).toMatchObject({ x: 160, y: 20, groupId: 8 })
  manipulation.rotateSelectionAroundOrigin('a', 'z', 90)
  expect(store.itemsMap.get('a')!.rotation.z).toBeCloseTo(90)
  expect(store.itemsMap.get('b')!.x).toBeCloseTo(100)
  expect(Math.abs(store.itemsMap.get('b')!.y - 20)).toBeCloseTo(20)
  expect(store.itemsMap.get('b')!.rotation.z).toBeCloseTo(90)
  history.undo()
  manipulation.scaleSelectedItemsRelative('x', 2)
  expect(store.itemsMap.get('b')!.x).toBeCloseTo(140)
  expect(store.itemsMap.get('other')).toBe(other)
  expect(scheme.groupOrigins.value).toEqual(
    new Map([
      [7, 'b'],
      [8, 'c'],
    ])
  )
  const ui = useUIStore()
  ui.setCustomPivotPosition({ x: 999, y: 0, z: 0 })
  ui.setCustomPivotEnabled(true)
  expect(manipulation.getRotationCenter()!.x).toBe(999)
  manipulation.setSelectedPosition({ x: 200, y: 0, z: 0 })
  expect(store.itemsMap.get('a')!.x).toBeCloseTo(200)
})

it('keeps the original pivot across selections and panels until the scheme changes', () => {
  const { store, select, manipulation } = setup()
  const ui = useUIStore()
  const selection = useEditorSelection()
  ui.setSidebarView('transform')
  select('house')
  expect(manipulation.getRotationCenter()).toEqual({ x: 40, y: 0, z: 0 })
  ui.setCustomPivotPosition(manipulation.getRotationCenter())
  ui.setCustomPivotEnabled(true)

  selection.clearSelection()
  ui.setSidebarView('structure')
  selection.updateSelection(['other'], false)
  ui.setSidebarView('transform')
  manipulation.rotateSelectedItemsRelative({ z: 180 })
  expect(store.itemsMap.get('other')!.x).toBeCloseTo(-220)

  ui.setSelectingPivotItem(true)
  store.createScheme('another')
  expect(ui.customPivotEnabled).toBe(false)
  expect(ui.customPivotPosition).toBeNull()
  expect(ui.isSelectingPivotItem).toBe(false)
})

it('rejects partial or extra selections, and respects locked members', () => {
  const { store, scheme, origins, select } = setup()
  origins.setCollectionOrigin('house', 'a')
  store.setGroupLocked(8, true)
  select('house')
  expect(scheme.selectedItemIds.value.size).toBe(2)
  expect(resolveSelectionReference(scheme)).toBeNull()
  expect(origins.canEditCollectionOrigin('house')).toBe(false)
  store.setGroupLocked(8, false)
  select('house')
  scheme.selectedItemIds.value = new Set([...scheme.selectedItemIds.value, 'other'])
  expect(resolveSelectionReference(scheme)).toBeNull()
})

it('clears invalid origins in the same transaction and restores them with undo', () => {
  const { scheme, origins, select, history, directory } = setup()
  origins.setCollectionOrigin('house', 'a')
  origins.setCollectionOrigin('floor', 'a')
  directory.move({ kind: 'group', id: 7 }, 'house')
  expect(scheme.collectionTree.value.nodes[0]!.originItemId).toBe('a')
  expect(scheme.collectionTree.value.nodes[1]!.originItemId).toBeUndefined()
  history.undo()
  expect(scheme.collectionTree.value.nodes[1]!.originItemId).toBe('a')
  select('house')
  useEditorRemoval().remove()
  expect(scheme.collectionTree.value.nodes.every((node) => !node.originItemId)).toBe(true)
  history.undo()
  expect(resolveSelectionReference(scheme)?.item.internalId).toBe('a')
  history.redo()
  expect(scheme.collectionTree.value.nodes.every((node) => !node.originItemId)).toBe(true)
})

it('remaps copied origins, preserves them in snapshots, and restores references after close/reopen', async () => {
  const { store, scheme, origins, select, clipboard, history } = setup()
  origins.setCollectionOrigin('house', 'a')
  origins.setCollectionOrigin('floor', 'c')
  select('house')
  clipboard.copy()
  const result = clipboard.pasteItems(clipboard.clipboard.value, 50, 0)
  const copyId = result.roots.find((entry) => entry.kind === 'collection')!.id
  const copy = scheme.collectionTree.value.nodes.find((node) => node.id === copyId)!
  expect(copy.originItemId).not.toBe('a')
  expect(result.newIds).toContain(copy.originItemId)
  expect(store.itemsMap.get(copy.originItemId!)!.x).toBe(60)
  history.undo()
  history.redo()
  expect(resolveSelectionReference(scheme)?.item.internalId).toBe(copy.originItemId)
  expect(buildSharedSchemeSnapshot(scheme).collectionTree).toEqual(scheme.collectionTree.value)
  store.closeScheme(scheme.id)
  const reopened = await store.reopenClosedScheme()
  expect(reopened.success).toBe(true)
  const restored = store.activeScheme!
  const original = restored.collectionTree.value.nodes.find((node) => node.id === 'house')!
  expect(original.originItemId).not.toBe('a')
  expect(
    restored.items.value.find((item) => item.internalId === original.originItemId)!.instanceId
  ).toBe(1000)
})

it.each([
  ['x', false],
  ['x', true],
  ['y', true],
  ['z', true],
] as const)('单选相对位移 %s 跟随 Gizmo，工作坐标系启用：%s', (axis, working) => {
  const { store, scheme, manipulation, history } = setup()
  const ui = useUIStore()
  ui.gizmoSpace = 'local'
  ui.setWorkingCoordinateSystem(working, { x: 0, y: 0, z: 90 })
  useEditorSelection().updateSelection(['c'], false)
  manipulation.setSelectedRotation({ x: 25, y: 35, z: -63.54 })
  const pivot = new Object3D()
  scope.run(() => useThreeTransformGizmo(shallowRef(pivot), vi.fn(), ref(false)))
  const before = store.itemsMap.get('c')!
  const count = scheme.history.value!.transactionUndoStack.length
  const delta = { x: 0, y: 0, z: 0, [axis]: 200 }
  const expected = new Vector3()
    .copy(matrixTransform.dataPositionToWorld(delta))
    .applyQuaternion(pivot.quaternion)

  manipulation.translateSelectedItemsRelative(delta)
  const actual = new Vector3()
    .copy(matrixTransform.dataPositionToWorld(store.itemsMap.get('c')!))
    .sub(matrixTransform.dataPositionToWorld(before))
  expect(actual.distanceTo(expected)).toBeCloseTo(0)
  expect(scheme.history.value!.transactionUndoStack).toHaveLength(count + 1)
  history.undo()
  expect(store.itemsMap.get('c')).toEqual(before)
})

it('局部模式下绝对位置保持外部参考系，多选平移回退到工作轴或全局轴', () => {
  const { store, manipulation, transform, select } = setup()
  const ui = useUIStore()
  ui.setWorkingCoordinateSystem(true, { x: 0, y: 0, z: 90 })
  useEditorSelection().updateSelection(['c'], false)
  const center = transform.selectionInfo.value!.center
  ui.gizmoSpace = 'local'
  expect(transform.selectionInfo.value!.center).toEqual(center)
  manipulation.setSelectedPosition(ui.workingToData({ ...center, x: 20 }))
  expect(store.itemsMap.get('c')!.y).toBeCloseTo(20)
  expect(transform.selectionInfo.value!.center.x).toBeCloseTo(20)

  select('house')
  const delta = { x: 10, y: 0, z: 0 }
  manipulation.translateSelectedItemsRelative(delta)
  expect(store.itemsMap.get('a')!.y).toBeCloseTo(10)
  expect(store.itemsMap.get('c')!.y).toBeCloseTo(30)
  ui.setWorkingCoordinateSystem(false, { x: 0, y: 0, z: 90 })
  manipulation.translateSelectedItemsRelative(delta)
  expect(store.itemsMap.get('a')!.x).toBeCloseTo(20)
  expect(store.itemsMap.get('c')!.x).toBeCloseTo(80)
})

it('单选局部轴优先，成组相对缩放回退工作轴，绝对值显示家具自身尺寸', () => {
  const { store, scheme, manipulation, transform } = setup()
  const ui = useUIStore()
  ui.gizmoSpace = 'local'
  ui.setWorkingCoordinateSystem(true, { x: 0, y: 0, z: 90 })
  useSettingsStore().settings.enableLimitDetection = false
  scheme.items.value = [
    makeAppItem({ internalId: 'a', groupId: 7, y: 10, rotation: { x: 0, y: 0, z: 90 } }),
    makeAppItem({ internalId: 'b', groupId: 7, y: 30 }),
  ]
  store.triggerSceneUpdate()
  const selection = useEditorSelection()
  selection.updateSelection(['b'], false, { skipGroupExpansion: true })
  manipulation.scaleSelectedItemsRelative('x', 3)
  expect(store.itemsMap.get('b')!.extra.Scale).toEqual({ X: 1, Y: 3, Z: 1 })

  selection.updateSelection(['a', 'b'], false)
  manipulation.scaleSelectedItemsRelative('x', 1.5)
  expect(store.itemsMap.get('a')!.extra.Scale).toEqual({ X: 1, Y: 1.5, Z: 1 })
  expect(store.itemsMap.get('b')!.extra.Scale).toEqual({ X: 1.5, Y: 3, Z: 1 })
  expect(transform.selectionInfo.value?.scale).toEqual({ x: 2.25, y: 1.25, z: 1 })
  expect(store.itemsMap.get('a')!.y).toBeCloseTo(0)
})

it('positions the actual Gizmo at the collection origin and commits exactly its last scale preview', async () => {
  const { store, scheme, origins, select } = setup()
  scheme.items.value = scheme.items.value.map((item) =>
    item.internalId === 'c' ? { ...item, rotation: { x: 0, y: 0, z: 90 } } : item
  )
  store.triggerSceneUpdate()
  origins.setCollectionOrigin('house', 'a')
  select('house')
  const settings = useSettingsStore().settings
  settings.enableLimitDetection = false
  settings.enableSurfaceSnap = false
  store.gizmoMode = 'scale'
  const pivot = new Object3D()
  let preview = new Map<string, Matrix4>()
  const gizmo = scope.run(() =>
    useThreeTransformGizmo(
      shallowRef(pivot),
      (matrices) => {
        preview = matrices
      },
      ref(false),
      undefined,
      undefined,
      shallowRef({ instance: { axis: 'X' } })
    )
  )!
  await nextTick()
  expect(pivot.position.x).toBe(10)
  const before = scheme.items.value
  const count = scheme.history.value!.transactionUndoStack.length
  gizmo.handleGizmoMouseDown()
  pivot.scale.x = 1.5
  await gizmo.handleGizmoChange()
  const lastX = preview.get('b')!.elements[12]
  const data = useGameDataStore()
  const geometry = {
    currentMode: settings.threeDisplayMode,
    getFurnitureSize: data.getFurnitureSize,
    getModelConfig: data.getFurnitureModelConfig,
  }
  const expectedItem = {
    ...before[1]!,
    x: 40,
    extra: { ...before[1]!.extra, Scale: { X: 1, Y: 1.5, Z: 1 } },
  }
  expect(lastX).toBeCloseTo(
    buildDisplayWorldMatrixFromItem(expectedItem, geometry).worldMatrix.elements[12]!
  )
  expect(scheme.items.value).toBe(before)
  gizmo.handleGizmoMouseUp()
  expect(store.itemsMap.get('b')!.x).toBeCloseTo(40)
  expect(
    buildDisplayWorldMatrixFromItem(store.itemsMap.get('b')!, geometry).worldMatrix.elements[12]
  ).toBeCloseTo(lastX!)
  expect(store.itemsMap.get('b')!.extra.Scale).toEqual({ X: 1, Y: 1.5, Z: 1 })
  expect(store.itemsMap.get('c')!.extra.Scale).toEqual({ X: 1.5, Y: 1, Z: 1 })
  expect(scheme.history.value!.transactionUndoStack.length).toBe(count + 1)
})

it('uses the collection reference for step repeat and never retains uncopied origin IDs across schemes', () => {
  const { store, scheme, origins, select, clipboard } = setup()
  origins.setCollectionOrigin('house', 'a')
  select('house')
  clipboard.copy()
  const result = clipboard.advancedPaste({
    mode: 'stepRepeat',
    stepRepeat: {
      repeatCount: 1,
      positionDelta: { x: 0, y: 0, z: 0 },
      rotationDelta: { x: 0, y: 0, z: 90 },
      scaleMultiplier: { x: 1, y: 1, z: 1 },
    },
  })
  const copy = scheme.collectionTree.value.nodes.find((node) => node.id === result.roots[0]!.id)!
  expect(store.itemsMap.get(copy.originItemId!)!.x).toBeCloseTo(10)
  expect(store.itemsMap.get(copy.originItemId!)!.y).toBeCloseTo(0)
  origins.setCollectionOrigin('house', 'c')
  origins.setCollectionOrigin('floor', 'a')
  const groupOnly = clipboard.buildClipboardDataFromSelection([{ kind: 'group', id: 7 }])
  const fullHouse = clipboard.buildClipboardDataFromSelection([{ kind: 'collection', id: 'house' }])
  const partialHouse = {
    ...fullHouse,
    items: fullHouse.items.filter((item) => item.internalId !== 'c'),
  }
  store.createScheme('partial target')
  clipboard.pasteItems(groupOnly, 0, 0)
  const target = store.activeScheme!
  expect(target.collectionTree.value.nodes).toEqual([])
  clipboard.pasteItems(partialHouse, 0, 0)
  expect(
    target.collectionTree.value.nodes.find((node) => node.name === 'House')!.originItemId
  ).toBeUndefined()
  const reference = target.collectionTree.value.nodes.find(
    (node) => node.name === 'Floor'
  )!.originItemId
  expect(reference).not.toBe('a')
  expect(target.items.value.some((item) => item.internalId === reference)).toBe(true)
})
