import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Box3, Matrix4, Object3D, Vector3 } from 'three'
import type { AppItem } from '@/types/editor'

// gizmoSnapEngine 通过参数接收 store，但 matrixTransform 内部仍会取 pinia store 查家具尺寸。
// 这里统一给出确定性数据，避免测试依赖 public/assets 下的真实游戏数据。
const hoisted = vi.hoisted(() => ({
  modelBox: null as Box3 | null,
  gameData: {
    getFurnitureSize: (): [number, number, number] | null => [100, 100, 10],
    getFurnitureModelConfig: (): { meshes?: unknown[] } | null => null,
  },
}))

vi.mock('@/stores/gameDataStore', () => ({
  useGameDataStore: () => hoisted.gameData,
}))

vi.mock('@/composables/renderer/useThreeModelManager', () => ({
  getThreeModelManager: () => ({
    getModelBoundingBox: () => hoisted.modelBox,
  }),
}))

const { matrixTransform } = await import('@/lib/transform/matrixTransform')
const { createGizmoSnapEngine, SpatialSnapGrid } =
  await import('@/composables/viewport/gizmo/gizmoSnapEngine')

function item(id: string, x: number, y = 0, gameId = 1): AppItem {
  return {
    internalId: id,
    gameId,
    instanceId: 1,
    x,
    y,
    z: 0,
    rotation: { x: 0, y: 0, z: 0 },
    groupId: 0,
    extra: { Scale: { X: 1, Y: 1, Z: 1 }, AttachID: 0 },
  }
}

function engineFixture(mode: 'box' | 'model' = 'box', modelBox: Box3 | null = null) {
  hoisted.modelBox = modelBox
  hoisted.gameData.getFurnitureModelConfig = () => (modelBox ? { meshes: [{}] } : null)

  const gameDataStore = hoisted.gameData
  const items = [item('m', -160), item('m2', -160, 100), item('t', 0), item('t2', 0, 100)]
  const scheme = {
    items: { value: items },
    selectedItemIds: { value: new Set(['m', 'm2']) },
  } as any

  const hidden = new Set<string>()
  const editorStore = {
    gizmoMode: 'translate',
    isItemVisible: (id: string) => !hidden.has(id),
  } as any
  const settingsStore = {
    settings: { threeDisplayMode: mode, enableSurfaceSnap: true, surfaceSnapThreshold: 20 },
  } as any

  let disabled = false
  const pivot = new Object3D()
  const controls = { axis: 'X' }

  const engine = createGizmoSnapEngine({
    editorStore,
    settingsStore,
    gameDataStore: gameDataStore as any,
    pivotRef: { value: pivot } as any,
    transformRef: { value: { instance: controls } } as any,
    isSnapTemporarilyDisabled: () => disabled,
  })

  const prepare = () => {
    const start = new Map(
      items
        .filter((i) => scheme.selectedItemIds.value.has(i.internalId))
        .map((i) => [i.internalId, matrixTransform.buildWorldMatrixFromItem(i, !!modelBox)])
    )
    engine.prepareCollisionData(scheme, start)
    return start
  }

  const start = prepare()
  const translate = (x: number) =>
    new Map(
      [...start].map(([id, matrix]) => [
        id,
        new Matrix4().makeTranslation(x, 0, 0).multiply(matrix),
      ])
    )

  return {
    engine,
    hidden,
    start,
    translate,
    items,
    scheme,
    prepare,
    controls,
    settingsStore,
    disable: (value: boolean) => {
      disabled = value
    },
  }
}

function near(actual: number, expected: number) {
  expect(Math.abs(actual - expected)).toBeLessThan(1e-6)
}

