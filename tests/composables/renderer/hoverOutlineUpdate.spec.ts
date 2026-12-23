import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, markRaw, nextTick, reactive, ref, shallowRef } from 'vue'
import {
  BoxGeometry,
  InstancedMesh,
  Matrix4,
  MeshBasicMaterial,
  OrthographicCamera,
  Raycaster,
  Sphere,
  Vector3,
} from 'three'
import { useThreeInstancedRenderer } from '@/composables/renderer/core'
import { furnitureRender } from '@/composables/renderer/furnitureRenderState'
import {
  convertColorToHex,
  getGroupColorHex,
} from '@/composables/renderer/shared/interactionColors'
import { makeAppItem } from '../../fixtures/item'

const mocks = vi.hoisted(() => ({
  invalidateScene: vi.fn(),
  invalidateOverlay: vi.fn(),
  outline: null as any,
  modelMeshMap: null as any,
  modelInfoMap: null as any,
  modelIndexToIdMap: null as any,
  modelMeshToLocalIndexMap: null as any,
  modelFallbackMesh: null as any,
  boxMesh: null as any,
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
  MODEL_FALLBACK_MESH_KEY: '-1',
  useModelMode: () => ({
    meshMap: mocks.modelMeshMap,
    indexToIdMap: mocks.modelIndexToIdMap,
    idToIndexMap: shallowRef(new Map<string, number>()),
    meshToLocalIndexMap: mocks.modelMeshToLocalIndexMap,
    internalIdToMeshInfo: mocks.modelInfoMap,
    fallbackMesh: mocks.modelFallbackMesh,
    getLayer: () => furnitureRender.value,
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
    mesh: mocks.boxMesh,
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
  const localIndexMap = new Map<number, string>()
  const globalIndexToIdMap = new Map<number, string>()
  for (let i = 0; i < items.length; i++) {
    mesh.setMatrixAt(i, new Matrix4().makeTranslation(i * 10, 0, 0))
    localIndexMap.set(i, items[i]!.internalId)
    globalIndexToIdMap.set(i, items[i]!.internalId)
  }
  const meshMap = new Map<string, InstancedMesh>([['1001', mesh]])
  const infoMap = new Map(
    items.map((item, idx) => [item.internalId, { meshKey: '1001', localIndex: idx }])
  )

  mocks.modelMeshMap = shallowRef(meshMap)
  mocks.modelInfoMap = shallowRef(infoMap)
  mocks.modelIndexToIdMap = shallowRef(globalIndexToIdMap)
  mocks.modelMeshToLocalIndexMap = shallowRef(new Map([[mesh, localIndexMap]]))
  mocks.modelFallbackMesh = shallowRef(null)
  const boxMesh = new InstancedMesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial(), items.length)
  boxMesh.count = items.length
  mocks.boxMesh = shallowRef(boxMesh)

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

  it('skips full color repaint and invalidateScene on selection change in model mode', async () => {
    const { mesh } = setupSceneState(50)
    mocks.outline = createMockOutline(true)

    const scope = effectScope()
    const renderer = scope.run(() => useThreeInstancedRenderer())!
    await vi.waitFor(() => expect(renderer.isInteractionReady.value).toBe(true))

    const setColorSpy = vi.spyOn(mesh, 'setColorAt')
    mocks.outline.updateMasks.mockClear()
    mocks.invalidateScene.mockClear()
    mocks.invalidateOverlay.mockClear()

    mocks.editor.activeScheme.selectedItemIds.value = new Set(['item-0'])
    mocks.editor.selectionVersion++
    await nextTick()

    expect(mocks.outline.updateMasks).toHaveBeenCalledTimes(1)
    expect(mocks.invalidateOverlay).toHaveBeenCalledTimes(1)
    expect(mocks.invalidateScene).not.toHaveBeenCalled()
    expect(setColorSpy).not.toHaveBeenCalled()

    scope.stop()
  })

  it('updates only changed slots incrementally on small selection delta in box mode', async () => {
    setupSceneState(20)
    mocks.settings.threeDisplayMode = 'box'
    mocks.outline = createMockOutline(true)

    const scope = effectScope()
    const renderer = scope.run(() => useThreeInstancedRenderer())!
    await vi.waitFor(() => expect(renderer.isInteractionReady.value).toBe(true))

    const boxMesh = mocks.boxMesh.value as InstancedMesh
    const setColorSpy = vi.spyOn(boxMesh, 'setColorAt')
    const addRangeSpy = vi.spyOn(boxMesh.instanceColor!, 'addUpdateRange')
    mocks.invalidateScene.mockClear()

    // Select 1 additional item out of 22 total (delta=1 <= floor(22/4)=5).
    const nextSelected = new Set(mocks.editor.activeScheme.selectedItemIds.value)
    nextSelected.add('item-20')
    mocks.editor.activeScheme.selectedItemIds.value = nextSelected
    mocks.editor.selectionVersion++
    await nextTick()

    expect(setColorSpy).toHaveBeenCalledTimes(1)
    expect(addRangeSpy).toHaveBeenCalledWith(20 * 3, 3)
    expect(mocks.invalidateScene).toHaveBeenCalledTimes(1)

    scope.stop()
  })

  it('projects region candidates inline and frustum-culls offscreen batches', async () => {
    const { mesh } = setupSceneState(3)
    mesh.boundingSphere = new Sphere(new Vector3(10, 0, 0), 50)
    mesh.frustumCulled = true

    // Add an offscreen batch whose bounding sphere lies outside the camera frustum.
    const offscreenMesh = new InstancedMesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial(), 1)
    offscreenMesh.count = 1
    offscreenMesh.setMatrixAt(0, new Matrix4().makeTranslation(5000, 0, 0))
    offscreenMesh.boundingSphere = new Sphere(new Vector3(5000, 0, 0), 5)
    offscreenMesh.frustumCulled = true
    mocks.modelMeshMap.value.set('9999', offscreenMesh)
    mocks.modelMeshToLocalIndexMap.value.set(offscreenMesh, new Map([[0, 'offscreen-item']]))
    mocks.outline = createMockOutline(true)

    const scope = effectScope()
    const renderer = scope.run(() => useThreeInstancedRenderer())!
    await vi.waitFor(() => expect(renderer.isInteractionReady.value).toBe(true))

    const camera = new OrthographicCamera(-500, 500, 500, -500, 1, 2000)
    camera.position.set(0, 0, 1000)
    camera.lookAt(0, 0, 0)
    camera.updateMatrixWorld(true)

    const visited: Array<{ id: string; x: number; y: number }> = []
    renderer.interactionAdapter.value.forEachRegionCenterCandidate(
      camera,
      { width: 1000, height: 1000 },
      ({ internalId, center }) => {
        visited.push({ id: internalId, x: center.x, y: center.y })
      }
    )

    expect(visited.some((v) => v.id === 'offscreen-item')).toBe(false)
    expect(visited.find((v) => v.id === 'item-0')).toEqual({ id: 'item-0', x: 500, y: 500 })
    expect(visited.find((v) => v.id === 'item-1')).toEqual({ id: 'item-1', x: 510, y: 500 })

    scope.stop()
  })

  it('computes cached numeric group colors matching useEditorGroups.getGroupColor', async () => {
    const prevEditor = mocks.editor
    const prevUi = mocks.ui
    mocks.editor = reactive({
      activeScheme: ref(null),
      itemsMap: ref(new Map()),
      groupsMap: ref(new Map()),
    })
    mocks.ui = reactive({})
    try {
      const { useEditorGroups } = await vi.importActual<
        typeof import('@/composables/editor/useEditorGroups')
      >('@/composables/editor/useEditorGroups')
      const { getGroupColor } = useEditorGroups()

      for (const groupId of [1, 2, 7, 42, 128, 520, 9999]) {
        const expected = convertColorToHex(getGroupColor(groupId))
        expect(getGroupColorHex(groupId)).toBe(expected)
        // Second call hits cache identically.
        expect(getGroupColorHex(groupId)).toBe(expected)
      }
    } finally {
      mocks.editor = prevEditor
      mocks.ui = prevUi
    }
  })

  it('routes pickAsync fallbackMesh with count > 256 through async time-sliced picking and picks nearer hit', async () => {
    setupSceneState(2)
    mocks.outline = createMockOutline(true)

    const fallbackCount = 260
    const fallbackMesh = new InstancedMesh(
      new BoxGeometry(20, 20, 20),
      new MeshBasicMaterial(),
      fallbackCount
    )
    fallbackMesh.count = fallbackCount
    fallbackMesh.visible = true
    const fbIndexMap = new Map<number, string>()
    for (let i = 0; i < fallbackCount; i++) {
      // Place instance 259 directly at origin along the ray; others off to the side.
      const x = i === 259 ? 0 : 10000 + i * 30
      fallbackMesh.setMatrixAt(i, new Matrix4().makeTranslation(x, 0, 0))
      fbIndexMap.set(i, `fb-${i}`)
    }
    fallbackMesh.computeBoundingSphere()

    mocks.modelFallbackMesh = shallowRef(fallbackMesh)
    mocks.modelMeshToLocalIndexMap.value.set(fallbackMesh, fbIndexMap)

    const prevRender = furnitureRender.value
    furnitureRender.value = {
      pick: vi.fn(() => [{ instanceId: 0, id: 'layer-far', distance: 500 }]),
    } as any

    const scope = effectScope()
    try {
      const renderer = scope.run(() => useThreeInstancedRenderer())!
      await vi.waitFor(() => expect(renderer.isInteractionReady.value).toBe(true))

      const raycaster = new Raycaster(new Vector3(0, 0, 100), new Vector3(0, 0, -1))
      const hit = await renderer.interactionAdapter.value.pickAsync(raycaster)

      expect(hit).not.toBeNull()
      expect(hit!.internalId).toBe('fb-259')
      expect(hit!.instanceId).toBe(259)
      expect(hit!.distance).toBeLessThan(100)
    } finally {
      furnitureRender.value = prevRender
      scope.stop()
    }
  })

  it('excludes spline:* keys from model marquee candidates and derives isNativeSlidePathActive from live layer config', async () => {
    const { mesh } = setupSceneState(1)
    mesh.boundingSphere = new Sphere(new Vector3(0, 0, 0), 50)
    mesh.frustumCulled = false

    const splineMesh = new InstancedMesh(new BoxGeometry(10, 10, 10), new MeshBasicMaterial(), 1)
    splineMesh.count = 1
    splineMesh.setMatrixAt(0, new Matrix4().makeTranslation(0, 0, 0))
    mocks.modelMeshMap.value.set('spline:slide-1', splineMesh)
    mocks.modelMeshToLocalIndexMap.value.set(splineMesh, new Map([[0, 'slide-1']]))
    mocks.outline = createMockOutline(true)

    const prevRender = furnitureRender.value
    furnitureRender.value = {
      getConfig: (id: number) => (id === 1170000618 ? { id } : undefined),
    } as any

    const scope = effectScope()
    try {
      const renderer = scope.run(() => useThreeInstancedRenderer())!
      await vi.waitFor(() => expect(renderer.isInteractionReady.value).toBe(true))

      expect(renderer.isNativeSlidePathActive.value).toBe(true)

      const camera = new OrthographicCamera(-500, 500, 500, -500, 1, 2000)
      camera.position.set(0, 0, 1000)
      camera.lookAt(0, 0, 0)
      camera.updateMatrixWorld(true)

      const visitedIds: string[] = []
      renderer.interactionAdapter.value.forEachRegionCenterCandidate(
        camera,
        { width: 1000, height: 1000 },
        ({ internalId }) => visitedIds.push(internalId)
      )

      expect(visitedIds).toContain('item-0')
      expect(visitedIds).not.toContain('slide-1')
    } finally {
      furnitureRender.value = prevRender
      splineMesh.geometry.dispose()
      ;(splineMesh.material as MeshBasicMaterial).dispose()
      splineMesh.dispose()
      scope.stop()
    }
  })

  it('syncs setVfxSuspended and setDraggedIds on transform drag start, spline point drag, drag end, and mode switch cleanup', async () => {
    const { selectedIds } = setupSceneState(2)
    mocks.ui.activeSlidePathPoint = null
    mocks.outline = createMockOutline(true)

    const setVfxSuspended = vi.fn()
    const setDraggedIds = vi.fn()
    const prevRender = furnitureRender.value
    furnitureRender.value = { setVfxSuspended, setDraggedIds } as any

    const isTransformDragging = ref(false)
    const scope = effectScope()
    try {
      const renderer = scope.run(() => useThreeInstancedRenderer(isTransformDragging))!
      await vi.waitFor(() => expect(renderer.isInteractionReady.value).toBe(true))

      setVfxSuspended.mockClear()
      setDraggedIds.mockClear()

      // 1. Whole-selection drag sends selectedItemIds to setDraggedIds and suspends VFX.
      isTransformDragging.value = true
      expect(setVfxSuspended).toHaveBeenCalledExactlyOnceWith(true)
      expect(setDraggedIds).toHaveBeenCalledExactlyOnceWith(selectedIds)

      // 2. Ending drag resets both to false / null.
      setVfxSuspended.mockClear()
      setDraggedIds.mockClear()
      isTransformDragging.value = false
      expect(setVfxSuspended).toHaveBeenCalledExactlyOnceWith(false)
      expect(setDraggedIds).toHaveBeenCalledExactlyOnceWith(null)

      // 3. Spline control-point drag sends [activeSlidePathPoint.itemId] instead of full selection.
      setVfxSuspended.mockClear()
      setDraggedIds.mockClear()
      mocks.ui.activeSlidePathPoint = { itemId: 'slide-9', pointIndex: 1 }
      isTransformDragging.value = true
      expect(setVfxSuspended).toHaveBeenCalledExactlyOnceWith(true)
      expect(setDraggedIds).toHaveBeenCalledExactlyOnceWith(['slide-9'])

      // 4. Switching display mode triggers invalidateVisibleInstances and resets drag state cleanly.
      setVfxSuspended.mockClear()
      setDraggedIds.mockClear()
      mocks.settings.threeDisplayMode = 'box'
      expect(setVfxSuspended).toHaveBeenCalledWith(false)
      expect(setDraggedIds).toHaveBeenCalledWith(null)
    } finally {
      furnitureRender.value = prevRender
      scope.stop()
    }
  })
})
