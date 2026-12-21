import { describe, expect, it } from 'vitest'
import {
  BUILD_Z_RANGE,
  IncrementalSchemeValidator,
  MAX_GROUP_SIZE,
  ROTATION_LIMIT_EPSILON,
  validateSchemeItems,
  type FurnitureValidationConstraint,
} from '@/lib/scheme/schemeValidation'
import type { AppItem } from '@/types/editor'
import type { ValidationResult } from '@/types/persistence'
import { makeAppItem } from '../../fixtures/item'

function normalizeValidationResult(result: ValidationResult): ValidationResult {
  // duplicateGroups 必须与 validateSchemeItems 保持逐组内与组间完全一致的方案顺序（validationStore 依赖 group[0] 为保留项）。
  return {
    duplicateGroups: result.duplicateGroups.map((group) => [...group]),
    limitIssues: {
      outOfBoundsItemIds: [...result.limitIssues.outOfBoundsItemIds].sort(),
      oversizedGroups: [...result.limitIssues.oversizedGroups].sort((a, b) => a - b),
      invalidScaleItemIds: [...result.limitIssues.invalidScaleItemIds].sort(),
      invalidRotationItemIds: [...result.limitIssues.invalidRotationItemIds].sort(),
      invalidColorItemIds: [...result.limitIssues.invalidColorItemIds].sort(),
      conflictingColorItemIds: [...result.limitIssues.conflictingColorItemIds].sort(),
    },
  }
}

const buildableAreas: Record<string, number[][]> = {
  main: [
    [-500, -500],
    [500, -500],
    [500, 500],
    [-500, 500],
  ],
}

const furnitureConstraints = new Map<string, FurnitureValidationConstraint>([
  [
    '1001',
    {
      scaleRange: [0.8, 1.2],
      rotationAllowed: { x: false, y: false, z: true },
      colorSchemes: [1, 2, 3],
    },
  ],
  [
    '1002',
    {
      scaleRange: [0.5, 2.0],
      rotationAllowed: { x: true, y: true, z: true },
      colorSchemes: [0, 1],
    },
  ],
])

