import { Box3, Vector3 } from 'three'
import {
  getOBBProjectionRadius,
  getOBBSeparatingAxes,
  hasOBBFaceContactAfterTranslation,
  intersectsOBBAfterTranslation,
  type OBB,
} from './collision'

export interface TranslationSnapBody {
  id: string
  obb: OBB
  bounds: Box3
}

export interface TranslationSnapContact {
  movingId: string
  targetId: string
  /** 完整 SAT 轴索引：目标面、移动物面、双方边方向叉积。 */
  axis: number
  side: -1 | 1
}

export interface TranslationSnapResult {
  offset: Vector3
  contact: TranslationSnapContact
  distance: number
}

interface TranslationSnapOptions {
  moving: readonly TranslationSnapBody[]
  targets: readonly TranslationSnapBody[]
  /** Optional per-body spatial lookup returning only targets within `margin` of `bounds`. */
  queryTargets?: (bounds: Box3, margin: number, out: TranslationSnapBody[]) => void
  /** 当前允许移动的世界空间正交单位向量；单轴一个，平面两个。 */
  movementAxes: readonly Vector3[]
  threshold: number
  allowEdgeSnap?: boolean
  preferredContact?: TranslationSnapContact | null
  releaseThreshold?: number
}

const EPSILON = 1e-6
const scratchCenterDelta = new Vector3()
const scratchProjectedNormal = new Vector3()
const scratchCandidateOffset = new Vector3()

export function createTranslationSnapBody(id: string, obb: OBB): TranslationSnapBody {
  return { id, obb, bounds: obb.getAABB() }
}

function sameContact(a: TranslationSnapContact, b?: TranslationSnapContact | null): boolean {
  return (
    !!b &&
    a.movingId === b.movingId &&
    a.targetId === b.targetId &&
    a.axis === b.axis &&
    a.side === b.side
  )
}

interface ContactCandidate {
  axis: number
  side: -1 | 1
  offset: Vector3
}

function getContactCandidates(
  moving: OBB,
  target: OBB,
  movementAxes: readonly Vector3[],
  limit: number
): ContactCandidate[] {
  scratchCenterDelta.subVectors(target.center, moving.center)
  const axes = getOBBSeparatingAxes(moving, target)

  if (movementAxes.length === 1) {
    const direction = movementAxes[0]!
    let enter = -Infinity
    let exit = Infinity
    let enterAxis = -1
    let enterSide: -1 | 1 = -1
    let exitAxis = -1
    let exitSide: -1 | 1 = 1

    // 每条 SAT 轴约束 t 的一个区间，取交集就是沿拖拽直线能够接触/相交的区间。
    // 只保留最终两个边界，避免遗漏移动物的面或边对边接触，也不会选择穿透位置。
    for (let axis = 0; axis < axes.length; axis++) {
      const normal = axes[axis]!
      const center = scratchCenterDelta.dot(normal)
      const radius = getOBBProjectionRadius(moving, normal) + getOBBProjectionRadius(target, normal)
      const speed = normal.dot(direction)
      if (Math.abs(speed) < EPSILON) {
        if (Math.abs(center) > radius + EPSILON) return []
        continue
      }
      const lowerSide: -1 | 1 = speed > 0 ? -1 : 1
      const lower = (center + lowerSide * radius) / speed
      const upper = (center - lowerSide * radius) / speed
      if (lower > enter) {
        enter = lower
        enterAxis = axis
        enterSide = lowerSide
      }
      if (upper < exit) {
        exit = upper
        exitAxis = axis
        exitSide = lowerSide === -1 ? 1 : -1
      }
      if (enter > exit + EPSILON) return []
    }

    const dirLen = direction.length()
    const candidates: ContactCandidate[] = []
    if (enterAxis !== -1 && Math.abs(enter) * dirLen <= limit) {
      candidates.push({
        axis: enterAxis,
        side: enterSide,
        offset: direction.clone().multiplyScalar(enter),
      })
    }
    if (exitAxis !== -1 && Math.abs(exit) * dirLen <= limit) {
      candidates.push({
        axis: exitAxis,
        side: exitSide,
        offset: direction.clone().multiplyScalar(exit),
      })
    }
    return candidates
  }

  const candidates: ContactCandidate[] = []
  for (let axis = 0; axis < axes.length; axis++) {
    const normal = axes[axis]!
    scratchProjectedNormal.set(0, 0, 0)
    for (let i = 0; i < movementAxes.length; i++) {
      const direction = movementAxes[i]!
      scratchProjectedNormal.addScaledVector(direction, normal.dot(direction))
    }
    const denominator = scratchProjectedNormal.lengthSq()
    if (denominator < EPSILON * EPSILON) continue

    const center = scratchCenterDelta.dot(normal)
    const radius = getOBBProjectionRadius(moving, normal) + getOBBProjectionRadius(target, normal)
    const invProjLen = 1 / Math.sqrt(denominator)
    for (let sideIdx = 0; sideIdx < 2; sideIdx++) {
      const side: -1 | 1 = sideIdx === 0 ? -1 : 1
      const signedNumerator = center + side * radius
      if (Math.abs(signedNumerator) * invProjLen > limit) continue

      scratchCandidateOffset
        .copy(scratchProjectedNormal)
        .multiplyScalar(signedNumerator / denominator)
      if (intersectsOBBAfterTranslation(moving, target, scratchCandidateOffset)) {
        candidates.push({ axis, side, offset: scratchCandidateOffset.clone() })
      }
    }
  }
  return candidates
}

