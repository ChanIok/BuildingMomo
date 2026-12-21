import { describe, expect, it } from 'vitest'
import { checkFurnitureColors, cleanFurnitureColors } from '@/lib/scheme/furnitureColorValidation'
import { serializeBuildData } from '@/lib/scheme/gameDataFormat'

describe('checkFurnitureColors', () => {
  it('accepts one configured scheme per area in arrays and objects', () => {
    const expected = { invalidColor: false, conflictingColor: false }
    expect(checkFurnitureColors([11, 22], [11, 12, 22])).toEqual(expected)
    expect(checkFurnitureColors({ 1: 11, 2: 22 }, [11, 12, 22])).toEqual(expected)
  })

  it('ignores empty entries and default colors, matching export', () => {
    expect(checkFurnitureColors([null, 0, 10, 20], [])).toEqual({
      invalidColor: false,
      conflictingColor: false,
    })
    expect(checkFurnitureColors(undefined, [])).toEqual({
      invalidColor: false,
      conflictingColor: false,
    })
  })

  it('reports schemes absent from furniture configuration', () => {
    expect(checkFurnitureColors([13], [11, 12])).toEqual({
      invalidColor: true,
      conflictingColor: false,
    })
    expect(checkFurnitureColors([1], [])).toEqual({
      invalidColor: true,
      conflictingColor: false,
    })
  })

  it('reports multiple schemes or repeated schemes in the same area', () => {
    expect(checkFurnitureColors([11, 12], [11, 12]).conflictingColor).toBe(true)
    expect(checkFurnitureColors([11, 11], [11]).conflictingColor).toBe(true)
    expect(checkFurnitureColors({ 1: 11, 2: 12 }, [11, 12]).conflictingColor).toBe(true)
  })

  it('derives the area from the scheme rather than object keys and preserves input', () => {
    const colors = { 0: 11, 1: 12 }
    expect(checkFurnitureColors(colors, [11, 12]).conflictingColor).toBe(true)
    expect(colors).toEqual({ 0: 11, 1: 12 })
  })

  it('cleans unsupported schemes and keeps the last valid scheme per area without mutating input', () => {
    const entry = { idx: 1 }
    const config = { 1: { 1: entry, 2: entry }, 2: { 1: entry } }
    const colors = [11, 12, 13, 21, 0, null]
    const cleaned = cleanFurnitureColors(colors, config)
    expect(cleaned).toEqual({ 1: 12, 2: 21 })
    expect(checkFurnitureColors(cleaned, [11, 12, 21])).toEqual({
      invalidColor: false,
      conflictingColor: false,
    })
    expect(colors).toEqual([11, 12, 13, 21, 0, null])
    expect(cleanFurnitureColors({ 0: 11, 1: 12, 2: 13 }, config)).toEqual({ 1: 12 })
    expect(cleanFurnitureColors([1], undefined)).toEqual({})
  })

  it('unifies relative-index and area-encoded object ColorMap forms across validation, cleaning and export', () => {
    const entry = { idx: 1 }
    const config = { 1: { 3: entry }, 2: { 4: entry } }
    const makeGameItem = (ColorMap: Record<string, number>) => ({
      ItemID: 1001,
      InstanceID: 1,
      Location: { X: 0, Y: 0, Z: 0 },
      Rotation: { Roll: 0, Pitch: 0, Yaw: 0 },
      GroupID: 0,
      Scale: { X: 1, Y: 1, Z: 1 },
      AttachID: 0,
      ColorMap,
    })
    const exportedRelative = JSON.parse(serializeBuildData([makeGameItem({ '1': 3, '2': 4 })]))
      .Snapshots[0].furnitureInfo.colors
    const exportedEncoded = JSON.parse(serializeBuildData([makeGameItem({ '1': 13, '2': 24 })]))
      .Snapshots[0].furnitureInfo.colors
    expect(exportedRelative).toEqual(exportedEncoded)
    expect(exportedRelative).toEqual([13, 24])
    expect(checkFurnitureColors({ '1': 3 }, [13])).toEqual({
      invalidColor: false,
      conflictingColor: false,
    })
    expect(checkFurnitureColors({ '1': 3 }, [12])).toEqual({
      invalidColor: true,
      conflictingColor: false,
    })
    expect(cleanFurnitureColors({ '1': 3, '2': 4 }, config)).toEqual({ 1: 13, 2: 24 })
    expect(cleanFurnitureColors({ '1': 13, '2': 24 }, config)).toEqual({ 1: 13, 2: 24 })
  })
})
