import type { AppItem } from '../../types/editor'
import type { ValidationResult } from '../../types/persistence'
import { checkFurnitureColors } from './furnitureColorValidation'
import { getSafeScaleRange } from '../transform/scaleLimits'

/** 旋转容差：如 0.0000001 应视为 0（禁止旋转的轴）。 */
export const ROTATION_LIMIT_EPSILON = 1e-6

/** 家园可建造高度范围（单位：cm，数据空间与世界空间 Z 轴一致）。 */
export const BUILD_Z_RANGE = { min: -3500, max: 10200 } as const

/** 游戏单组最大家具数量上限。 */
export const MAX_GROUP_SIZE = 50

export interface FurnitureValidationConstraint {
  scaleRange?: [number, number]
  rotationAllowed?: { x: boolean; y: boolean; z: boolean }
  colorSchemes: number[]
}

export function isWorldBuildFilePath(filePath?: string): boolean {
  return typeof filePath === 'string' && filePath.startsWith('WORLDBUILD_')
}

/** 二维点在多边形内判定（射线投射算法），兼容 `[x, y]` 元组和 `{ x, y }` 点。 */
export function isPointInPolygon2D(
  point: { x: number; y: number },
  polygon: readonly (readonly number[] | { readonly x: number; readonly y: number })[]
): boolean {
  let inside = false
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const pi = polygon[i]
    const pj = polygon[j]
    if (!pi || !pj) continue

    let xi: number
    let yi: number
    let xj: number
    let yj: number
    if (Array.isArray(pi)) {
      if (pi.length < 2) continue
      xi = pi[0]!
      yi = pi[1]!
    } else {
      xi = (pi as { x: number; y: number }).x
      yi = (pi as { x: number; y: number }).y
    }
    if (Array.isArray(pj)) {
      if (pj.length < 2) continue
      xj = pj[0]!
      yj = pj[1]!
    } else {
      xj = (pj as { x: number; y: number }).x
      yj = (pj as { x: number; y: number }).y
    }

    const intersect =
      yi > point.y !== yj > point.y && point.x < ((xj - xi) * (point.y - yi)) / (yj - yi) + xi
    if (intersect) inside = !inside
  }
  return inside
}

/** 校验点是否在世界空间可建造区域（Z 范围 + 任一 XY 多边形）内。 */
export function isPointInBuildArea(
  point: { x: number; y: number; z?: number },
  buildArea: {
    zRange: { readonly min: number; readonly max: number }
    polygons: readonly { readonly points: readonly { readonly x: number; readonly y: number }[] }[]
  }
): boolean {
  if (point.z !== undefined && (point.z < buildArea.zRange.min || point.z > buildArea.zRange.max)) {
    return false
  }
  if (!buildArea.polygons.length) return true
  return buildArea.polygons.some((polygon) => isPointInPolygon2D(point, polygon.points))
}

export function emptyLimitIssues(): ValidationResult['limitIssues'] {
  return {
    outOfBoundsItemIds: [],
    oversizedGroups: [],
    invalidScaleItemIds: [],
    invalidRotationItemIds: [],
    invalidColorItemIds: [],
    conflictingColorItemIds: [],
  }
}

export function detectDuplicateItems(items: readonly AppItem[]): string[][] {
  if (items.length === 0) return []

  // 映射索引：key = "gameId,x,y,z,pitch,yaw,roll,scaleX,scaleY,scaleZ"
  const itemMap = new Map<string, string[]>()

  for (const item of items) {
    // AppItem 旋转：x=Roll, y=Pitch, z=Yaw
    const rot = item.rotation
    const scale = item.extra?.Scale ?? { X: 1, Y: 1, Z: 1 }

    const key = `${item.gameId},${item.x},${item.y},${item.z},${rot.y},${rot.z},${rot.x},${scale.X},${scale.Y},${scale.Z}`

    let list = itemMap.get(key)
    if (!list) {
      list = []
      itemMap.set(key, list)
    }
    list.push(item.internalId)
  }

  return Array.from(itemMap.values()).filter((group) => group.length > 1)
}

