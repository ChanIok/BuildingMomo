import { describe, expect, it } from 'vitest'
import {
  HOME_LOCAL_LOAD_LIMIT,
  HOME_LOCAL_LOAD_WARNING_THRESHOLD,
  WORLD_BUILD_MAX_LOAD,
  analyzeHomeLoad,
  computeSpeciesTotalLoad,
  getHomeLoadBand,
  repeatFurnitureLoad,
  resolveHomeLoadCellFromDataPos,
  resolveHomeLoadCellFromWorldPos,
} from '@/lib/scheme/homeLoad'
import { matrixTransform } from '@/lib/transform/matrixTransform'

describe('homeLoad formulas', () => {
  it('applies full add_load to the first instance and Math.ceil(add_load / 2) to repeats', () => {
    expect(repeatFurnitureLoad(65)).toBe(33)
    expect(repeatFurnitureLoad(50)).toBe(25)
    expect(computeSpeciesTotalLoad(65, 0)).toBe(0)
    expect(computeSpeciesTotalLoad(65, 1)).toBe(65)
    expect(computeSpeciesTotalLoad(65, 2)).toBe(98)
    expect(computeSpeciesTotalLoad(65, 4)).toBe(65 + 3 * 33)
    expect(computeSpeciesTotalLoad(1970, 3)).toBe(1970 + 2 * 985)
  })

  it('only judges island totals against an explicit limit', () => {
    const entries = [{ gameId: 1, count: 2 }]
    const meta = () => ({ load: 65 })
    expect(analyzeHomeLoad(entries, meta)).toMatchObject({
      totalLoad: 98,
      maxTotalLoad: null,
      totalPercent: null,
      totalOverLimit: null,
      overLimit: null,
    })
    expect(analyzeHomeLoad(entries, meta, { maxTotalLoad: 98 })).toMatchObject({
      totalPercent: 100,
      totalOverLimit: false,
    })
    expect(analyzeHomeLoad(entries, meta, { maxTotalLoad: 97 }).overLimit).toBe(true)
  })

  it('classifies Z height bands with exact [800, 2000, 4000, 10200] cm thresholds', () => {
    expect(getHomeLoadBand(-3500)).toBe(1)
    expect(getHomeLoadBand(0)).toBe(1)
    expect(getHomeLoadBand(799.99)).toBe(1)
    expect(getHomeLoadBand(800)).toBe(2)
    expect(getHomeLoadBand(1999.99)).toBe(2)
    expect(getHomeLoadBand(2000)).toBe(3)
    expect(getHomeLoadBand(3999.99)).toBe(3)
    expect(getHomeLoadBand(4000)).toBe(4)
    expect(getHomeLoadBand(10200)).toBe(4)
    expect(getHomeLoadBand(15000)).toBe(4)
  })

  it('resolves identical cells across data-space and world-z-up Y-flipped coordinates', () => {
    const samples = [
      { x: -16999, y: -15499, z: -100 },
      { x: -16500, y: -15200, z: 100 },
      { x: 0, y: 0, z: 800 },
      { x: 4250, y: -3750, z: 2500 },
      { x: 22999, y: 24499, z: 5000 },
    ]
    for (const dataPos of samples) {
      const worldPos = matrixTransform.dataPositionToWorld(dataPos)
      const fromData = resolveHomeLoadCellFromDataPos(dataPos)
      const fromWorld = resolveHomeLoadCellFromWorldPos(worldPos)
      expect(fromWorld).toEqual(fromData)
      expect(fromWorld.inGrid).toBe(true)
      expect(worldPos.x).toBeGreaterThanOrEqual(fromWorld.worldBounds.min.x)
      expect(worldPos.x).toBeLessThanOrEqual(fromWorld.worldBounds.max.x)
      expect(worldPos.y).toBeGreaterThanOrEqual(fromWorld.worldBounds.min.y)
      expect(worldPos.y).toBeLessThanOrEqual(fromWorld.worldBounds.max.y)
      expect(fromWorld.windowWorldBounds.max.x - fromWorld.windowWorldBounds.min.x).toBe(5000)
      expect(fromWorld.windowWorldBounds.max.y - fromWorld.windowWorldBounds.min.y).toBe(5000)
    }
  })

  it('aggregates same-band 5x5 localLoad windows, isolates bands, and detects unoccupied midpoint peaks', () => {
    const catalog = new Map([
      [101, { name: '重型喷泉', load: 1970, localLoad: 400 }],
      [102, { name: '田园地板', load: 65, localLoad: 100 }],
    ])

    // Cell (10, 10, band 1): 4 fountains => localLoad = 1600
    // Cell (14, 10, band 1): 4 fountains => localLoad = 1600
    // Unoccupied midpoint (12, 10, band 1) sees both within dx in [-2..2] => areaLoad = 3200 (> 3000)!
    // Cell (12, 10, band 2) at z = 1200: 27 floors => localLoad = 2700 (warning threshold, isolated from band 1)
    const report = analyzeHomeLoad(
      [
        { gameId: 101, count: 4, dataPosition: { x: -17000 + 10500, y: -15500 + 10500, z: 100 } },
        { gameId: 101, count: 4, dataPosition: { x: -17000 + 14500, y: -15500 + 10500, z: 200 } },
        { gameId: 102, count: 27, dataPosition: { x: -17000 + 12500, y: -15500 + 10500, z: 1200 } },
      ],
      (id) => catalog.get(id) ?? null,
      { maxTotalLoad: 300000, topCells: 5 }
    )

    // Total load: 8 instances of 101 => 1970 + 7 * 985 = 8865; 27 instances of 102 => 65 + 26 * 33 = 923
    expect(report.totalFurniture).toBe(35)
    expect(report.uniqueSpecies).toBe(2)
    expect(report.totalLoad).toBe(8865 + 923)
    expect(report.maxTotalLoad).toBe(300000)
    expect(report.totalOverLimit).toBe(false)
    expect(report.overLimit).toBe(true)

    expect(report.local).not.toBeNull()
    const local = report.local!
    expect(local.limit).toBe(HOME_LOCAL_LOAD_LIMIT)
    expect(local.warningThreshold).toBe(HOME_LOCAL_LOAD_WARNING_THRESHOLD)
    expect(local.occupiedCells).toBe(3)
    expect(local.peakAreaLoad).toBe(3200)
    expect(local.peakCell).toMatchObject({
      key: '12,10,1',
      x: 12,
      y: 10,
      band: 1,
      furniture: 0,
      localLoad: 0,
      areaLoad: 3200,
      status: 'overload',
    })
    // In band 1, x=12 with dy in -2..2 (y=8..12) all see both (10,10) and (14,10) => 5 overloaded cells
    expect(local.bands[0]).toMatchObject({
      id: 1,
      occupiedCells: 2,
      furniture: 8,
      peakAreaLoad: 3200,
      overLimitCellCount: 5,
    })
    // In band 2, all 5x5 = 25 cells around (12,10) have areaLoad = 2700 (warning, 0 overload)
    expect(local.bands[1]).toMatchObject({
      id: 2,
      occupiedCells: 1,
      furniture: 27,
      peakAreaLoad: 2700,
      overLimitCellCount: 0,
      nearLimitCellCount: 25,
    })
    expect(
      report.topSpecies.map((s) => [s.gameId, s.count, s.totalLoad, s.totalLocalLoad])
    ).toEqual([
      [101, 8, 8865, 3200],
      [102, 27, 923, 2700],
    ])
  })

  it('uses the 100,000 total limit and omits island local grid in world mode', () => {
    const report = analyzeHomeLoad(
      [{ gameId: 200, count: 101, dataPosition: { x: 0, y: 0, z: 0 } }],
      () => ({ name: '大世界物件', load: 2000, localLoad: 50 }),
      { mode: 'world' }
    )
    // 2000 + 100 * 1000 = 102,000 > 100,000
    expect(report.mode).toBe('world')
    expect(report.totalLoad).toBe(102000)
    expect(report.maxTotalLoad).toBe(WORLD_BUILD_MAX_LOAD)
    expect(report.totalOverLimit).toBe(true)
    expect(report.overLimit).toBe(true)
    expect(report.local).toBeNull()
  })
})
