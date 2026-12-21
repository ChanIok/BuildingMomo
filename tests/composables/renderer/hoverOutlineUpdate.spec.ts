import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, markRaw, nextTick, reactive, ref, shallowRef } from 'vue'
import { BoxGeometry, InstancedMesh, MeshBasicMaterial } from 'three'
import { useThreeInstancedRenderer } from '@/composables/renderer/core'
import { makeAppItem } from '../../fixtures/item'

const mocks = vi.hoisted(() => ({
  invalidateScene: vi.fn(),
  invalidateOverlay: vi.fn(),
  outline: null as any,
  modelMeshMap: null as any,
  modelInfoMap: null as any,
  modelFallbackMesh: null as any,
  editor: null as any,
  settings: null as any,
  ui: null as any,
}))

vi.mock('@/composables/viewport/useSceneInvalidate', () => ({
  invalidateScene: mocks.invalidateScene,
  invalidateOverlay: mocks.invalidateOverlay,
}))

vi.mock('@/composables/renderer/shared/useSelectionOutline', () => ({
  useSelectionOutline: () => mocks.outline,
}))

vi.mock('@/composables/renderer/modes/useModelMode', () => ({
  useModelMode: () => ({
    meshMap: mocks.modelMeshMap,
    indexToIdMap: shallowRef(new Map<number, string>()),
    idToIndexMap: shallowRef(new Map<string, number>()),
    meshToLocalIndexMap: shallowRef(new Map()),
    internalIdToMeshInfo: mocks.modelInfoMap,
    fallbackMesh: mocks.modelFallbackMesh,
    structureChanged: true,
    matricesChanged: true,
    changedItems: [],
    isProjectionCurrent: () => true,
    rebuild: vi.fn(async () => true),
    retainItems: vi.fn(),
    clearScene: vi.fn(),
    hideInstances: vi.fn(),
    cancelPending: vi.fn(),
    setVisible: vi.fn(),
    updateMatrices: vi.fn(),
    dispose: vi.fn(),
  }),
}))

vi.mock('@/composables/renderer/modes/useBoxMode', () => ({
  useBoxMode: () => ({
    mesh: shallowRef(null),
    rebuild: vi.fn(),
    dispose: vi.fn(),
  }),
}))

vi.mock('@/composables/renderer/modes/useIconMode', () => ({
  useIconMode: () => ({
    mesh: shallowRef(null),
    currentIconNormal: ref([0, 0, 1]),
    currentIconUp: ref([0, 1, 0]),
    rebuild: vi.fn(async () => true),
    updateFacing: vi.fn(),
    dispose: vi.fn(),
  }),
}))

vi.mock('@/composables/renderer/modes/useSimpleBoxMode', () => ({
  useSimpleBoxMode: () => ({
    mesh: shallowRef(null),
    rebuild: vi.fn(),
    updateScale: vi.fn(),
    dispose: vi.fn(),
  }),
}))

vi.mock('@/stores/editorStore', () => ({
  useEditorStore: () => mocks.editor,
}))

vi.mock('@/stores/settingsStore', () => ({
  useSettingsStore: () => ({ settings: mocks.settings }),
}))

vi.mock('@/stores/uiStore', () => ({
  useUIStore: () => mocks.ui,
}))

vi.mock('@/stores/gameDataStore', () => ({
  useGameDataStore: () => ({
    furnitureDBRevision: 1,
    getFurniture: () => undefined,
  }),
}))

vi.mock('@/composables/editor/useEditorGroups', () => ({
  useEditorGroups: () => ({
    getGroupColor: () => '#ffffff',
  }),
}))

function createMockOutline(withUpdateHover: boolean) {
  const outline: Record<string, unknown> = {
    reconcileMaskMeshes: vi.fn(),
    updateMasks: vi.fn(),
    updateMatrices: vi.fn(),
    renderMaskPass: vi.fn(() => false),
    renderOverlay: vi.fn(),
    syncSceneTransform: vi.fn(),
    dispose: vi.fn(),
  }
  if (withUpdateHover) {
    outline.updateHover = vi.fn()
  }
  return outline
}

