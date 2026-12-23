import type { GameColorMap } from '@/types/editor'
import type { FurnitureColorConfig } from '@/types/furniture'

export function cloneColorMap(colorMap: GameColorMap | undefined): GameColorMap | undefined {
  if (Array.isArray(colorMap)) return [...colorMap]
  if (colorMap && typeof colorMap === 'object') return { ...colorMap }
  return undefined
}

/**
 * Extract encoded dye schemes (`area * 10 + colorIndex`, or `colorIndex` for area 0)
 * from array-form or object-form ColorMap.
 * Object entries with value < 10 (e.g. `{ "1": 3 }`) combine key area with colorIndex -> `13`,
 * matching `decodeColorMapToGroupMap`; entries with value >= 10 preserve their encoded scheme.
 */
export function extractColorMapSchemes(colorMap: GameColorMap | undefined): number[] {
  if (!colorMap) return []
  if (Array.isArray(colorMap)) {
    return colorMap.filter(
      (raw): raw is number =>
        typeof raw === 'number' && Number.isFinite(raw) && raw > 0 && raw % 10 !== 0
    )
  }

  const schemes: number[] = []
  for (const [key, raw] of Object.entries(colorMap)) {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0 || raw % 10 === 0) continue
    if (raw >= 10) {
      schemes.push(raw)
      continue
    }
    const area = Number(key)
    if (!Number.isFinite(area) || area < 0) continue
    schemes.push(area === 0 ? raw : area * 10 + raw)
  }
  return schemes
}

/** Copy a ColorMap while remapping the group IDs encoded in its values. */
export function remapColorMapGroupIds(
  colorMap: GameColorMap | undefined,
  groupIdMap: ReadonlyMap<number, number>
): GameColorMap | undefined {
  if (!colorMap || groupIdMap.size === 0) return cloneColorMap(colorMap)
  if (Array.isArray(colorMap))
    return colorMap.map((raw) => {
      if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 10) return raw
      const oldGroupId = Math.floor(raw / 10)
      const colorIndex = raw % 10
      return (groupIdMap.get(oldGroupId) ?? oldGroupId) * 10 + colorIndex
    })

  const result: Record<string, number> = {}
  for (const [groupKey, raw] of Object.entries(colorMap)) {
    const oldGroupId = Number(groupKey)
    if (!Number.isFinite(oldGroupId) || oldGroupId < 0 || typeof raw !== 'number') continue
    const nextGroupId = groupIdMap.get(oldGroupId) ?? oldGroupId
    if (!Number.isFinite(raw) || raw <= 0) result[String(nextGroupId)] = raw
    else {
      const colorIndex = raw < 10 ? raw : raw % 10
      result[String(nextGroupId)] = nextGroupId === 0 ? colorIndex : nextGroupId * 10 + colorIndex
    }
  }
  return result
}

/**
 * 从 ColorMap 中解析单个颜色索引（旧系统，单槽染色）
 *
 * 规则：
 * - 对象格式 { "0": 0 } → 返回第一个值
 * - 数组格式 [null, 22] → 返回 null（多槽染色，需使用 parseColorMapSlots）
 * - undefined / 无效 → 返回 0（默认颜色）
 */
export function parseColorIndex(colorMap: GameColorMap | undefined): number | null {
  if (colorMap === undefined || colorMap === null) {
    return 0
  }

  // 数组格式 → 需使用 parseColorMapSlots 处理
  if (Array.isArray(colorMap)) {
    return null
  }

  // 对象格式 { "0": 0 } → 取第一个值
  if (typeof colorMap === 'object') {
    const values = Object.values(colorMap)
    if (values.length > 0 && typeof values[0] === 'number') {
      return values[0]
    }
    return 0
  }

  return 0
}

