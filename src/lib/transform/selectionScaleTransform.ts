import { Matrix4, Quaternion, Vector3 } from 'three'
import type { AppItem } from '@/types/editor'
import { matrixTransform } from './matrixTransform'
import { usesDirectScale } from './furnitureScale'
import { nextFloat64 } from './scaleLimits'

export type SelectionScaleAxis = 'X' | 'Y' | 'Z' | 'XYZ'

export interface SelectionScaleFactors {
  x: number
  y: number
  z: number
}

export type VisualScaleAxis = 'x' | 'y' | 'z'

export type ScaleRangeResolver = (
  item: AppItem,
  dataAxis: 'X' | 'Y' | 'Z'
) => [number, number] | null

export const MIN_POSITIVE_SCALE = 1e-3

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

/**
 * 将界面/Gizmo 的视觉轴映射到游戏存档的 Scale 轴。
 */
export function visualScaleAxisToDataAxis(axis: VisualScaleAxis, gameId?: number): 'X' | 'Y' | 'Z' {
  if (gameId !== undefined && usesDirectScale(gameId)) {
    return axis === 'x' ? 'X' : axis === 'y' ? 'Y' : 'Z'
  }
  return axis === 'x' ? 'Y' : axis === 'y' ? 'X' : 'Z'
}

export interface VisualScale {
  x: number
  y: number
  z: number
}

export interface DataScale {
  X: number
  Y: number
  Z: number
}

/** 存档 Scale 转视觉轴；轴对应关系只由 visualScaleAxisToDataAxis 提供。 */
export function dataScaleToVisualScale(
  scale: Partial<DataScale> = {},
  gameId?: number
): VisualScale {
  return {
    x: scale[visualScaleAxisToDataAxis('x', gameId)] ?? 1,
    y: scale[visualScaleAxisToDataAxis('y', gameId)] ?? 1,
    z: scale.Z ?? 1,
  }
}

/** 家具自身的视觉轴转存档 Scale。 */
export function visualScaleToDataScale(scale: VisualScale, gameId?: number): DataScale {
  const result: DataScale = { X: 1, Y: 1, Z: 1 }
  for (const axis of ['x', 'y', 'z'] as const) {
    result[visualScaleAxisToDataAxis(axis, gameId)] = scale[axis]
  }
  return result
}

export type ScaleWeights = Record<keyof DataScale, Vector3>

// 存档不支持剪切。保持家具朝向，取 Rᵀ diag(f) R 的对角线，R 为家具相对工作轴的旋转。
export function getSelectionScaleWeights(items: AppItem[], rotation = new Quaternion()) {
  const inverse = rotation.clone().invert()
  const world = new Matrix4()
  return items.map((item) => {
    matrixTransform.buildWorldMatrixFromItemInto(item, world, true)
    const weights = { X: new Vector3(), Y: new Vector3(), Z: new Vector3() }
    let column = 0
    for (const axis of ['x', 'y', 'z'] as const) {
      const v = weights[visualScaleAxisToDataAxis(axis, item.gameId)]
      v.setFromMatrixColumn(world, column++).normalize().applyQuaternion(inverse)
      v.multiply(v)
      // 正交轴上的浮点残差不能让无关分量参与限幅。
      if (v.x < Number.EPSILON) v.x = 0
      if (v.y < Number.EPSILON) v.y = 0
      if (v.z < Number.EPSILON) v.z = 0
      const sum = v.x + v.y + v.z
      v.set(v.x / sum, v.y / sum, v.z / sum)
    }
    return weights
  })
}

// 反解 current * (1 + weight * (factor - 1)) = bound，边界向合法区间内舍入。
function factorLimit(current: number, bound: number, weight: number, direction: 1 | -1) {
  let ratio = bound / current
  if ((current * ratio - bound) * direction < 0) ratio = nextFloat64(ratio, direction)
  if (weight === 1 || ratio === 1) return ratio

  const delta = nextFloat64(ratio - 1, direction)
  const projected = nextFloat64(delta / weight, direction)
  return nextFloat64(1 + projected, direction)
}