function setupSceneState(selectedCount = 100) {
  const items = Array.from({ length: selectedCount + 2 }, (_, i) =>
    makeAppItem({
      internalId: `item-${i}`,
      gameId: i < 2 ? 2001 : 1001,
    })
  )
  const itemsMap = new Map(items.map((item) => [item.internalId, item]))
  const selectedIds = new Set(items.slice(0, selectedCount).map((item) => item.internalId))

  const mesh = new InstancedMesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial(), items.length)
  mesh.count = items.length
  const meshMap = new Map<string, InstancedMesh>([['1001', mesh]])
  const infoMap = new Map(
    items.map((item, idx) => [item.internalId, { meshKey: '1001', localIndex: idx }])
  )

  mocks.modelMeshMap = shallowRef(meshMap)
  mocks.modelInfoMap = shallowRef(infoMap)
  mocks.modelFallbackMesh = shallowRef(null)

  mocks.editor = reactive({
    activeScheme: markRaw({
      id: 'scheme-1',
      items: shallowRef(items),
      selectedItemIds: shallowRef(selectedIds),
    }),
    itemsMap,
    sceneVersion: 1,
    selectionVersion: 1,
    renderItemIds: null as ReadonlySet<string> | null,
    getRenderChanges: vi.fn(() => null),
  })

  mocks.settings = reactive({
    threeDisplayMode: 'model' as const,
    threeSymbolScale: 1,
    modelAssetProfile: 'full' as const,
    materialAssetProfile: 'full' as const,
    modelGroupColorTint: false,
  })

  mocks.ui = reactive({
    sidebarHoveredGameId: null as number | null,
    alignReferenceItemId: null as string | null,
  })

  return { mesh, meshMap, infoMap, selectedIds }
}

