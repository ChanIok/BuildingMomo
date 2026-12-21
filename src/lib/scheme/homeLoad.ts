/**
 * 家园与大世界建造负载计算（对齐游戏 2.9+ 分层局部负载与 nuan5.pro 负载可视化）：
 * - 总负载：每种家具（按 gameId）全方案首件计完整 load（add_load），后续重复实例每件计 Math.ceil(load / 2)。
 *   家园岛总上限按建造能力等级 1~10 为 300,000 ~ 500,000（满级 500,000）；大世界通用区上限固定 100,000。
 * - 局部负载（仅家园岛）：数据空间自 (-17000, -15500) cm 起按 10m×10m（1000 cm）划分为 40×40 区块，
 *   高度按 [-3500..800, 800..2000, 2000..4000, 4000..10200] cm 分为 4 层（Z >= 4000 归入第 4 层）。
 *   每个实例将自身 localLoad（local_block_load，重复不折半）计入轴点所在 (x, y, band) 区块；
 *   任一区块的实际局部负载 areaLoad 为同高度层 5×5 邻域（radius = 2，即 50m×50m）的 localLoad 之和，上限 3000。
 */

export const HOME_LOAD_GRID = {
  /** 游戏数据空间网格起点 [X, Y]（单位：cm）。 */
  origin: [-17000, -15500] as const,
  /** 游戏数据空间网格终点 [X, Y]（单位：cm）。 */
  maxPoint: [23000, 24500] as const,
  /** 单格边长 10m = 1000cm。 */
  step: 1000,
  /** 家园岛网格尺寸 [40, 40]（索引 0..39）。 */
  size: [40, 40] as const,
  /** 同高度层聚合邻域半径 2（即 5×5 = 50m×50m 窗口）。 */
  radius: 2,
} as const

export const HOME_LOCAL_LOAD_LIMIT = 3000
export const HOME_LOCAL_LOAD_WARNING_RATIO = 0.9
export const HOME_LOCAL_LOAD_WARNING_THRESHOLD = Math.round(
  HOME_LOCAL_LOAD_LIMIT * HOME_LOCAL_LOAD_WARNING_RATIO
)

export const HOME_LOAD_BANDS = [
  { id: 1, min: -3500, max: 800, limit: HOME_LOCAL_LOAD_LIMIT },
  { id: 2, min: 800, max: 2000, limit: HOME_LOCAL_LOAD_LIMIT },
  { id: 3, min: 2000, max: 4000, limit: HOME_LOCAL_LOAD_LIMIT },
  { id: 4, min: 4000, max: 10200, limit: HOME_LOCAL_LOAD_LIMIT },
] as const

export type HomeLoadBandId = (typeof HOME_LOAD_BANDS)[number]['id']

/** TbBuildingLevelUpgradeInfo[level].max_load[8000001]（家园建造能力 1~10 级总负载上限）。 */
export const HOME_ABILITY_LEVEL_MAX_LOAD: Readonly<Record<number, number>> = {
  1: 300000,
  2: 350000,
  3: 350000,
  4: 400000,
  5: 400000,
  6: 450000,
  7: 450000,
  8: 500000,
  9: 500000,
  10: 500000,
}

export const DEFAULT_HOME_ABILITY_LEVEL = 10
export const WORLD_BUILD_MAX_LOAD = 100000

export type HomeLoadMode = 'island' | 'world'
export type HomeLoadCellStatus = 'ok' | 'warning' | 'overload'

export interface HomeLoadRect2D {
  min: { x: number; y: number }
  max: { x: number; y: number }
}

export interface HomeLoadCellLocation {
  key: string
  x: number
  y: number
  band: HomeLoadBandId
  inGrid: boolean
  zRangeCm: { min: number; max: number }
  /** 该 10×10m 区块在世界空间（world-z-up，cm）的 XY 范围。 */
  worldBounds: HomeLoadRect2D
  /** 以该区块为中心、同高度层 5×5（50×50m）聚合窗口在世界空间的 XY 范围。 */
  windowWorldBounds: HomeLoadRect2D
}