/**
 * 将 ColorMap 解码为「groupId -> colorIndex」映射。
 *
 * 统一解码规则（值驱动）：
 * - value <= 0 或无效：忽略
 * - value < 10：groupId = 0，colorIndex = value（简单模式）
 * - value >= 10：groupId = floor(value / 10)，colorIndex = value % 10（多组模式）
 *
 * 说明：
 * - 数组格式：逐项按 value 解码（不依赖索引语义）
 * - 对象格式：key 作为 groupId，value 仅用于取 colorIndex（兼容旧数据）
 */
export function decodeColorMapToGroupMap(colorMap: GameColorMap | undefined): Map<number, number> {
  const result = new Map<number, number>()
  if (!colorMap) return result

  const toColorIndex = (value: number): number | null => {
    if (!Number.isFinite(value) || value <= 0) return null
    const colorIndex = value < 10 ? value : value % 10
    return colorIndex > 0 ? colorIndex : null
  }

  if (Array.isArray(colorMap)) {
    for (const raw of colorMap) {
      if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) continue
      const colorIndex = toColorIndex(raw)
      if (colorIndex === null) continue
      const groupId = raw < 10 ? 0 : Math.floor(raw / 10)
      result.set(groupId, colorIndex)
    }
    return result
  }

  for (const [groupKey, raw] of Object.entries(colorMap)) {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) continue
    const groupId = Number(groupKey)
    if (!Number.isFinite(groupId) || groupId < 0) continue
    const colorIndex = toColorIndex(raw)
    if (colorIndex === null) continue
    result.set(groupId, colorIndex)
  }

  return result
}

/**
 * 从 ColorMap 中解析多槽颜色索引（新系统，多槽染色）
 *
 * @param colorMap 游戏 ColorMap 数据
 * @param slotIds 色盘组编号列表（与 preset.slots 数组一一对应）
 * @returns 各槽位的变体索引数组（颜色编号），缺失的槽位默认为 0
 */
export function parseColorMapSlots(
  colorMap: GameColorMap | undefined,
  slotIds: number[]
): number[] {
  const groupMap = decodeColorMapToGroupMap(colorMap)
  return slotIds.map((slotId) => groupMap.get(slotId) ?? 0)
}

/** 将 ColorMap 解码为按区域编号升序排列的普通对象 `{ [area]: colorIndex }`。 */
export function decodeColorMapToRecord(colorMap: GameColorMap | undefined): Record<string, number> {
  const groupMap = decodeColorMapToGroupMap(colorMap)
  const result: Record<string, number> = {}
  for (const [area, colorIndex] of [...groupMap.entries()].sort((a, b) => a[0] - b[0])) {
    result[String(area)] = colorIndex
  }
  return result
}

/** 判断家具染色配置是否属于简单单组模式（仅含 group 0 或无染色配置）。 */
export function isSimpleColorConfig(config: FurnitureColorConfig | undefined): boolean {
  if (!config) return true
  const areas = Object.keys(config)
    .map(Number)
    .filter((id) => Number.isFinite(id))
  return areas.length === 0 || (areas.length === 1 && areas[0] === 0)
}

/** 将 `{ [area]: colorIndex }` 编码为标准存档 `ColorMap`（0 表示该区域恢复默认色）。 */
export function encodeColorRecordToColorMap(
  colors: Readonly<Record<string, number>>,
  config: FurnitureColorConfig | undefined
): Record<string, number> {
  const entries = Object.entries(colors)
    .map(([key, value]) => [Number(key), value] as const)
    .filter(([area, colorIndex]) => Number.isSafeInteger(area) && area >= 0 && colorIndex > 0)
    .sort((a, b) => a[0] - b[0])

  if (entries.length === 0) {
    return isSimpleColorConfig(config) ? { '0': 0 } : {}
  }

  const normalized: Record<string, number> = {}
  for (const [area, colorIndex] of entries) {
    normalized[String(area)] = area === 0 ? colorIndex : area * 10 + colorIndex
  }
  return normalized
}