beforeEach(() => {
  setActivePinia(createPinia())
  mocks.invalidateScene.mockReset()
  mocks.invalidateOverlay.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('useThreeInstancedRenderer model-mode hover outline fast path', () => {
  it('uses selectionOutline.updateHover for pointer hover and sidebar hover instead of updateMasks', async () => {
    const { meshMap, infoMap } = setupSceneState(500)
    mocks.outline = createMockOutline(true)

    const scope = effectScope()
    const renderer = scope.run(() => useThreeInstancedRenderer())!
    await vi.waitFor(() => expect(renderer.isInteractionReady.value).toBe(true))

    mocks.outline.updateMasks.mockClear()
    mocks.outline.updateHover.mockClear()
    mocks.invalidateScene.mockClear()
    mocks.invalidateOverlay.mockClear()

    // 1. Viewport pointer hover transition across items & empty space
    renderer.setHoveredItemId('item-500')
    expect(mocks.outline.updateHover).toHaveBeenCalledTimes(1)
    expect(mocks.outline.updateHover).toHaveBeenLastCalledWith(
      new Set(['item-500']),
      meshMap,
      infoMap,
      null
    )
    expect(mocks.outline.updateMasks).not.toHaveBeenCalled()
    expect(mocks.invalidateOverlay).toHaveBeenCalledTimes(1)
    expect(mocks.invalidateScene).not.toHaveBeenCalled()

    renderer.setHoveredItemId('item-501')
    expect(mocks.outline.updateHover).toHaveBeenCalledTimes(2)
    expect(mocks.outline.updateHover).toHaveBeenLastCalledWith(
      new Set(['item-501']),
      meshMap,
      infoMap,
      null
    )
    expect(mocks.outline.updateMasks).not.toHaveBeenCalled()

    renderer.setHoveredItemId(null)
    expect(mocks.outline.updateHover).toHaveBeenCalledTimes(3)
    expect(mocks.outline.updateHover).toHaveBeenLastCalledWith(null, meshMap, infoMap, null)
    expect(mocks.outline.updateMasks).not.toHaveBeenCalled()

    // 2. Sidebar type hover watcher also routes through updateHover without updateMasks
    mocks.outline.updateHover.mockClear()
    mocks.invalidateOverlay.mockClear()
    mocks.ui.sidebarHoveredGameId = 2001
    await nextTick()
    expect(mocks.outline.updateHover).toHaveBeenCalledTimes(1)
    expect(mocks.outline.updateHover).toHaveBeenLastCalledWith(
      new Set(['item-0', 'item-1']),
      meshMap,
      infoMap,
      null
    )
    expect(mocks.outline.updateMasks).not.toHaveBeenCalled()
    expect(mocks.invalidateOverlay).toHaveBeenCalledTimes(1)
    expect(mocks.invalidateScene).not.toHaveBeenCalled()

    mocks.ui.sidebarHoveredGameId = null
    await nextTick()
    expect(mocks.outline.updateHover).toHaveBeenCalledTimes(2)
    expect(mocks.outline.updateHover).toHaveBeenLastCalledWith(null, meshMap, infoMap, null)
    expect(mocks.outline.updateMasks).not.toHaveBeenCalled()

    // 3. Selection changes still rebuild full selection+hover masks via updateMasks
    mocks.editor.selectionVersion++
    await nextTick()
    expect(mocks.outline.updateMasks).toHaveBeenCalledTimes(1)

    scope.stop()
  })

  it('skips redundant hover outline update when clearing suppressed hover on empty space', async () => {
    setupSceneState(10)
    mocks.outline = createMockOutline(true)

    const scope = effectScope()
    const renderer = scope.run(() => useThreeInstancedRenderer())!
    await vi.waitFor(() => expect(renderer.isInteractionReady.value).toBe(true))

    // Hover item-0 (which is selected), then trigger selection watcher so item-0 becomes suppressed.
    renderer.setHoveredItemId('item-0')
    mocks.editor.selectionVersion++
    await nextTick()

    mocks.outline.updateHover.mockClear()
    mocks.invalidateOverlay.mockClear()

    // Still over suppressed item-0: ignored
    renderer.setHoveredItemId('item-0')
    expect(mocks.outline.updateHover).not.toHaveBeenCalled()
    expect(mocks.invalidateOverlay).not.toHaveBeenCalled()

    // Moving to empty space clears suppression; hoveredItemId was already null so no redundant draw
    renderer.setHoveredItemId(null)
    expect(mocks.outline.updateHover).not.toHaveBeenCalled()
    expect(mocks.invalidateOverlay).not.toHaveBeenCalled()

    // Moving back onto item-0 now shows hover outline again
    renderer.setHoveredItemId('item-0')
    expect(mocks.outline.updateHover).toHaveBeenCalledTimes(1)
    expect(mocks.invalidateOverlay).toHaveBeenCalledTimes(1)

    scope.stop()
  })

  it('falls back to selectionOutline.updateMasks when updateHover is unavailable', async () => {
    const { meshMap, infoMap, selectedIds } = setupSceneState(10)
    mocks.outline = createMockOutline(false)

    const scope = effectScope()
    const renderer = scope.run(() => useThreeInstancedRenderer())!
    await vi.waitFor(() => expect(renderer.isInteractionReady.value).toBe(true))

    mocks.outline.updateMasks.mockClear()
    mocks.invalidateOverlay.mockClear()

    renderer.setHoveredItemId('item-10')
    expect(mocks.outline.updateMasks).toHaveBeenCalledTimes(1)
    expect(mocks.outline.updateMasks).toHaveBeenLastCalledWith(
      selectedIds,
      new Set(['item-10']),
      meshMap,
      infoMap,
      null
    )
    expect(mocks.invalidateOverlay).toHaveBeenCalledTimes(1)

    mocks.ui.sidebarHoveredGameId = 2001
    await nextTick()
    expect(mocks.outline.updateMasks).toHaveBeenCalledTimes(2)
    expect(mocks.outline.updateMasks).toHaveBeenLastCalledWith(
      selectedIds,
      new Set(['item-0', 'item-1']),
      meshMap,
      infoMap,
      null
    )

    scope.stop()
  })
})