export interface HomeLoadCellSummary extends HomeLoadCellLocation {
  furniture: number
  load: number
  localLoad: number
  areaLoad: number
  limit: number
  percent: number
  status: HomeLoadCellStatus
}

export interface HomeLoadBandSummary {
  id: HomeLoadBandId
  zRangeCm: { min: number; max: number }
  limit: number
  occupiedCells: number
  furniture: number
  peakAreaLoad: number
  overLimitCellCount: number
  nearLimitCellCount: number
}

export interface HomeLoadSpeciesSummary {
  gameId: number
  name: string | null
  count: number
  unitLoad: number
  repeatLoad: number
  totalLoad: number
  unitLocalLoad: number
  totalLocalLoad: number
}

export interface HomeLoadLocalSummary {
  grid: {
    originDataCm: readonly [number, number]
    stepCm: number
    size: readonly [number, number]
    radius: number
  }
  limit: number
  warningThreshold: number
  occupiedCells: number
  outOfGridFurniture: number
  peakAreaLoad: number
  peakCell: HomeLoadCellSummary | null
  overLimitCellCount: number
  nearLimitCellCount: number
  overLimit: boolean
  bands: HomeLoadBandSummary[]
  hotCells: HomeLoadCellSummary[]
}

export interface HomeLoadReport {
  mode: HomeLoadMode
  scope: 'scheme' | 'items'
  abilityLevel: number | null
  totalFurniture: number
  hiddenOrLockedFurniture: number
  uniqueSpecies: number
  unknownSpeciesCount: number
  totalLoad: number
  maxTotalLoad: number
  totalPercent: number
  totalOverLimit: boolean
  overLimit: boolean
  local: HomeLoadLocalSummary | null
  topSpecies: HomeLoadSpeciesSummary[]
}

export interface HomeLoadItemInput {
  gameId: number
  /** 游戏数据空间坐标（cm）；省略或为 null 时仅计入总负载，不计入局部区块网格。 */
  dataPosition?: { x: number; y: number; z: number } | null
  count?: number
}

export interface HomeLoadFurnitureMeta {
  name?: string | null
  load?: number
  localLoad?: number
}

export interface AnalyzeHomeLoadOptions {
  mode?: HomeLoadMode
  scope?: 'scheme' | 'items'
  abilityLevel?: number
  hiddenOrLockedFurniture?: number
  topCells?: number
  topSpecies?: number
}

function negZeroSafe(value: number): number {
  return value === 0 ? 0 : -value
}

function roundPercent(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0
  return Math.round((numerator / denominator) * 10000) / 100
}

export function normalizeLoadNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0
}

/** 同种家具第 2 件及以后的单件总负载增量：Math.ceil(load / 2)。 */
export function repeatFurnitureLoad(unitLoad: number): number {
  return Math.ceil(normalizeLoadNumber(unitLoad) / 2)
}

/** 同种家具摆放 count 件时的总负载贡献：首件 load，其余每件 Math.ceil(load / 2)。 */
export function computeSpeciesTotalLoad(unitLoad: number, count = 1): number {
  const n = Math.trunc(count)
  if (n <= 0) return 0
  const first = normalizeLoadNumber(unitLoad)
  return first + (n - 1) * Math.ceil(first / 2)
}

export function getHomeAbilityMaxLoad(abilityLevel = DEFAULT_HOME_ABILITY_LEVEL): number {
  const clamped = Math.min(10, Math.max(1, Math.trunc(abilityLevel)))
  return HOME_ABILITY_LEVEL_MAX_LOAD[clamped] ?? 500000
}

/** 与游戏 HomeStreamingLoadProcessor:__GetZBandIndex 及 home-code.ts 一致的高度分层（1..4）。 */
export function getHomeLoadBand(zCm: number): HomeLoadBandId {
  const index = HOME_LOAD_BANDS.findIndex((band) => zCm < band.max)
  return (index < 0 ? HOME_LOAD_BANDS.length : index + 1) as HomeLoadBandId
}

