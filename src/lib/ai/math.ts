import {
  convertPositionGlobalToWorking,
  convertPositionWorkingToGlobal,
} from '../transform/coordinateTransform'
import { isPointInBuildArea } from '../scheme/schemeValidation'
import { computeSpeciesTotalLoad, resolveHomeLoadCellFromWorldPos } from '../scheme/homeLoad'
import type { AnalysisItem, AnalysisVector3 } from '../sceneAnalysis/types'
import type { BuildAreaInfo } from './types'

interface ViewportCameraMatrices {
  viewMatrix: readonly number[]
  projectionMatrix: readonly number[]
  position?: AnalysisVector3
}

function isMat4(value: unknown): value is readonly number[] {
  return (
    Array.isArray(value) &&
    value.length === 16 &&
    value.every((n) => typeof n === 'number' && Number.isFinite(n))
  )
}

function extractViewportCamera(viewOrCamera: unknown): ViewportCameraMatrices {
  if (!viewOrCamera || typeof viewOrCamera !== 'object')
    throw new Error('camera must come from api.camera()')
  const raw = viewOrCamera as Record<string, unknown>
  const candidate =
    raw.details && typeof raw.details === 'object' && 'camera' in (raw.details as object)
      ? (raw.details as { camera?: unknown }).camera
      : 'camera' in raw
        ? raw.camera
        : raw
  if (!candidate || typeof candidate !== 'object')
    throw new Error('camera must come from api.camera()')
  const camera = candidate as Record<string, unknown>
  if (!isMat4(camera.viewMatrix) || !isMat4(camera.projectionMatrix))
    throw new Error('camera requires 16-number viewMatrix and projectionMatrix')
  const rawPos = camera.position as Record<string, unknown> | undefined
  const position =
    rawPos &&
    typeof rawPos === 'object' &&
    typeof rawPos.x === 'number' &&
    Number.isFinite(rawPos.x) &&
    typeof rawPos.y === 'number' &&
    Number.isFinite(rawPos.y) &&
    typeof rawPos.z === 'number' &&
    Number.isFinite(rawPos.z)
      ? { x: rawPos.x, y: rawPos.y, z: rawPos.z }
      : undefined
  return {
    viewMatrix: camera.viewMatrix,
    projectionMatrix: camera.projectionMatrix,
    position,
  }
}

function mulMat4(
  m: readonly number[],
  x: number,
  y: number,
  z: number,
  w: number
): [number, number, number, number] {
  return [
    m[0]! * x + m[4]! * y + m[8]! * z + m[12]! * w,
    m[1]! * x + m[5]! * y + m[9]! * z + m[13]! * w,
    m[2]! * x + m[6]! * y + m[10]! * z + m[14]! * w,
    m[3]! * x + m[7]! * y + m[11]! * z + m[15]! * w,
  ]
}

function clipPoint(point: AnalysisVector3, camera: ViewportCameraMatrices) {
  const [cx, cy, cz, cw] = mulMat4(camera.viewMatrix, point.x, point.y, point.z, 1)
  const [x, y, z, w] = mulMat4(camera.projectionMatrix, cx, cy, cz, cw)
  return { x, y, z, w, distance: Math.hypot(cx, cy, cz) }
}

function aabbCorners(bounds: NonNullable<AnalysisItem['bounds']>): AnalysisVector3[] {
  const { min, max } = bounds
  return [
    { x: min.x, y: min.y, z: min.z },
    { x: max.x, y: min.y, z: min.z },
    { x: min.x, y: max.y, z: min.z },
    { x: max.x, y: max.y, z: min.z },
    { x: min.x, y: min.y, z: max.z },
    { x: max.x, y: min.y, z: max.z },
    { x: min.x, y: max.y, z: max.z },
    { x: max.x, y: max.y, z: max.z },
  ]
}