/**
 * 从原始拖拽位置求一次完整的接触修正。包围盒仅用于粗筛，最终接触由真实 OBB 验证。
 * 所有选中物共享返回的位移；函数不修改输入，也不把上一帧吸附位移累加到本帧。
 */
export function solveTranslationSnap({
  moving,
  targets,
  queryTargets,
  movementAxes,
  threshold,
  allowEdgeSnap = true,
  preferredContact,
  releaseThreshold = threshold,
}: TranslationSnapOptions): TranslationSnapResult | null {
  if (moving.length === 0 || movementAxes.length === 0 || threshold <= 0) return null

  const searchDistance = preferredContact ? Math.max(threshold, releaseThreshold) : threshold
  let best: TranslationSnapResult | null = null

  const evaluatePair = (
    body: TranslationSnapBody,
    target: TranslationSnapBody
  ): TranslationSnapResult | null => {
    const candidates = getContactCandidates(body.obb, target.obb, movementAxes, searchDistance)
    for (const { axis, side, offset } of candidates) {
      const contact: TranslationSnapContact = {
        movingId: body.id,
        targetId: target.id,
        axis,
        side,
      }
      const preferred = sameContact(contact, preferredContact)
      const limit = preferred ? searchDistance : threshold
      const distance = offset.length()
      if (distance > limit) continue
      if (!preferred && best && distance >= best.distance - EPSILON) continue
      if (!allowEdgeSnap && !hasOBBFaceContactAfterTranslation(body.obb, target.obb, offset))
        continue

      const result = { offset, contact, distance }
      if (preferred) return result
      best = result
    }
    return null
  }

  if (queryTargets) {
    const localTargets: TranslationSnapBody[] = []
    for (const body of moving) {
      localTargets.length = 0
      queryTargets(body.bounds, searchDistance, localTargets)
      for (let i = 0; i < localTargets.length; i++) {
        const preferred = evaluatePair(body, localTargets[i]!)
        if (preferred) return preferred
      }
    }
    return best
  }

  const selectionBounds = new Box3()
  for (const body of moving) selectionBounds.union(body.bounds)
  selectionBounds.expandByScalar(searchDistance)

  const pairBounds = new Box3()
  for (const target of targets) {
    if (!selectionBounds.intersectsBox(target.bounds)) continue

    for (const body of moving) {
      pairBounds.copy(body.bounds).expandByScalar(searchDistance)
      if (!pairBounds.intersectsBox(target.bounds)) continue
      const preferred = evaluatePair(body, target)
      if (preferred) return preferred
    }
  }

  return best
}
