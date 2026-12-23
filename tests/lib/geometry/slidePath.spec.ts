import { describe, expect, it } from 'vitest'
import {
  getSlidePathLocalPoints,
  getSlidePathPoints,
  getSlidePathWorldPoint,
  normalizeSlidePathTempInfo,
  reconcileSlidePathTempInfo,
  roundSlidePathCoordinate,
  sameSlidePathPoints,
  SLIDE_PATH_GAME_ID,
  withSlidePathLocalPointValue,
  withSlidePathPoints,
  withSlidePathWorldPoint,
} from '@/lib/geometry/slidePath'
import { makeAppItem } from '../../fixtures/item'

function makeSlidePathItem(points: number[][], overrides: Parameters<typeof makeAppItem>[0] = {}) {
  return makeAppItem({
    gameId: SLIDE_PATH_GAME_ID,
    ...overrides,
    extra: {
      ...(overrides.extra ?? {}),
      TempInfo: {
        ...(overrides.extra?.TempInfo ?? {}),
        points,
      },
    },
  })
}

describe('slidePath integer node constraints', () => {
  it('roundSlidePathCoordinate 四舍五入并消除 -0', () => {
    expect(roundSlidePathCoordinate(10.4)).toBe(10)
    expect(roundSlidePathCoordinate(10.5)).toBe(11)
    expect(roundSlidePathCoordinate(-10.6)).toBe(-11)
    expect(Object.is(roundSlidePathCoordinate(-0.2), 0)).toBe(true)
    expect(Object.is(roundSlidePathCoordinate(-0), 0)).toBe(true)
  })

  it('读取与写入节点时均规范化为整数且避免 -0', () => {
    const dirty = makeSlidePathItem([
      [-0.2, 0.3, -0.4],
      [12.6, -45.4, 99.5],
    ])

    expect(getSlidePathPoints(dirty)).toEqual([
      [0, 0, 0],
      [13, -45, 100],
    ])
    expect(Object.is(getSlidePathPoints(dirty)[0]![0], 0)).toBe(true)

    const localPoints = getSlidePathLocalPoints(dirty)
    expect(localPoints).toEqual([
      [0, 0, 0],
      [-45, -13, 100],
    ])
    expect(Object.is(localPoints[0]![1], 0)).toBe(true)

    const written = withSlidePathPoints(dirty, [
      [-0.1, 0.1, 0],
      [100.6, -20.4, 3.5],
    ])
    expect(written.extra.TempInfo?.points).toEqual([
      [0, 0, 0],
      [101, -20, 4],
    ])
    expect(Object.is(written.extra.TempInfo?.points[0][0], 0)).toBe(true)
  })

  it('侧边栏单轴写入四舍五入，取整后未变化时返回原引用', () => {
    const item = makeSlidePathItem([
      [0, 0, 0],
      [-100, 200, 50],
    ])

    // 局部坐标为 [200, 100, 50]；输入 200.3 取整后仍为 200
    expect(withSlidePathLocalPointValue(item, 1, 0, 200.3)).toBe(item)

    const updated = withSlidePathLocalPointValue(item, 1, 0, 200.6)
    expect(updated).not.toBe(item)
    expect(updated?.extra.TempInfo?.points).toEqual([
      [0, 0, 0],
      [-100, 201, 50],
    ])
  })

  it('家具带小数位置与旋转时，Gizmo 世界坐标回写仍保持节点整数且不改家具位置', () => {
    const item = makeSlidePathItem(
      [
        [0, 0, 0],
        [0, 400, 0],
      ],
      {
        x: 123.45,
        y: -67.89,
        z: 10.25,
        rotation: { x: 0, y: 0, z: 37.5 },
      }
    )

    const startWorld = getSlidePathWorldPoint(item, 1)!
    // 微移不到 0.5 单位，取整后回到原节点，返回原引用
    const tinyMoved = withSlidePathWorldPoint(item, 1, {
      x: startWorld.x + 0.2,
      y: startWorld.y - 0.1,
      z: startWorld.z + 0.2,
    })
    expect(tinyMoved).toBe(item)

    const dragged = withSlidePathWorldPoint(item, 1, {
      x: startWorld.x + 150.7,
      y: startWorld.y - 80.3,
      z: startWorld.z + 25.6,
    })
    expect(dragged).not.toBeNull()
    expect(dragged).not.toBe(item)
    // 家具本身小数位置保持不变
    expect(dragged!.x).toBe(123.45)
    expect(dragged!.y).toBe(-67.89)
    expect(dragged!.z).toBe(10.25)

    const nextPoint = dragged!.extra.TempInfo?.points[1] as number[]
    expect(nextPoint.every((coord) => Number.isInteger(coord))).toBe(true)
    expect(nextPoint[2]).toBe(26)
  })

  it('normalizeSlidePathTempInfo 保留其他字段，已为整数时返回原引用', () => {
    const clean = {
      custom: 'keep',
      points: [
        [0, 0, 0],
        [100, -200, 30],
      ],
    }
    expect(normalizeSlidePathTempInfo(clean)).toBe(clean)

    const dirty = {
      custom: 'keep',
      points: [
        [0.2, -0.3, 0],
        [100.6, -200.4, 30.5],
      ],
    }
    const normalized = normalizeSlidePathTempInfo(dirty)
    expect(normalized).not.toBe(dirty)
    expect(normalized).toEqual({
      custom: 'keep',
      points: [
        [0, 0, 0],
        [101, -200, 31],
      ],
    })
    // 不原地修改入参
    expect(dirty.points[1]).toEqual([100.6, -200.4, 30.5])
  })

  it('reconcileSlidePathTempInfo 切换进出飞花道时初始化或清理 points，sameSlidePathPoints 区分类型变化', () => {
    const intoSlide = reconcileSlidePathTempInfo(1001, SLIDE_PATH_GAME_ID, { flag: 1 })
    expect(intoSlide).toEqual({
      flag: 1,
      points: [
        [0, 0, 0],
        [0, 400, 0],
      ],
    })
    const existingValid = {
      flag: 1,
      points: [
        [0, 0, 0],
        [0, 800, 0],
      ],
    }
    expect(reconcileSlidePathTempInfo(1001, SLIDE_PATH_GAME_ID, existingValid)).toBe(existingValid)

    const outOfSlide = reconcileSlidePathTempInfo(SLIDE_PATH_GAME_ID, 1001, intoSlide)
    expect(outOfSlide).toEqual({ flag: 1 })
    expect('points' in (outOfSlide ?? {})).toBe(false)

    const normal = makeAppItem({ gameId: 1001 })
    const road = makeSlidePathItem([
      [0, 0, 0],
      [0, 400, 0],
    ])
    expect(sameSlidePathPoints(normal, road)).toBe(false)
    expect(sameSlidePathPoints(road, normal)).toBe(false)
    expect(sameSlidePathPoints(normal, makeAppItem({ gameId: 1002 }))).toBe(true)
  })

  it('非单位 Scale 与旋转组合下，getSlidePathWorldPoint 与 withSlidePathWorldPoint 保持精确往返', () => {
    const scaled = makeSlidePathItem(
      [
        [0, 0, 0],
        [-100, 200, 80],
      ],
      {
        extra: {
          Scale: { X: 1.5, Y: 2, Z: 1.25 },
        },
      }
    )

    // data [-100, 200, 80] -> local [200, 100, 80] -> scaled (Y=2, X=1.5, Z=1.25) = [400, 150, 100] -> world [400, -150, 100]
    const unrotatedWorld = getSlidePathWorldPoint(scaled, 1)!
    expect(unrotatedWorld.x).toBeCloseTo(400, 6)
    expect(unrotatedWorld.y).toBeCloseTo(-150, 6)
    expect(unrotatedWorld.z).toBeCloseTo(100, 6)
    expect(withSlidePathWorldPoint(scaled, 1, unrotatedWorld)).toBe(scaled)

    const rotatedAndScaled = makeSlidePathItem(
      [
        [0, 0, 0],
        [-100, 200, 80],
      ],
      {
        x: 50,
        y: -30,
        z: 20,
        rotation: { x: 10, y: -15, z: 37.5 },
        extra: {
          Scale: { X: 1.5, Y: 2, Z: 1.25 },
        },
      }
    )

    const startWorld = getSlidePathWorldPoint(rotatedAndScaled, 1)!
    expect(withSlidePathWorldPoint(rotatedAndScaled, 1, startWorld)).toBe(rotatedAndScaled)

    const targetWorld = {
      x: startWorld.x + 120,
      y: startWorld.y - 60,
      z: startWorld.z + 50,
    }
    const moved = withSlidePathWorldPoint(rotatedAndScaled, 1, targetWorld)!
    expect(moved).not.toBe(rotatedAndScaled)
    expect(moved.extra.Scale).toEqual({ X: 1.5, Y: 2, Z: 1.25 })

    const roundTripWorld = getSlidePathWorldPoint(moved, 1)!
    expect(roundTripWorld.x).toBeCloseTo(targetWorld.x, -1)
    expect(roundTripWorld.y).toBeCloseTo(targetWorld.y, -1)
    expect(roundTripWorld.z).toBeCloseTo(targetWorld.z, -1)
  })
})
