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

export interface SchemeValidationConfig {
  enableDuplicateDetection: boolean
  enableLimitDetection: boolean
}

export interface SchemeValidationOptions {
  buildableAreas?: Record<string, number[][]> | null
  furnitureConstraints?: ReadonlyMap<string, FurnitureValidationConstraint> | null
  schemeFilePath?: string
  checkGroupSize?: boolean
  checkRotation?: boolean
}

const DEFAULT_SCALE = { X: 1, Y: 1, Z: 1 } as const

function getDuplicateItemKey(item: AppItem): string {
  // AppItem 旋转：x=Roll, y=Pitch, z=Yaw
  const rot = item.rotation
  const scale = item.extra?.Scale ?? DEFAULT_SCALE
  return `${item.gameId},${item.x},${item.y},${item.z},${rot.y},${rot.z},${rot.x},${scale.X},${scale.Y},${scale.Z}`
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
    const key = getDuplicateItemKey(item)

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
        const scale = item.extra?.Scale ?? DEFAULT_SCALE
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
  config: SchemeValidationConfig,
  options: SchemeValidationOptions = {}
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

/**
 * 增量方案校验器：在全量初始化后，支持 O(|patch|) 应用增删改补丁并产出与 validateSchemeItems 等价的结果。
 */
export class IncrementalSchemeValidator {
  private readonly enableDuplicateDetection: boolean
  private readonly enableLimitDetection: boolean
  private readonly skipCoordinateChecks: boolean
  private readonly checkGroupSize: boolean
  private readonly checkRotation: boolean
  private readonly polygons: readonly number[][][]
  private readonly furnitureConstraints: ReadonlyMap<string, FurnitureValidationConstraint> | null
  private readonly safeScaleRanges = new Map<string, [number, number]>()

  private readonly dupKeyById = new Map<string, string>()
  private readonly dupBuckets = new Map<string, Set<string>>()
  private readonly multiDupKeys = new Set<string>()
  private readonly itemOrderById = new Map<string, number>()
  private nextOrderSeq = 0

  private readonly groupIdById = new Map<string, number>()
  private readonly groupCounts = new Map<number, number>()
  private readonly oversizedGroupSet = new Set<number>()

  private readonly outOfBoundsSet = new Set<string>()
  private readonly invalidScaleSet = new Set<string>()
  private readonly invalidRotationSet = new Set<string>()
  private readonly invalidColorSet = new Set<string>()
  private readonly conflictingColorSet = new Set<string>()
  private revision = 0

  constructor(config: SchemeValidationConfig, options: SchemeValidationOptions = {}) {
    this.enableDuplicateDetection = config.enableDuplicateDetection
    this.enableLimitDetection = config.enableLimitDetection
    this.skipCoordinateChecks = isWorldBuildFilePath(options.schemeFilePath)
    this.checkGroupSize = options.checkGroupSize ?? true
    this.checkRotation = options.checkRotation ?? true
    this.polygons = options.buildableAreas ? Object.values(options.buildableAreas) : []
    this.furnitureConstraints = options.furnitureConstraints ?? null
  }

  getRevision(): number {
    return this.revision
  }

  reset(items: readonly AppItem[]): void {
    this.dupKeyById.clear()
    this.dupBuckets.clear()
    this.multiDupKeys.clear()
    this.itemOrderById.clear()
    this.nextOrderSeq = 0
    this.groupIdById.clear()
    this.groupCounts.clear()
    this.oversizedGroupSet.clear()
    this.outOfBoundsSet.clear()
    this.invalidScaleSet.clear()
    this.invalidRotationSet.clear()
    this.invalidColorSet.clear()
    this.conflictingColorSet.clear()
    this.revision += 1

    if (!this.enableDuplicateDetection && !this.enableLimitDetection) return

    for (let i = 0, len = items.length; i < len; i++) {
      this.addFreshItem(items[i]!, i)
    }
    this.nextOrderSeq = items.length
  }

  applyPatch(upserts: readonly AppItem[], removals: readonly string[]): void {
    if (!this.enableDuplicateDetection && !this.enableLimitDetection) return

    let changed = false
    let removedKnownItem = false

    for (let i = 0, len = removals.length; i < len; i++) {
      const removed = this.removeItem(removals[i]!)
      if (removed.changed) changed = true
      if (removed.existed) removedKnownItem = true
    }

    // 删除家具可能改变后续重排或再追加家具在 duplicateGroups 中的相对顺序。
    if (this.enableDuplicateDetection && removedKnownItem && this.multiDupKeys.size > 0) {
      changed = true
    }

    for (let i = 0, len = upserts.length; i < len; i++) {
      if (this.upsertItem(upserts[i]!)) changed = true
    }

    if (changed) {
      this.revision += 1
    }
  }

  getResult(itemOrder?: ReadonlyMap<string, number>): ValidationResult {
    const order = itemOrder ?? this.itemOrderById
    const duplicateGroups = this.enableDuplicateDetection
      ? Array.from(this.multiDupKeys, (key) => {
          const ids = Array.from(this.dupBuckets.get(key)!)
          if (ids.length > 1) {
            ids.sort((a, b) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity))
          }
          return ids
        }).sort((a, b) => (order.get(a[0]!) ?? Infinity) - (order.get(b[0]!) ?? Infinity))
      : []

    if (!this.enableLimitDetection) {
      return { duplicateGroups, limitIssues: emptyLimitIssues() }
    }

    return {
      duplicateGroups,
      limitIssues: {
        outOfBoundsItemIds: Array.from(this.outOfBoundsSet),
        oversizedGroups: Array.from(this.oversizedGroupSet),
        invalidScaleItemIds: Array.from(this.invalidScaleSet),
        invalidRotationItemIds: Array.from(this.invalidRotationSet),
        invalidColorItemIds: Array.from(this.invalidColorSet),
        conflictingColorItemIds: Array.from(this.conflictingColorSet),
      },
    }
  }

  private addFreshItem(item: AppItem, orderIndex: number): void {
    const id = item.internalId

    if (this.enableDuplicateDetection) {
      this.itemOrderById.set(id, orderIndex)
      this.addDuplicateEntry(id, getDuplicateItemKey(item))
    }

    if (!this.enableLimitDetection) return

    if (this.checkGroupSize && item.groupId > 0) {
      this.incrementGroup(id, item.groupId)
    }

    if (this.isItemOutOfBounds(item)) {
      this.outOfBoundsSet.add(id)
    }

    this.evaluateConstraints(item, false)
  }

  private upsertItem(item: AppItem): boolean {
    const id = item.internalId
    let changed = false

    if (this.enableDuplicateDetection) {
      if (!this.itemOrderById.has(id)) {
        this.itemOrderById.set(id, this.nextOrderSeq++)
      }

      const nextKey = getDuplicateItemKey(item)
      const prevKey = this.dupKeyById.get(id)
      if (prevKey !== nextKey) {
        if (prevKey !== undefined && this.removeDuplicateEntry(id, prevKey)) {
          changed = true
        }
        if (this.addDuplicateEntry(id, nextKey)) {
          changed = true
        }
      }
    }

    if (!this.enableLimitDetection) return changed

    if (this.checkGroupSize) {
      const prevGid = this.groupIdById.get(id) ?? 0
      const nextGid = item.groupId > 0 ? item.groupId : 0
      if (prevGid !== nextGid) {
        if (prevGid > 0 && this.decrementGroup(id, prevGid)) changed = true
        if (nextGid > 0 && this.incrementGroup(id, nextGid)) changed = true
      }
    }

    if (this.setFlag(this.outOfBoundsSet, id, this.isItemOutOfBounds(item))) {
      changed = true
    }

    if (this.evaluateConstraints(item, true)) {
      changed = true
    }

    return changed
  }

  private removeItem(id: string): { changed: boolean; existed: boolean } {
    let changed = false
    const existed = this.itemOrderById.has(id)

    if (this.enableDuplicateDetection) {
      this.itemOrderById.delete(id)
      const prevKey = this.dupKeyById.get(id)
      if (prevKey !== undefined && this.removeDuplicateEntry(id, prevKey)) {
        changed = true
      }
    }

    if (!this.enableLimitDetection) return { changed, existed }

    if (this.checkGroupSize) {
      const prevGid = this.groupIdById.get(id)
      if (prevGid !== undefined && this.decrementGroup(id, prevGid)) {
        changed = true
      }
    }

    if (this.outOfBoundsSet.delete(id)) changed = true
    if (this.invalidScaleSet.delete(id)) changed = true
    if (this.invalidRotationSet.delete(id)) changed = true
    if (this.invalidColorSet.delete(id)) changed = true
    if (this.conflictingColorSet.delete(id)) changed = true

    return { changed, existed }
  }

  private addDuplicateEntry(id: string, key: string): boolean {
    this.dupKeyById.set(id, key)
    let bucket = this.dupBuckets.get(key)
    if (!bucket) {
      bucket = new Set()
      this.dupBuckets.set(key, bucket)
    }
    bucket.add(id)
    if (bucket.size > 1) {
      this.multiDupKeys.add(key)
      return true
    }
    return false
  }

  private removeDuplicateEntry(id: string, key: string): boolean {
    this.dupKeyById.delete(id)
    const bucket = this.dupBuckets.get(key)
    if (!bucket) return false
    const wasMulti = bucket.size > 1
    bucket.delete(id)
    if (bucket.size <= 1) {
      this.multiDupKeys.delete(key)
    }
    if (bucket.size === 0) {
      this.dupBuckets.delete(key)
    }
    return wasMulti
  }

  private incrementGroup(id: string, gid: number): boolean {
    this.groupIdById.set(id, gid)
    const nextCount = (this.groupCounts.get(gid) ?? 0) + 1
    this.groupCounts.set(gid, nextCount)
    if (nextCount > MAX_GROUP_SIZE) {
      this.oversizedGroupSet.add(gid)
      return true
    }
    return false
  }

  private decrementGroup(id: string, gid: number): boolean {
    this.groupIdById.delete(id)
    const count = this.groupCounts.get(gid)
    if (count === undefined) return false
    const wasOversized = count > MAX_GROUP_SIZE
    const nextCount = count - 1
    if (nextCount <= MAX_GROUP_SIZE) {
      this.oversizedGroupSet.delete(gid)
    }
    if (nextCount <= 0) {
      this.groupCounts.delete(gid)
    } else {
      this.groupCounts.set(gid, nextCount)
    }
    return wasOversized
  }

  private setFlag(set: Set<string>, id: string, active: boolean): boolean {
    if (active) {
      if (set.has(id)) return false
      set.add(id)
      return true
    }
    return set.delete(id)
  }

  private isItemOutOfBounds(item: AppItem): boolean {
    if (this.skipCoordinateChecks) return false
    if (item.z < BUILD_Z_RANGE.min || item.z > BUILD_Z_RANGE.max) return true
    if (this.polygons.length === 0) return false
    const point = { x: item.x, y: item.y }
    return !this.polygons.some((polygon) => isPointInPolygon2D(point, polygon))
  }

  private getCachedSafeScaleRange(
    gameIdKey: string,
    scaleRange: [number, number]
  ): [number, number] {
    let cached = this.safeScaleRanges.get(gameIdKey)
    if (!cached) {
      cached = getSafeScaleRange(scaleRange)
      this.safeScaleRanges.set(gameIdKey, cached)
    }
    return cached
  }

  private evaluateConstraints(item: AppItem, clearExisting: boolean): boolean {
    const id = item.internalId
    let invalidColor = false
    let conflictingColor = false
    let invalidScale = false
    let invalidRotation = false

    if (this.furnitureConstraints) {
      const gameIdKey = item.gameId.toString()
      const constraints = this.furnitureConstraints.get(gameIdKey)
      if (constraints) {
        const colors = checkFurnitureColors(item.extra?.ColorMap, constraints.colorSchemes)
        invalidColor = colors.invalidColor
        conflictingColor = colors.conflictingColor

        if (constraints.scaleRange) {
          const scale = item.extra?.Scale ?? DEFAULT_SCALE
          const [min, max] = this.getCachedSafeScaleRange(gameIdKey, constraints.scaleRange)
          invalidScale =
            scale.X < min ||
            scale.X > max ||
            scale.Y < min ||
            scale.Y > max ||
            scale.Z < min ||
            scale.Z > max
        }

        if (this.checkRotation && constraints.rotationAllowed) {
          const rot = item.rotation
          const allowed = constraints.rotationAllowed
          invalidRotation =
            (!allowed.x && Math.abs(rot.x) > ROTATION_LIMIT_EPSILON) ||
            (!allowed.y && Math.abs(rot.y) > ROTATION_LIMIT_EPSILON) ||
            (!allowed.z && Math.abs(rot.z) > ROTATION_LIMIT_EPSILON)
        }
      }
    }

    if (!clearExisting) {
      if (invalidColor) this.invalidColorSet.add(id)
      if (conflictingColor) this.conflictingColorSet.add(id)
      if (invalidScale) this.invalidScaleSet.add(id)
      if (invalidRotation) this.invalidRotationSet.add(id)
      return invalidColor || conflictingColor || invalidScale || invalidRotation
    }

    let changed = false
    if (this.setFlag(this.invalidColorSet, id, invalidColor)) changed = true
    if (this.setFlag(this.conflictingColorSet, id, conflictingColor)) changed = true
    if (this.setFlag(this.invalidScaleSet, id, invalidScale)) changed = true
    if (this.setFlag(this.invalidRotationSet, id, invalidRotation)) changed = true
    return changed
  }
}