export function checkSchemeLimits(
  items: readonly AppItem[],
  options: {
    buildableAreas?: Record<string, number[][]> | null
    furnitureConstraints?: ReadonlyMap<string, FurnitureValidationConstraint> | null
    skipCoordinateChecks?: boolean
    /** 是否检测单组 50 件上限，默认 true。 */
    checkGroupSize?: boolean
    /** 是否检测游戏内旋转轴限制，默认 true。 */
    checkRotation?: boolean
  } = {}
): ValidationResult['limitIssues'] {
  const issues = emptyLimitIssues()
  const checkGroupSize = options.checkGroupSize ?? true
  const checkRotation = options.checkRotation ?? true

  // 1. 组大小
  if (checkGroupSize) {
    const groupCounts = new Map<number, number>()
    for (const item of items) {
      const gid = item.groupId
      if (gid > 0) {
        groupCounts.set(gid, (groupCounts.get(gid) || 0) + 1)
      }
    }

    groupCounts.forEach((count, gid) => {
      if (count > MAX_GROUP_SIZE) {
        issues.oversizedGroups.push(gid)
      }
    })
  }

  // 2. 边界（Z 和 XY，AppItem 位置处于数据空间，与 buildableAreas 同空间）
  const polygons = options.buildableAreas ? Object.values(options.buildableAreas) : []
  if (!options.skipCoordinateChecks) {
    for (const item of items) {
      let isInvalid = false

      if (item.z < BUILD_Z_RANGE.min || item.z > BUILD_Z_RANGE.max) {
        isInvalid = true
      }

      if (!isInvalid && polygons.length > 0) {
        const point = { x: item.x, y: item.y }
        const isInside = polygons.some((polygon) => isPointInPolygon2D(point, polygon))
        if (!isInside) {
          isInvalid = true
        }
      }

      if (isInvalid) {
        issues.outOfBoundsItemIds.push(item.internalId)
      }
    }
  }

  // 3. 家具约束检查（缩放、旋转和染色）
  if (options.furnitureConstraints) {
    for (const item of items) {
      const constraints = options.furnitureConstraints.get(item.gameId.toString())
      if (!constraints) continue

      const colors = checkFurnitureColors(item.extra?.ColorMap, constraints.colorSchemes)
      if (colors.invalidColor) issues.invalidColorItemIds.push(item.internalId)
      if (colors.conflictingColor) issues.conflictingColorItemIds.push(item.internalId)

      // 与编辑、导出共用 float32 舍入后的合法区间。
      if (constraints.scaleRange) {
        const scale = item.extra?.Scale ?? { X: 1, Y: 1, Z: 1 }
        const [min, max] = getSafeScaleRange(constraints.scaleRange)

        if ([scale.X, scale.Y, scale.Z].some((value) => value < min || value > max)) {
          issues.invalidScaleItemIds.push(item.internalId)
        }
      }

      // 检查旋转是否在禁止的轴上（使用 epsilon 容差，避免浮点数精度误报）
      if (checkRotation && constraints.rotationAllowed) {
        const rot = item.rotation
        const allowed = constraints.rotationAllowed

        if (
          (!allowed.x && Math.abs(rot.x) > ROTATION_LIMIT_EPSILON) ||
          (!allowed.y && Math.abs(rot.y) > ROTATION_LIMIT_EPSILON) ||
          (!allowed.z && Math.abs(rot.z) > ROTATION_LIMIT_EPSILON)
        ) {
          issues.invalidRotationItemIds.push(item.internalId)
        }
      }
    }
  }

  return issues
}

export function validateSchemeItems(
  items: readonly AppItem[],
  config: { enableDuplicateDetection: boolean; enableLimitDetection: boolean },
  options: {
    buildableAreas?: Record<string, number[][]> | null
    furnitureConstraints?: ReadonlyMap<string, FurnitureValidationConstraint> | null
    schemeFilePath?: string
    checkGroupSize?: boolean
    checkRotation?: boolean
  } = {}
): ValidationResult {
  return {
    duplicateGroups: config.enableDuplicateDetection ? detectDuplicateItems(items) : [],
    limitIssues: config.enableLimitDetection
      ? checkSchemeLimits(items, {
          buildableAreas: options.buildableAreas,
          furnitureConstraints: options.furnitureConstraints,
          skipCoordinateChecks: isWorldBuildFilePath(options.schemeFilePath),
          checkGroupSize: options.checkGroupSize,
          checkRotation: options.checkRotation,
        })
      : emptyLimitIssues(),
  }
}
