import { Quaternion, Vector3 } from 'three'
import type { AppItem } from '@/types/editor'
import { matrixTransform } from './matrixTransform'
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
export function visualScaleAxisToDataAxis(axis: VisualScaleAxis): 'X' | 'Y' | 'Z' {
  // 渲染矩阵约定视觉 X/Y 分别对应存档 Scale.Y/X，Z 轴保持不变。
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
export function dataScaleToVisualScale(scale: Partial<DataScale> = {}): VisualScale {
  return {
    x: scale[visualScaleAxisToDataAxis('x')] ?? 1,
    y: scale[visualScaleAxisToDataAxis('y')] ?? 1,
    z: scale[visualScaleAxisToDataAxis('z')] ?? 1,
  }
}

/** 视觉轴转存档 Scale；AI 与侧栏写入共用，不另写 X/Y 交换。 */
export function visualScaleToDataScale(scale: VisualScale): DataScale {
  const result: DataScale = { X: 1, Y: 1, Z: 1 }
  for (const axis of ['x', 'y', 'z'] as const) {
    result[visualScaleAxisToDataAxis(axis)] = scale[axis]
  }
  return result
}

function getFactorRange(
  items: AppItem[],
  dataAxis: 'X' | 'Y' | 'Z',
  resolveScaleRange: ScaleRangeResolver
): [number, number] {
  // 即使关闭限制检测，仍须保证缩放倍率严格为正且不会产生 <= 0 的绝对缩放。
  let minFactor = Number.MIN_VALUE
  let maxFactor = Infinity

  for (const item of items) {
    const range = resolveScaleRange(item, dataAxis)
    const currentScale = item.extra.Scale?.[dataAxis] ?? 1
    if (currentScale <= 0) continue

    const minScale = range && range[0] > 0 ? range[0] : MIN_POSITIVE_SCALE
    const maxScale = range ? range[1] : Infinity

    // 除法再乘回当前 Scale 可能跨过边界，修正到最终乘积仍合法的倍率。
    let itemMinFactor = minScale / currentScale
    if (currentScale * itemMinFactor < minScale) {
      itemMinFactor = nextFloat64(itemMinFactor, 1)
    }
    minFactor = Math.max(minFactor, itemMinFactor)

    if (Number.isFinite(maxScale)) {
      let itemMaxFactor = maxScale / currentScale
      if (currentScale * itemMaxFactor > maxScale) {
        itemMaxFactor = nextFloat64(itemMaxFactor, -1)
      }
      maxFactor = Math.min(maxFactor, itemMaxFactor)
    }
  }

  if (minFactor === Number.MIN_VALUE) {
    minFactor = MIN_POSITIVE_SCALE
  }

  // 已经超限的旧数据不能在触发缩放时被自动改写；始终允许倍率 1，
  // 但只允许继续向合法范围的方向拖动。
  return [Math.min(1, minFactor), Math.max(1, maxFactor)]
}

export function constrainSelectionScaleFactors(
  requested: SelectionScaleFactors,
  axis: SelectionScaleAxis,
  items: AppItem[],
  resolveScaleRange: ScaleRangeResolver
): SelectionScaleFactors {
  // 未被当前手柄控制的轴保持倍率 1，避免单轴拖拽污染其他数据轴。
  const next = { x: 1, y: 1, z: 1 }

  if (axis === 'XYZ') {
    // 等比缩放必须在三个数据轴和全部选中物品之间寻找同一个合法倍率。
    let minFactor = Number.MIN_VALUE
    let maxFactor = Infinity

    // 分别取得 X/Y/Z 的共同范围，再取三者交集。
    for (const dataAxis of ['X', 'Y', 'Z'] as const) {
      const [axisMin, axisMax] = getFactorRange(items, dataAxis, resolveScaleRange)
      minFactor = Math.max(minFactor, axisMin)
      maxFactor = Math.min(maxFactor, axisMax)
    }

    // Shift 等比缩放会传入三个相同值；取平均可消除极小的浮点差异。
    const rawUniform = (requested.x + requested.y + requested.z) / 3
    const requestedUniform = Number.isFinite(rawUniform) ? rawUniform : 1
    // 将请求倍率裁剪到由最终绝对 Scale 反推得到的共同范围。
    const uniform = clamp(requestedUniform, minFactor, Math.max(minFactor, maxFactor))
    return { x: uniform, y: uniform, z: uniform }
  }

  // 视觉局部 X/Y 与游戏存档 Scale.Y/X 交叉对应，这里按正式轴映射查询约束。
  if (axis === 'X') {
    const [min, max] = getFactorRange(items, 'Y', resolveScaleRange)
    next.x = clamp(Number.isFinite(requested.x) ? requested.x : 1, min, max)
  } else if (axis === 'Y') {
    const [min, max] = getFactorRange(items, 'X', resolveScaleRange)
    next.y = clamp(Number.isFinite(requested.y) ? requested.y : 1, min, max)
  } else {
    const [min, max] = getFactorRange(items, 'Z', resolveScaleRange)
    next.z = clamp(Number.isFinite(requested.z) ? requested.z : 1, min, max)
  }

  return next
}

export function scaleItemsAroundPivot(
  items: AppItem[],
  pivotWorldPosition: Vector3,
  pivotWorldQuaternion: Quaternion,
  factors: SelectionScaleFactors
): AppItem[] {
  // 第一步：缓存 Pivot 逆旋转，把世界空间偏移转换到当前变换坐标系。
  const inversePivotRotation = pivotWorldQuaternion.clone().invert()
  const factorVector = new Vector3(factors.x, factors.y, factors.z)

  return items.map((item) => {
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

    // 第五步：生成全新的顶层对象和 extra，确保引用式事务引擎能识别缩放变化。
    return {
      ...item,
      x: nextDataPosition.x,
      y: nextDataPosition.y,
      z: nextDataPosition.z,
      extra: {
        ...item.extra,
        Scale: {
          // 第六步：沿用项目既有约定，视觉 X/Y 分别写入存档 Scale.Y/X。
          X: currentScale.X * factors.y,
          Y: currentScale.Y * factors.x,
          Z: currentScale.Z * factors.z,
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
  // 第一步：轴映射只在共享缩放模块内发生，调用方始终使用界面所见的 x/y/z。
  const dataAxis = visualScaleAxisToDataAxis(axis)

  return items.map((item) => {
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