describe('IncrementalSchemeValidator equivalence with validateSchemeItems', () => {
  it('matches full validation across duplicate, group size, bounds, scale, rotation, and color transitions', () => {
    const config = { enableDuplicateDetection: true, enableLimitDetection: true }
    const options = { buildableAreas, furnitureConstraints }

    const items: AppItem[] = [
      makeAppItem({ internalId: 'dup-1', gameId: 1001, x: 10, y: 10, z: 0, groupId: 1 }),
      makeAppItem({ internalId: 'dup-2', gameId: 1001, x: 10, y: 10, z: 0, groupId: 1 }),
      makeAppItem({
        internalId: 'oob-z',
        gameId: 1002,
        x: 0,
        y: 0,
        z: BUILD_Z_RANGE.max + 1,
      }),
      makeAppItem({
        internalId: 'bad-scale',
        gameId: 1001,
        x: 50,
        y: 50,
        z: 0,
        extra: { Scale: { X: 1.5, Y: 1, Z: 1 }, AttachID: 0 },
      }),
      makeAppItem({
        internalId: 'bad-rot',
        gameId: 1001,
        x: 60,
        y: 60,
        z: 0,
        rotation: { x: ROTATION_LIMIT_EPSILON * 10, y: 0, z: 90 },
      }),
      makeAppItem({
        internalId: 'bad-color',
        gameId: 1001,
        x: 70,
        y: 70,
        z: 0,
        extra: { Scale: { X: 1, Y: 1, Z: 1 }, AttachID: 0, ColorMap: { '0': 99 } },
      }),
      ...Array.from({ length: MAX_GROUP_SIZE }, (_, i) =>
        makeAppItem({
          internalId: `grp-${i}`,
          gameId: 1002,
          x: -200 + i * 5,
          y: 0,
          z: 0,
          groupId: 9,
        })
      ),
    ]

    const validator = new IncrementalSchemeValidator(config, options)
    validator.reset(items)

    const assertMatches = () => {
      const expected = normalizeValidationResult(validateSchemeItems(items, config, options))
      const actual = normalizeValidationResult(validator.getResult())
      expect(actual).toEqual(expected)
    }

    assertMatches()

    // 1. 新增第 51 个成员使组 9 超限 + 新增第 3 个重复项。
    const extraGroupMember = makeAppItem({
      internalId: 'grp-50',
      gameId: 1002,
      x: 100,
      y: 100,
      z: 0,
      groupId: 9,
    })
    const dup3 = makeAppItem({
      internalId: 'dup-3',
      gameId: 1001,
      x: 10,
      y: 10,
      z: 0,
      groupId: 1,
    })
    items.push(extraGroupMember, dup3)
    validator.applyPatch([extraGroupMember, dup3], [])
    assertMatches()
    expect(validator.getResult().limitIssues.oversizedGroups).toEqual([9])

    // 2. 移动 dup-1 解除三重复（剩余 dup-2 & dup-3）；修复 bad-scale、bad-rot、oob-z；移除 grp-50 使组大小回到 50。
    const movedDup1 = { ...items[0]!, x: 20, y: 20 }
    const fixedOob = { ...items[2]!, z: 100 }
    const fixedScale = {
      ...items[3]!,
      extra: { ...items[3]!.extra, Scale: { X: 1, Y: 1, Z: 1 } },
    }
    const fixedRot = { ...items[4]!, rotation: { x: 0, y: 0, z: 45 } }
    items[0] = movedDup1
    items[2] = fixedOob
    items[3] = fixedScale
    items[4] = fixedRot
    items.splice(
      items.findIndex((item) => item.internalId === 'grp-50'),
      1
    )
    validator.applyPatch([movedDup1, fixedOob, fixedScale, fixedRot], ['grp-50'])
    assertMatches()
    expect(validator.getResult().limitIssues.oversizedGroups).toEqual([])
    expect(validator.getResult().duplicateGroups).toHaveLength(1)

    // 3. 再移走 dup-2，彻底消除重复组，并将一个合法家具移出 XY 多边形。
    const movedDup2 = { ...items[1]!, x: 800, y: 800 }
    items[1] = movedDup2
    validator.applyPatch([movedDup2], [])
    assertMatches()
    expect(validator.getResult().duplicateGroups).toEqual([])
    expect(validator.getResult().limitIssues.outOfBoundsItemIds).toEqual(['dup-2'])

    // 4. 靠前家具（dup-1，下标 0）移动到靠后家具（dup-2，下标 1）重合：组内顺序必须严格保持 ['dup-1', 'dup-2']。
    const dup1OntoDup2 = { ...items[0]!, x: 800, y: 800 }
    items[0] = dup1OntoDup2
    validator.applyPatch([dup1OntoDup2], [])
    assertMatches()
    expect(validator.getResult().duplicateGroups).toEqual([['dup-1', 'dup-2']])
  })

  it('skips coordinate checks for WORLDBUILD_ paths and respects disabled flags', () => {
    const item = makeAppItem({
      internalId: 'wb-1',
      gameId: 1001,
      x: 99999,
      y: 99999,
      z: 99999,
    })
    const validator = new IncrementalSchemeValidator(
      { enableDuplicateDetection: false, enableLimitDetection: true },
      { buildableAreas, furnitureConstraints, schemeFilePath: 'WORLDBUILD_123.json' }
    )
    validator.reset([item])
    expect(validator.getResult()).toEqual(
      validateSchemeItems(
        [item],
        { enableDuplicateDetection: false, enableLimitDetection: true },
        { buildableAreas, furnitureConstraints, schemeFilePath: 'WORLDBUILD_123.json' }
      )
    )
    expect(validator.getResult().limitIssues.outOfBoundsItemIds).toEqual([])
  })

  it('matches validateSchemeItems across a deterministic sequence of 120 mixed mutations', () => {
    const config = { enableDuplicateDetection: true, enableLimitDetection: true }
    const options = { buildableAreas, furnitureConstraints }

    // 确定性伪随机生成器，避免测试抖动。
    let seed = 42
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed / 0x100000000
    }
    const pick = <T>(arr: readonly T[]): T => arr[Math.floor(nextRand() * arr.length)]!

    const coords = [0, 100, 600]
    const zVals = [0, BUILD_Z_RANGE.min - 10, BUILD_Z_RANGE.max + 10]
    const scales = [0.7, 1, 1.5]
    const rots = [0, 15]
    const groups = [0, 1, 2]
    const gameIds = [1001, 1002, 9999]
    const colorMaps: Array<Record<string, number> | undefined> = [
      undefined,
      { '0': 1 },
      { '0': 99 },
      { '0': 1, '1': 2 },
    ]

    let nextId = 1
    const makeRandomItem = (id: string): AppItem =>
      makeAppItem({
        internalId: id,
        instanceId: 1000 + nextId++,
        gameId: pick(gameIds),
        x: pick(coords),
        y: pick(coords),
        z: pick(zVals),
        groupId: pick(groups),
        rotation: { x: pick(rots), y: 0, z: pick(rots) },
        extra: {
          Scale: { X: pick(scales), Y: 1, Z: 1 },
          AttachID: 0,
          ColorMap: pick(colorMaps),
        },
      })

    const items: AppItem[] = Array.from({ length: 60 }, (_, i) => makeRandomItem(`init-${i}`))
    const validator = new IncrementalSchemeValidator(config, options)
    validator.reset(items)

    for (let step = 0; step < 120; step++) {
      const upserts: AppItem[] = []
      const removals: string[] = []

      // 随机更新 1-3 个已有家具
      const updateCount = 1 + Math.floor(nextRand() * 3)
      for (let u = 0; u < updateCount && items.length > 0; u++) {
        const idx = Math.floor(nextRand() * items.length)
        const target = items[idx]!
        const updated = makeRandomItem(target.internalId)
        items[idx] = updated
        upserts.push(updated)
      }

      // 偶发新增 1 个家具
      if (step % 3 === 0) {
        const added = makeRandomItem(`add-${step}`)
        items.push(added)
        upserts.push(added)
      }

      // 偶发删除 1 个家具
      if (step % 4 === 0 && items.length > 5) {
        const idx = Math.floor(nextRand() * items.length)
        const removed = items.splice(idx, 1)[0]!
        // 如果本步刚 upsert 又删除，与 renderChanges 语义一致：仅保留最终状态。
        const upsertIdx = upserts.findIndex((item) => item.internalId === removed.internalId)
        if (upsertIdx >= 0) upserts.splice(upsertIdx, 1)
        removals.push(removed.internalId)
      }

      validator.applyPatch(upserts, removals)

      const expected = normalizeValidationResult(validateSchemeItems(items, config, options))
      const actual = normalizeValidationResult(validator.getResult())
      expect(actual).toEqual(expected)
    }
  })
})
