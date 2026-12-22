import { describe, expect, it } from 'vitest'
import { Matrix4 } from 'three'
import { computeTierRenderDpr, getRenderQuality } from '@/lib/viewport/renderQuality'
import { matrixTransform } from '@/lib/transform/matrixTransform'
import { makeAppItem } from '../../fixtures/item'

describe('renderQuality.computeTierRenderDpr', () => {
  it('computes tier-scaled DPR caps for original, performance, and economy', () => {
    expect(computeTierRenderDpr(2.5, 100, 'original')).toBeCloseTo(2.0, 6)
    expect(computeTierRenderDpr(1.5, 80, 'original')).toBeCloseTo(1.2, 6)

    expect(computeTierRenderDpr(2.0, 100, 'performance')).toBeCloseTo(1.25 * 0.9, 6)
    expect(computeTierRenderDpr(1.0, 80, 'performance')).toBeCloseTo(1.0 * 0.9 * 0.8, 6)

    expect(computeTierRenderDpr(2.0, 100, 'economy')).toBeCloseTo(0.75, 6)
    expect(computeTierRenderDpr(0.8, 100, 'economy')).toBeCloseTo(0.8 * 0.75, 6)
  })

  it('falls back safely for non-positive or non-finite DPR and resolution inputs', () => {
    expect(computeTierRenderDpr(NaN, 100, 'original')).toBeCloseTo(1.0, 6)
    expect(computeTierRenderDpr(0, 0, 'performance')).toBeCloseTo(0.9, 6)
    expect(getRenderQuality('performance').shadingQuality).toBe('performance')
  })
})

describe('matrixTransform.buildWorldMatrixFromItemInto', () => {
  it('writes identical matrices to buildWorldMatrixFromItem without allocating new instances', () => {
    const item = makeAppItem({
      internalId: 'm-into',
      gameId: 1001,
      x: 120.5,
      y: -340.25,
      z: 45,
      rotation: { x: 15, y: -30, z: 60 },
      extra: { Scale: { X: 1.5, Y: 0.75, Z: 2.25 }, AttachID: 0 },
    })

    const out = new Matrix4()
    const expectedModel = matrixTransform.buildWorldMatrixFromItem(item, true)
    const returnedModel = matrixTransform.buildWorldMatrixFromItemInto(item, out, true)
    expect(returnedModel).toBe(out)
    expect(Array.from(out.elements)).toEqual(Array.from(expectedModel.elements))

    const size: [number, number, number] = [140, 90, 210]
    const expectedBox = matrixTransform.buildWorldMatrixFromItem(item, false, size)
    const returnedBox = matrixTransform.buildWorldMatrixFromItemInto(item, out, false, size)
    expect(returnedBox).toBe(out)
    expect(Array.from(out.elements)).toEqual(Array.from(expectedBox.elements))
  })
})