export function homeLoadCellKey(x: number, y: number, band: HomeLoadBandId): string {
  return `${x},${y},${band}`
}

export function buildHomeLoadCellLocation(
  x: number,
  y: number,
  band: HomeLoadBandId
): HomeLoadCellLocation {
  const [originX, originY] = HOME_LOAD_GRID.origin
  const [gridW, gridH] = HOME_LOAD_GRID.size
  const step = HOME_LOAD_GRID.step
  const radius = HOME_LOAD_GRID.radius
  const bandInfo = HOME_LOAD_BANDS[band - 1]!

  const dataMinX = originX + x * step
  const dataMaxX = dataMinX + step
  const dataMinY = originY + y * step
  const dataMaxY = dataMinY + step

  const winMinX = originX + (x - radius) * step
  const winMaxX = originX + (x + radius + 1) * step
  const winMinY = originY + (y - radius) * step
  const winMaxY = originY + (y + radius + 1) * step

  return {
    key: homeLoadCellKey(x, y, band),
    x,
    y,
    band,
    inGrid: x >= 0 && y >= 0 && x < gridW && y < gridH,
    zRangeCm: { min: bandInfo.min, max: bandInfo.max },
    worldBounds: {
      min: { x: dataMinX, y: negZeroSafe(dataMaxY) },
      max: { x: dataMaxX, y: negZeroSafe(dataMinY) },
    },
    windowWorldBounds: {
      min: { x: winMinX, y: negZeroSafe(winMaxY) },
      max: { x: winMaxX, y: negZeroSafe(winMinY) },
    },
  }
}

/** 由游戏数据空间坐标（AppItem / 存档坐标，cm）定位所属负载区块。 */
export function resolveHomeLoadCellFromDataPos(pos: {
  x: number
  y: number
  z?: number
}): HomeLoadCellLocation {
  const [originX, originY] = HOME_LOAD_GRID.origin
  const step = HOME_LOAD_GRID.step
  const x = Math.floor((pos.x - originX) / step)
  const y = Math.floor((pos.y - originY) / step)
  const band = getHomeLoadBand(pos.z ?? 0)
  return buildHomeLoadCellLocation(x, y, band)
}

/** 由编辑器/AI 世界空间坐标（world-z-up，world.y = -data.y，cm）定位所属负载区块。 */
export function resolveHomeLoadCellFromWorldPos(pos: {
  x: number
  y: number
  z?: number
}): HomeLoadCellLocation {
  return resolveHomeLoadCellFromDataPos({
    x: pos.x,
    y: negZeroSafe(pos.y),
    z: pos.z ?? 0,
  })
}

export function getHomeLoadCellStatus(
  areaLoad: number,
  limit = HOME_LOCAL_LOAD_LIMIT
): HomeLoadCellStatus {
  if (areaLoad > limit) return 'overload'
  if (areaLoad >= limit * HOME_LOCAL_LOAD_WARNING_RATIO) return 'warning'
  return 'ok'
}

interface RawAccumulatedCell {
  x: number
  y: number
  band: HomeLoadBandId
  furniture: number
  load: number
  localLoad: number
  areaLoad: number
  weightedDistSq: number
}