describe('createGizmoSnapEngine', () => {
  it('does not snap against invisible groups', () => {
    const fixture = engineFixture()
    fixture.hidden.add('t')
    fixture.hidden.add('t2')
    fixture.prepare()
    const raw = fixture.translate(50)
    expect(fixture.engine.applyCollisionSnap(raw)).toBe(raw)
  })

  beforeEach(() => {
    hoisted.modelBox = null
    hoisted.gameData.getFurnitureSize = () => [100, 100, 10]
    hoisted.gameData.getFurnitureModelConfig = () => null
  })

  it('对所有选中矩阵施加同一位移，不修改输入和存档', () => {
    const fixture = engineFixture()
    const original = JSON.stringify(fixture.items)
    const raw = fixture.translate(50)
    const before = JSON.stringify([...raw])

    const result = fixture.engine.applyCollisionSnap(raw)
    near(result.get('m')!.elements[12]!, -100)
    near(result.get('m2')!.elements[12]!, -100)
    near(result.get('m2')!.elements[13]! - result.get('m')!.elements[13]!, -100)

    expect(JSON.stringify([...raw])).toBe(before)
    expect(JSON.stringify(fixture.items)).toBe(original)

    // 重复以同一个原始拖拽位置求解不会累积；后续拖动能释放。
    near(fixture.engine.applyCollisionSnap(raw).get('m')!.elements[12]!, -100)
    const far = fixture.translate(10)
    expect(fixture.engine.applyCollisionSnap(far)).toBe(far)
  })

  it('Ctrl 临时禁用清除保持状态，松开后只按进入阈值重新捕获', () => {
    const fixture = engineFixture()
    fixture.engine.applyCollisionSnap(fixture.translate(50))
    near(fixture.engine.applyCollisionSnap(fixture.translate(35)).get('m')!.elements[12]!, -100)

    fixture.disable(true)
    const raw = fixture.translate(35)
    expect(fixture.engine.applyCollisionSnap(raw)).toBe(raw)

    fixture.disable(false)
    expect(fixture.engine.applyCollisionSnap(raw)).toBe(raw)
  })

  it('拖拽中关闭边角吸附立即释放错层边缘，再开启可重新捕获', () => {
    const fixture = engineFixture()
    fixture.scheme.items.value = fixture.items.map((item) =>
      item.internalId.startsWith('t') ? { ...item, z: 10 } : item
    )
    fixture.prepare()
    const raw = fixture.translate(50)
    near(fixture.engine.applyCollisionSnap(raw).get('m')!.elements[12]!, -100)
    fixture.settingsStore.settings.allowEdgeSnap = false
    expect(fixture.engine.applyCollisionSnap(raw)).toBe(raw)
    fixture.settingsStore.settings.allowEdgeSnap = true
    near(fixture.engine.applyCollisionSnap(raw).get('m')!.elements[12]!, -100)
  })

  it('模型包围盒偏心、模型回退和普通盒子采用一致的动静边界', () => {
    const cases: Array<['box' | 'model', Box3 | null]> = [
      ['box', null],
      ['model', null],
      ['model', new Box3(new Vector3(-30, -50, 7), new Vector3(70, 50, 17))],
    ]

    for (const [mode, modelBox] of cases) {
      const fixture = engineFixture(mode, modelBox)
      near(fixture.engine.applyCollisionSnap(fixture.translate(50)).get('m')!.elements[12]!, -100)
    }
  })

  it('重新准备选择及清理会话不沿用旧 ID 或目标', () => {
    const fixture = engineFixture()
    fixture.engine.applyCollisionSnap(fixture.translate(50))

    fixture.scheme.selectedItemIds.value = new Set(['t', 't2'])
    const start = fixture.prepare()
    const raw = new Map(
      [...start].map(([id, matrix]) => [
        id,
        new Matrix4().makeTranslation(-50, 0, 0).multiply(matrix),
      ])
    )

    near(fixture.engine.applyCollisionSnap(raw).get('t')!.elements[12]!, -60)

    fixture.engine.clearCollisionData()
    expect(fixture.engine.applyCollisionSnap(raw)).toBe(raw)
  })

  it('SpatialSnapGrid indexes multi-cell bodies, deduplicates queries, and rejects distant bounds in O(1)', () => {
    const grid = new SpatialSnapGrid(400)
    const makeBody = (id: string, x: number, y: number, half = 60) => {
      const bounds = new Box3(
        new Vector3(x - half, y - half, 0),
        new Vector3(x + half, y + half, 100)
      )
      return { id, obb: null as any, bounds }
    }

    // Spanning cell boundary at x=400 inserts into multiple cells; query must deduplicate.
    const straddler = makeBody('straddle', 400, 400, 120)
    const farAway = makeBody('far', 10000, 10000, 50)
    grid.insert(straddler)
    grid.insert(farAway)
    for (let i = 0; i < 400; i++) {
      grid.insert(makeBody(`bg-${i}`, -8000 + (i % 20) * 300, -8000 + Math.floor(i / 20) * 300, 40))
    }

    const nearHits = grid.query(new Box3(new Vector3(320, 320, 0), new Vector3(480, 480, 100)), 20)
    expect(nearHits.map((b) => b.id)).toEqual(['straddle'])

    const emptyHits = grid.query(
      new Box3(new Vector3(5000, 5000, 0), new Vector3(5100, 5100, 100)),
      20
    )
    expect(emptyHits).toHaveLength(0)

    grid.clear()
    expect(grid.size).toBe(0)
  })

  it('SpatialSnapGrid numeric cell keys support negative/positive coordinates and excludeIds filtering', () => {
    const grid = new SpatialSnapGrid(400)
    const makeBody = (id: string, x: number, y: number, half = 50) => ({
      id,
      obb: null as any,
      bounds: new Box3(new Vector3(x - half, y - half, 0), new Vector3(x + half, y + half, 100)),
    })

    grid.insert(makeBody('neg', -250000, -180000))
    grid.insert(makeBody('pos', 250000, 180000))
    grid.insert(makeBody('origin-a', 0, 0))
    grid.insert(makeBody('origin-b', 40, 0))

    expect(
      grid
        .query(new Box3(new Vector3(-250020, -180020, 0), new Vector3(-249980, -179980, 100)), 10)
        .map((b) => b.id)
    ).toEqual(['neg'])
    expect(
      grid
        .query(new Box3(new Vector3(249980, 179980, 0), new Vector3(250020, 180020, 100)), 10)
        .map((b) => b.id)
    ).toEqual(['pos'])

    const exclude = new Set(['origin-a'])
    expect(
      grid
        .query(new Box3(new Vector3(-10, -10, 0), new Vector3(10, 10, 100)), 10, exclude)
        .map((b) => b.id)
    ).toEqual(['origin-b'])
    expect(
      grid.hasNearbyTarget(
        new Box3(new Vector3(-10, -10, 0), new Vector3(10, 10, 100)),
        10,
        new Set(['origin-a', 'origin-b'])
      )
    ).toBe(false)
  })

  it('caches static SpatialSnapGrid across drags and invalidates on sceneVersion or hiddenGroupIds change', () => {
    const sizeSpy = vi.spyOn(hoisted.gameData, 'getFurnitureSize')
    const items = [item('m', -160), item('t', 0)]
    const scheme = {
      items: { value: items },
      selectedItemIds: { value: new Set(['m']) },
    } as any
    const editorStore = {
      gizmoMode: 'translate',
      sceneVersion: 1,
      effectiveHiddenGroupIds: new Set<number>(),
      isItemVisible: (id: string) => !(id === 't' && editorStore.effectiveHiddenGroupIds.has(1)),
    } as any
    const settingsStore = {
      settings: { threeDisplayMode: 'box', enableSurfaceSnap: true, surfaceSnapThreshold: 20 },
    } as any
    const pivot = new Object3D()
    const engine = createGizmoSnapEngine({
      editorStore,
      settingsStore,
      gameDataStore: hoisted.gameData as any,
      pivotRef: { value: pivot } as any,
      transformRef: { value: { instance: { axis: 'X' } } } as any,
      isSnapTemporarilyDisabled: () => false,
    })

    const startM = new Map([['m', matrixTransform.buildWorldMatrixFromItem(items[0]!, false)]])

    // First drag builds static OBBs for both items.
    sizeSpy.mockClear()
    engine.prepareCollisionData(scheme, startM)
    const firstBuildCalls = sizeSpy.mock.calls.length
    expect(firstBuildCalls).toBeGreaterThan(0)

    // Ending and restarting drag with unchanged sceneVersion/hiddenGroupIds reuses cached grid (0 OBB rebuilds).
    engine.clearCollisionData()
    sizeSpy.mockClear()
    engine.prepareCollisionData(scheme, startM)
    expect(sizeSpy).not.toHaveBeenCalled()

    const moved = new Map([
      ['m', new Matrix4().makeTranslation(50, 0, 0).multiply(startM.get('m')!)],
    ])
    near(engine.applyCollisionSnap(moved).get('m')!.elements[12]!, -100)

    // Changing hiddenGroupIds invalidates cache and removes hidden target.
    editorStore.effectiveHiddenGroupIds = new Set([1])
    engine.prepareCollisionData(scheme, startM)
    expect(sizeSpy).toHaveBeenCalled()
    expect(engine.applyCollisionSnap(moved)).toBe(moved)

    // Changing sceneVersion also invalidates cache.
    sizeSpy.mockClear()
    editorStore.effectiveHiddenGroupIds = new Set<number>()
    editorStore.sceneVersion = 2
    engine.prepareCollisionData(scheme, startM)
    expect(sizeSpy).toHaveBeenCalled()
    near(engine.applyCollisionSnap(moved).get('m')!.elements[12]!, -100)

    engine.dispose()
  })

  it('incrementally updates moved and removed items via SpatialSnapGrid and getRenderChanges in O(|changes|)', () => {
    const moving = item('m', -100, 0)
    const staticA = item('a', 100, 0)
    const staticB = item('b', 800, 0)
    const itemsRef = { value: [moving, staticA, staticB] as AppItem[] }
    const selectedIds = { value: new Set(['m']) }

    const getRenderChanges = vi.fn<
      (schemeId: string, fromVersion: number) => Map<string, AppItem | null> | null
    >(() => null)
    const editorStore = {
      gizmoMode: 'translate' as const,
      sceneVersion: 1,
      effectiveHiddenGroupIds: new Set<number>(),
      isItemVisible: () => true,
      getRenderChanges,
    }
    const sizeSpy = vi.fn(() => [100, 100, 100] as [number, number, number])
    const gameDataStore = {
      furnitureDBRevision: 1,
      getFurnitureSize: sizeSpy,
      getFurnitureModelConfig: () => null,
    }
    const settingsStore = {
      settings: {
        enableSurfaceSnap: true,
        surfaceSnapThreshold: 20,
        allowEdgeSnap: false,
        threeDisplayMode: 'box' as const,
      },
    }
    const pivot = new Object3D()
    pivot.updateMatrixWorld(true)

    const engine = createGizmoSnapEngine({
      editorStore: editorStore as never,
      gameDataStore: gameDataStore as never,
      settingsStore: settingsStore as never,
      pivotRef: { value: pivot } as any,
      transformRef: { value: { axis: 'X' } } as any,
      isSnapTemporarilyDisabled: () => false,
    })

    const scheme = {
      id: 'scheme-inc',
      items: itemsRef,
      selectedItemIds: selectedIds,
    } as any
    const startM = new Map([['m', new Matrix4().makeTranslation(-100, 0, 0)]])

    // Initial full build builds OBBs for all 3 items.
    sizeSpy.mockClear()
    engine.prepareCollisionData(scheme, startM)
    expect(sizeSpy).toHaveBeenCalledTimes(3)

    // Move staticA from x=100 to x=140 and remove staticB: incremental update must build ONLY 1 OBB.
    const movedStaticA = item('a', 140, 0)
    itemsRef.value = [moving, movedStaticA]
    editorStore.sceneVersion = 2
    getRenderChanges.mockReturnValue(
      new Map<string, AppItem | null>([
        ['a', movedStaticA],
        ['b', null],
      ])
    )

    sizeSpy.mockClear()
    engine.prepareCollisionData(scheme, startM)
    expect(getRenderChanges).toHaveBeenCalledWith('scheme-inc', 1)
    expect(sizeSpy).toHaveBeenCalledTimes(1)

    // Snap target now sits at x=140 (edge x=90) -> moving box (half=50) snaps to x=40.
    const movedNearNew = new Map([
      ['m', new Matrix4().makeTranslation(135, 0, 0).multiply(startM.get('m')!)],
    ])
    near(engine.applyCollisionSnap(movedNearNew).get('m')!.elements[12]!, 40)

    engine.dispose()
  })

  it('rebuilds the static snap grid when background edits replace scheme.items.value without advancing sceneVersion or recording render changes', () => {
    const moving = item('m', -100, 0)
    const staticA = item('a', 100, 0)
    const itemsRef = { value: [moving, staticA] as AppItem[] }
    const selectedIds = { value: new Set(['m']) }

    const getRenderChanges = vi.fn(() => new Map<string, AppItem | null>())
    const editorStore = {
      gizmoMode: 'translate' as const,
      sceneVersion: 5,
      effectiveHiddenGroupIds: new Set<number>(),
      isItemVisible: () => true,
      getRenderChanges,
    }
    const sizeSpy = vi.fn(() => [100, 100, 100] as [number, number, number])
    const gameDataStore = {
      furnitureDBRevision: 1,
      getFurnitureSize: sizeSpy,
      getFurnitureModelConfig: () => null,
    }
    const settingsStore = {
      settings: {
        enableSurfaceSnap: true,
        surfaceSnapThreshold: 20,
        allowEdgeSnap: false,
        threeDisplayMode: 'box' as const,
      },
    }
    const pivot = new Object3D()
    pivot.updateMatrixWorld(true)

    const engine = createGizmoSnapEngine({
      editorStore: editorStore as never,
      gameDataStore: gameDataStore as never,
      settingsStore: settingsStore as never,
      pivotRef: { value: pivot } as any,
      transformRef: { value: { axis: 'X' } } as any,
      isSnapTemporarilyDisabled: () => false,
    })

    const scheme = {
      id: 'scheme-bg-edit',
      items: itemsRef,
      selectedItemIds: selectedIds,
    } as any
    const startM = new Map([['m', new Matrix4().makeTranslation(-100, 0, 0)]])

    engine.prepareCollisionData(scheme, startM)
    expect(sizeSpy).toHaveBeenCalledTimes(2)

    // Background edit moves staticA to x=260 while sceneVersion stays 5 (and getRenderChanges returns empty Map).
    itemsRef.value = [moving, item('a', 260, 0)]
    sizeSpy.mockClear()
    engine.prepareCollisionData(scheme, startM)
    expect(sizeSpy).toHaveBeenCalledTimes(2)

    // Old position x=100 (snap edge x=0) must no longer attract moving item.
    const movedNearOld = new Map([
      ['m', new Matrix4().makeTranslation(95, 0, 0).multiply(startM.get('m')!)],
    ])
    expect(engine.applyCollisionSnap(movedNearOld)).toBe(movedNearOld)

    // New position x=260 (edge x=210) attracts moving box (half=50) to x=160.
    const movedNearNew = new Map([
      ['m', new Matrix4().makeTranslation(255, 0, 0).multiply(startM.get('m')!)],
    ])
    near(engine.applyCollisionSnap(movedNearNew).get('m')!.elements[12]!, 160)

    // Even if sceneVersion bumps while getRenderChanges returns empty Map for a replaced items array, full rebuild runs.
    itemsRef.value = [moving, item('a', 340, 0)]
    editorStore.sceneVersion = 6
    sizeSpy.mockClear()
    engine.prepareCollisionData(scheme, startM)
    expect(sizeSpy).toHaveBeenCalledTimes(2)

    const movedNearThird = new Map([
      ['m', new Matrix4().makeTranslation(335, 0, 0).multiply(startM.get('m')!)],
    ])
    near(engine.applyCollisionSnap(movedNearThird).get('m')!.elements[12]!, 240)

    engine.dispose()
  })
})