export function constrainSelectionScaleFactors(
  requested: SelectionScaleFactors,
  axis: SelectionScaleAxis,
  items: AppItem[],
  resolveScaleRange: ScaleRangeResolver,
  weights = getSelectionScaleWeights(items)
): SelectionScaleFactors {
  const key = axis === 'X' ? 'x' : axis === 'Y' ? 'y' : 'z'
  let min = Number.MIN_VALUE
  let max = Infinity
  for (const [index, item] of items.entries()) {
    for (const dataAxis of ['X', 'Y', 'Z'] as const) {
      const weight = axis === 'XYZ' ? 1 : weights[index]![dataAxis][key]
      const current = item.extra.Scale?.[dataAxis] ?? 1
      if (!weight || current <= 0) continue

      const range = resolveScaleRange(item, dataAxis)
      const lower = range && range[0] > 0 ? range[0] : MIN_POSITIVE_SCALE
      min = Math.max(min, factorLimit(current, lower, weight, 1))
      if (range && Number.isFinite(range[1])) {
        max = Math.min(max, factorLimit(current, range[1], weight, -1))
      }
    }
  }

  // 旧数据已经超限时仍允许保持原值。
  if (min === Number.MIN_VALUE) min = MIN_POSITIVE_SCALE
  const raw = axis === 'XYZ' ? (requested.x + requested.y + requested.z) / 3 : requested[key]
  const factor = clamp(Number.isFinite(raw) ? raw : 1, Math.min(min, 1), Math.max(max, 1))
  return axis === 'XYZ' ? { x: factor, y: factor, z: factor } : { x: 1, y: 1, z: 1, [key]: factor }
}

export function scaleItemsAroundPivot(
  items: AppItem[],
  pivotWorldPosition: Vector3,
  pivotWorldQuaternion: Quaternion,
  factors: SelectionScaleFactors,
  weights = getSelectionScaleWeights(items, pivotWorldQuaternion)
): AppItem[] {
  // 第一步：缓存 Pivot 逆旋转，把世界空间偏移转换到当前变换坐标系。
  const inversePivotRotation = pivotWorldQuaternion.clone().invert()
  const factorVector = new Vector3(factors.x, factors.y, factors.z)
  const delta = new Vector3(factors.x - 1, factors.y - 1, factors.z - 1)
  function project(w: Vector3) {
    if (factors.x === factors.y && factors.y === factors.z) return factors.x
    if (w.x === 1) return factors.x
    if (w.y === 1) return factors.y
    if (w.z === 1) return factors.z
    return 1 + w.dot(delta)
  }

  return items.map((item, index) => {
    // 第二步：将游戏数据坐标转换到 Three.js 世界空间，统一处理 Y 轴翻转。
    const worldPosition = matrixTransform.dataPositionToWorld(item)
    // 第三步：以 Pivot 为原点，在当前变换坐标系中缩放物品的位置偏移。
    const scaledOffset = new Vector3(worldPosition.x, worldPosition.y, worldPosition.z)
      .sub(pivotWorldPosition)
      .applyQuaternion(inversePivotRotation)
      .multiply(factorVector)
      .applyQuaternion(pivotWorldQuaternion)

    // 第四步：把缩放后的世界坐标转换回可写入存档的数据坐标。
    const nextWorldPosition = scaledOffset.add(pivotWorldPosition)
    const nextDataPosition = matrixTransform.worldPositionToData(nextWorldPosition)
    const currentScale = item.extra.Scale ?? { X: 1, Y: 1, Z: 1 }
    const w = weights[index]!

    // 第五步：生成全新的顶层对象和 extra，确保引用式事务引擎能识别缩放变化。
    return {
      ...item,
      x: nextDataPosition.x,
      y: nextDataPosition.y,
      z: nextDataPosition.z,
      extra: {
        ...item.extra,
        Scale: {
          X: currentScale.X * project(w.X),
          Y: currentScale.Y * project(w.Y),
          Z: currentScale.Z * project(w.Z),
        },
      },
    }
  })
}

/**
 * 以视觉轴语义绝对设置一批物品的自身缩放。
 */
export function setItemsAbsoluteScale(
  items: AppItem[],
  axis: VisualScaleAxis,
  requestedValue: number,
  resolveScaleRange: ScaleRangeResolver
): AppItem[] {
  return items.map((item) => {
    const dataAxis = visualScaleAxisToDataAxis(axis, item.gameId)
    // 第二步：仅约束本次明确设置的轴，不顺带修正其他轴上的既有数据；无限制时仍要求严格 > 0。
    const range = resolveScaleRange(item, dataAxis)
    const currentScale = item.extra.Scale ?? { X: 1, Y: 1, Z: 1 }
    const minScale = range && range[0] > 0 ? range[0] : MIN_POSITIVE_SCALE
    const maxScale = range ? range[1] : Infinity
    const nextValue = Number.isFinite(requestedValue)
      ? clamp(requestedValue, minScale, maxScale)
      : Math.max(MIN_POSITIVE_SCALE, currentScale[dataAxis] ?? 1)

    // 第三步：生成新的 item、extra 和 Scale 引用，供历史事务按引用捕获差异。
    return {
      ...item,
      extra: {
        ...item.extra,
        Scale: {
          ...currentScale,
          [dataAxis]: nextValue,
        },
      },
    }
  })
}