export const scriptMath = {
  groupBy<T>(values: T[], key: (value: T) => string | number) {
    const result: Record<string, T[]> = Object.create(null)
    for (const value of values) (result[String(key(value))] ??= []).push(value)
    return result
  },
  distribution(values: number[], precision = 1) {
    if (!Number.isFinite(precision) || precision <= 0) throw new Error('precision must be positive')
    if (values.some((value) => !Number.isFinite(value)))
      throw new Error('distribution values must be finite')
    const counts = new Map<number, number>()
    for (const value of values) {
      const key = Math.round(value / precision) * precision
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return [...counts].sort(([a], [b]) => a - b).map(([value, count]) => ({ value, count }))
  },
  dominantFrame(items: AnalysisItem[]) {
    if (!items.length) throw new Error('Cannot frame an empty set')
    const bins = new Map<number, number[]>()
    for (const i of items) {
      const angle = ((i.rotation.z % 90) + 90) % 90
      const key = Math.round(angle) % 90
      const bin = bins.get(key) ?? []
      bin.push(angle)
      bins.set(key, bin)
    }
    const support = [...bins.values()].sort((a, b) => b.length - a.length)[0]!
    const radians = support.map((angle) => (angle * Math.PI) / 45)
    const sine = radians.reduce((sum, angle) => sum + Math.sin(angle), 0)
    const cosine = radians.reduce((sum, angle) => sum + Math.cos(angle), 0)
    const yaw = ((Math.atan2(sine, cosine) * 45) / Math.PI + 90) % 90
    const min = { x: Infinity, y: Infinity },
      max = { x: -Infinity, y: -Infinity }
    for (const i of items)
      for (const axis of ['x', 'y'] as const) {
        min[axis] = Math.min(min[axis], i.position[axis])
        max[axis] = Math.max(max[axis], i.position[axis])
      }
    return {
      yaw,
      support: support.length,
      origin: { x: (min.x + max.x) / 2, y: (min.y + max.y) / 2, z: 0 },
    }
  },
  toFrame(position: AnalysisVector3, frame: { yaw: number; origin: AnalysisVector3 }) {
    return convertPositionGlobalToWorking(
      {
        x: position.x - frame.origin.x,
        y: position.y - frame.origin.y,
        z: position.z - frame.origin.z,
      },
      { x: 0, y: 0, z: frame.yaw }
    )
  },
  fromFrame(position: AnalysisVector3, frame: { yaw: number; origin: AnalysisVector3 }) {
    const p = convertPositionWorkingToGlobal(position, { x: 0, y: 0, z: frame.yaw })
    return { x: p.x + frame.origin.x, y: p.y + frame.origin.y, z: p.z + frame.origin.z }
  },
  gap(a: AnalysisItem['bounds'], b: AnalysisItem['bounds']) {
    if (!a || !b) return null
    return Math.hypot(
      ...(['x', 'y', 'z'] as const).map((axis) =>
        Math.max(0, a.min[axis] - b.max[axis], b.min[axis] - a.max[axis])
      )
    )
  },
  inBuildArea(
    point: { x: number; y: number; z?: number },
    buildArea: Pick<BuildAreaInfo, 'zRange' | 'polygons'>
  ) {
    if (
      !point ||
      typeof point.x !== 'number' ||
      !Number.isFinite(point.x) ||
      typeof point.y !== 'number' ||
      !Number.isFinite(point.y) ||
      (point.z !== undefined && (typeof point.z !== 'number' || !Number.isFinite(point.z)))
    )
      throw new Error('point must have finite x, y (and optional z)')
    if (!buildArea || !buildArea.zRange || !Array.isArray(buildArea.polygons))
      throw new Error('buildArea must come from api.buildArea()')
    return isPointInBuildArea(point, buildArea)
  },
  speciesLoad(unitLoad: number, count = 1) {
    if (typeof unitLoad !== 'number' || !Number.isFinite(unitLoad) || unitLoad < 0)
      throw new Error('unitLoad must be a finite nonnegative number')
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)
      throw new Error('count must be a nonnegative integer')
    return computeSpeciesTotalLoad(unitLoad, count)
  },
  homeLoadCell(point: { x: number; y: number; z?: number }) {
    if (
      !point ||
      typeof point.x !== 'number' ||
      !Number.isFinite(point.x) ||
      typeof point.y !== 'number' ||
      !Number.isFinite(point.y) ||
      (point.z !== undefined && (typeof point.z !== 'number' || !Number.isFinite(point.z)))
    )
      throw new Error('point must have finite x, y (and optional z)')
    return resolveHomeLoadCellFromWorldPos(point)
  },
  inViewport<T extends Pick<AnalysisItem, 'position' | 'bounds'>>(
    items: readonly T[],
    viewOrCamera: unknown,
    options: { margin?: number } = {}
  ) {
    if (!Array.isArray(items)) throw new Error('items must be a furniture array')
    const margin = options?.margin ?? 0
    if (typeof margin !== 'number' || !Number.isFinite(margin) || margin < -0.49)
      throw new Error('margin must be a finite number >= -0.49')
    const camera = extractViewportCamera(viewOrCamera)
    const limit = 1 + 2 * margin
    const results: { item: T; screen: { x: number; y: number }; distance: number }[] = []

    for (const item of items) {
      if (!item?.position) continue
      const clips = item.bounds
        ? aabbCorners(item.bounds).map((corner) => clipPoint(corner, camera))
        : [clipPoint(item.position, camera)]
      if (
        clips.every((c) => c.x < -limit * c.w) ||
        clips.every((c) => c.x > limit * c.w) ||
        clips.every((c) => c.y < -limit * c.w) ||
        clips.every((c) => c.y > limit * c.w) ||
        clips.every((c) => c.z < -c.w) ||
        clips.every((c) => c.z > c.w)
      )
        continue
      if (!item.bounds && clips[0]!.w <= 1e-8) continue

      const center = item.bounds
        ? {
            x: (item.bounds.min.x + item.bounds.max.x) / 2,
            y: (item.bounds.min.y + item.bounds.max.y) / 2,
            z: (item.bounds.min.z + item.bounds.max.z) / 2,
          }
        : item.position
      const centerClip = clipPoint(center, camera)
      let screen: { x: number; y: number }
      let distance = centerClip.distance
      if (centerClip.w > 1e-8) {
        screen = {
          x: (centerClip.x / centerClip.w + 1) / 2,
          y: (1 - centerClip.y / centerClip.w) / 2,
        }
      } else {
        const front = clips.filter((c) => c.w > 1e-8)
        if (!front.length) continue
        screen = {
          x: front.reduce((sum, c) => sum + (c.x / c.w + 1) / 2, 0) / front.length,
          y: front.reduce((sum, c) => sum + (1 - c.y / c.w) / 2, 0) / front.length,
        }
        if (item.bounds && camera.position) {
          const { x: px, y: py, z: pz } = camera.position
          const dx = Math.max(item.bounds.min.x - px, 0, px - item.bounds.max.x)
          const dy = Math.max(item.bounds.min.y - py, 0, py - item.bounds.max.y)
          const dz = Math.max(item.bounds.min.z - pz, 0, pz - item.bounds.max.z)
          distance = Math.hypot(dx, dy, dz)
        } else {
          distance = Math.min(...front.map((c) => c.distance))
        }
      }
      results.push({ item, screen, distance })
    }

    return results.sort((a, b) => a.distance - b.distance)
  },
}