export function analyzeHomeLoad(
  entries: readonly HomeLoadItemInput[],
  getFurnitureMeta: (gameId: number) => HomeLoadFurnitureMeta | null | undefined,
  options: AnalyzeHomeLoadOptions = {}
): HomeLoadReport {
  const mode: HomeLoadMode = options.mode ?? 'island'
  const scope = options.scope ?? 'scheme'
  const abilityLevel =
    mode === 'island'
      ? Math.min(10, Math.max(1, Math.trunc(options.abilityLevel ?? DEFAULT_HOME_ABILITY_LEVEL)))
      : null
  const maxTotalLoad =
    mode === 'world' ? WORLD_BUILD_MAX_LOAD : getHomeAbilityMaxLoad(abilityLevel!)
  const topCellsLimit = Math.min(100, Math.max(0, Math.trunc(options.topCells ?? 10)))
  const topSpeciesLimit = Math.min(100, Math.max(0, Math.trunc(options.topSpecies ?? 10)))

  const unknownSpecies = new Set<number>()
  const speciesMap = new Map<number, HomeLoadSpeciesSummary>()
  const occupied = mode === 'island' ? new Map<string, RawAccumulatedCell>() : null

  let totalFurniture = 0
  let totalLoad = 0
  let outOfGridFurniture = 0
  const [originX, originY] = HOME_LOAD_GRID.origin
  const [gridW, gridH] = HOME_LOAD_GRID.size
  const step = HOME_LOAD_GRID.step
  const radius = HOME_LOAD_GRID.radius

  for (const entry of entries) {
    const count = entry.count === undefined ? 1 : Math.trunc(entry.count)
    if (count <= 0) continue

    const meta = getFurnitureMeta(entry.gameId)
    if (!meta) unknownSpecies.add(entry.gameId)
    const unitLoad = normalizeLoadNumber(meta?.load)
    const repeatLoad = Math.ceil(unitLoad / 2)
    const unitLocalLoad = normalizeLoadNumber(meta?.localLoad)

    let species = speciesMap.get(entry.gameId)
    const hadSpecies = species !== undefined
    const addedLoad = hadSpecies ? count * repeatLoad : unitLoad + (count - 1) * repeatLoad
    const addedLocalLoad = count * unitLocalLoad

    totalFurniture += count
    totalLoad += addedLoad

    if (!species) {
      species = {
        gameId: entry.gameId,
        name: meta?.name ?? null,
        count: 0,
        unitLoad,
        repeatLoad,
        totalLoad: 0,
        unitLocalLoad,
        totalLocalLoad: 0,
      }
      speciesMap.set(entry.gameId, species)
    }
    species.count += count
    species.totalLoad += addedLoad
    species.totalLocalLoad += addedLocalLoad

    if (occupied && entry.dataPosition) {
      const x = Math.floor((entry.dataPosition.x - originX) / step)
      const y = Math.floor((entry.dataPosition.y - originY) / step)
      const band = getHomeLoadBand(entry.dataPosition.z)
      if (x < 0 || y < 0 || x >= gridW || y >= gridH) outOfGridFurniture += count
      const key = homeLoadCellKey(x, y, band)
      let cell = occupied.get(key)
      if (!cell) {
        cell = { x, y, band, furniture: 0, load: 0, localLoad: 0, areaLoad: 0, weightedDistSq: 0 }
        occupied.set(key, cell)
      }
      cell.furniture += count
      cell.load += addedLoad
      cell.localLoad += addedLocalLoad
    }
  }

  let local: HomeLoadLocalSummary | null = null
  if (occupied) {
    const evaluated = new Map<string, RawAccumulatedCell>()
    for (const [key, cell] of occupied) {
      evaluated.set(key, { ...cell, areaLoad: 0, weightedDistSq: 0 })
    }
    for (const source of occupied.values()) {
      if (source.localLoad <= 0) continue
      for (let dx = -radius; dx <= radius; dx++) {
        for (let dy = -radius; dy <= radius; dy++) {
          const x = source.x + dx
          const y = source.y + dy
          const key = homeLoadCellKey(x, y, source.band)
          const inGrid = x >= 0 && y >= 0 && x < gridW && y < gridH
          if (!inGrid && !occupied.has(key)) continue
          let target = evaluated.get(key)
          if (!target) {
            target = {
              x,
              y,
              band: source.band,
              furniture: 0,
              load: 0,
              localLoad: 0,
              areaLoad: 0,
              weightedDistSq: 0,
            }
            evaluated.set(key, target)
          }
          target.areaLoad += source.localLoad
          target.weightedDistSq += source.localLoad * (dx * dx + dy * dy)
        }
      }
    }

    const toCellSummary = (cell: RawAccumulatedCell): HomeLoadCellSummary => {
      const limit = HOME_LOAD_BANDS[cell.band - 1]!.limit
      return {
        ...buildHomeLoadCellLocation(cell.x, cell.y, cell.band),
        furniture: cell.furniture,
        load: cell.load,
        localLoad: cell.localLoad,
        areaLoad: cell.areaLoad,
        limit,
        percent: roundPercent(cell.areaLoad, limit),
        status: getHomeLoadCellStatus(cell.areaLoad, limit),
      }
    }

    const bands: HomeLoadBandSummary[] = HOME_LOAD_BANDS.map((band) => ({
      id: band.id,
      zRangeCm: { min: band.min, max: band.max },
      limit: band.limit,
      occupiedCells: 0,
      furniture: 0,
      peakAreaLoad: 0,
      overLimitCellCount: 0,
      nearLimitCellCount: 0,
    }))

    let overLimitCellCount = 0
    let nearLimitCellCount = 0
    const nonZeroCells: RawAccumulatedCell[] = []

    for (const cell of evaluated.values()) {
      const bandSummary = bands[cell.band - 1]!
      if (cell.furniture > 0) {
        bandSummary.occupiedCells++
        bandSummary.furniture += cell.furniture
      }
      if (cell.areaLoad > bandSummary.peakAreaLoad) {
        bandSummary.peakAreaLoad = cell.areaLoad
      }
      const status = getHomeLoadCellStatus(cell.areaLoad, bandSummary.limit)
      if (status === 'overload') {
        bandSummary.overLimitCellCount++
        overLimitCellCount++
      } else if (status === 'warning') {
        bandSummary.nearLimitCellCount++
        nearLimitCellCount++
      }
      if (cell.areaLoad > 0 || cell.furniture > 0) {
        nonZeroCells.push(cell)
      }
    }

    nonZeroCells.sort(
      (a, b) =>
        b.areaLoad - a.areaLoad ||
        b.localLoad - a.localLoad ||
        b.furniture - a.furniture ||
        a.weightedDistSq - b.weightedDistSq ||
        a.band - b.band ||
        a.x - b.x ||
        a.y - b.y
    )
    const peakRaw = nonZeroCells[0] ?? null

    local = {
      grid: {
        originDataCm: HOME_LOAD_GRID.origin,
        stepCm: HOME_LOAD_GRID.step,
        size: HOME_LOAD_GRID.size,
        radius: HOME_LOAD_GRID.radius,
      },
      limit: HOME_LOCAL_LOAD_LIMIT,
      warningThreshold: HOME_LOCAL_LOAD_WARNING_THRESHOLD,
      occupiedCells: occupied.size,
      outOfGridFurniture,
      peakAreaLoad: peakRaw?.areaLoad ?? 0,
      peakCell: peakRaw ? toCellSummary(peakRaw) : null,
      overLimitCellCount,
      nearLimitCellCount,
      overLimit: overLimitCellCount > 0,
      bands,
      hotCells: nonZeroCells.slice(0, topCellsLimit).map(toCellSummary),
    }
  }

  const topSpecies = [...speciesMap.values()]
    .sort(
      (a, b) =>
        b.totalLoad - a.totalLoad ||
        b.totalLocalLoad - a.totalLocalLoad ||
        b.count - a.count ||
        a.gameId - b.gameId
    )
    .slice(0, topSpeciesLimit)

  const totalOverLimit = totalLoad > maxTotalLoad

  return {
    mode,
    scope,
    abilityLevel,
    totalFurniture,
    hiddenOrLockedFurniture: Math.max(0, Math.trunc(options.hiddenOrLockedFurniture ?? 0)),
    uniqueSpecies: speciesMap.size,
    unknownSpeciesCount: unknownSpecies.size,
    totalLoad,
    maxTotalLoad,
    totalPercent: roundPercent(totalLoad, maxTotalLoad),
    totalOverLimit,
    overLimit: totalOverLimit || Boolean(local?.overLimit),
    local,
    topSpecies,
  }
}
