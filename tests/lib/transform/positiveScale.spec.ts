import { describe, expect, it, vi } from 'vitest'
import {
  BoxGeometry,
  Color,
  InstancedMesh,
  Matrix4,
  MeshBasicMaterial,
  Quaternion,
  Vector3,
} from 'three'
import { createPinia, setActivePinia } from 'pinia'
import { parseGameDataContent } from '@/lib/scheme/gameDataFormat'
import { matrixTransform, resolvePositiveScaleAxis } from '@/lib/transform/matrixTransform'
import {
  constrainSelectionScaleFactors,
  MIN_POSITIVE_SCALE,
  setItemsAbsoluteScale,
} from '@/lib/transform/selectionScaleTransform'
import { readSceneEditCommand } from '@/composables/editor/useEditorSceneEdit'
import { useInstanceColor } from '@/composables/renderer/shared/useInstanceColor'
import { useEditorStore } from '@/stores/editorStore'
import { makeAppItem } from '../../fixtures/item'

describe('positive scale enforcement', () => {
  it('clamps zero and negative imported scales in gameDataFormat to strictly positive values', () => {
    const legacy = JSON.stringify({
      PlaceInfo: [
        {
          ItemID: 1001,
          InstanceID: 1,
          Scale: { X: 0, Y: -2, Z: -0.0001 },
        },
      ],
    })
    const [item] = parseGameDataContent(legacy).items
    expect(item!.Scale).toEqual({ X: 1, Y: 2, Z: 0.001 })

    const snapshot = JSON.stringify({
      Snapshots: [
        {
          bIsAdd: false,
          instanceID: 2,
          furnitureInfo: {
            cfg_item_id: 1002,
            group_id: 0,
            attach_id: 0,
            colors: [0],
            trans: {
              position: { x: 0, y: 0, z: 0 },
              rotation: { x: 0, y: 0, z: 0 },
              scale: { x: -0.5, y: 0, z: 1.25 },
            },
          },
          extra: {},
        },
      ],
    })
    const [snap] = parseGameDataContent(snapshot).items
    expect(snap!.Scale).toEqual({ X: 0.5, Y: 1, Z: 1.25 })
  })

  it('aligns zero-scale fallback between matrixTransform and model/box rendering', () => {
    expect(resolvePositiveScaleAxis(0)).toBe(1)
    expect(resolvePositiveScaleAxis(-3)).toBe(1)
    expect(resolvePositiveScaleAxis(undefined)).toBe(1)
    expect(resolvePositiveScaleAxis(2.5)).toBe(2.5)

    const item = makeAppItem({
      extra: { AttachID: 0, Scale: { X: 0, Y: 0, Z: 2 } },
    })
    const world = matrixTransform.buildWorldMatrixFromItem(item, true)
    const local = matrixTransform.parentFlipMatrix.clone().multiply(world)
    const scale = new Vector3()
    local.decompose(new Vector3(), new Quaternion(), scale)
    expect(scale.toArray()).toEqual([1, 1, 2])
  })

  it('enforces strictly positive scale factors and absolute scale even when limit detection is off', () => {
    const item = makeAppItem({ extra: { AttachID: 0, Scale: { X: 1, Y: 1, Z: 1 } } })

    const factorSingle = constrainSelectionScaleFactors(
      { x: -2, y: 1, z: 1 },
      'X',
      [item],
      () => null
    )
    expect(factorSingle.x).toBe(MIN_POSITIVE_SCALE)

    const factorUniform = constrainSelectionScaleFactors(
      { x: 0, y: 0, z: 0 },
      'XYZ',
      [item],
      () => null
    )
    expect(factorUniform.x).toBe(MIN_POSITIVE_SCALE)
    expect(factorUniform.y).toBe(MIN_POSITIVE_SCALE)
    expect(factorUniform.z).toBe(MIN_POSITIVE_SCALE)

    const [absZero] = setItemsAbsoluteScale([item], 'x', 0, () => null)
    expect(absZero!.extra.Scale.Y).toBe(MIN_POSITIVE_SCALE)

    const [absNeg] = setItemsAbsoluteScale([item], 'z', -5, () => null)
    expect(absNeg!.extra.Scale.Z).toBe(MIN_POSITIVE_SCALE)
  })

  it('rejects scale <= 0 in place and edit commands before limit detection', () => {
    expect(() =>
      readSceneEditCommand({
        kind: 'place',
        items: [{ gameId: 1, position: { x: 0, y: 0, z: 0 }, scale: { x: 0, y: 1, z: 1 } }],
      })
    ).toThrow(/scale must be positive/)

    expect(() =>
      readSceneEditCommand({
        kind: 'edit',
        items: [{ itemId: 'a', scale: { x: 1, y: -0.5, z: 1 } }],
      })
    ).toThrow(/scale must be positive/)
  })
})

describe('useInstanceColor update ranges', () => {
  it('clears stale partial updateRanges on full and per-id color updates', () => {
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() })
    setActivePinia(createPinia())
    const editor = useEditorStore()
    editor.createScheme('color-ranges')
    const itemA = makeAppItem({ internalId: 'a', instanceId: 1 })
    const itemB = makeAppItem({ internalId: 'b', instanceId: 2 })
    editor.activeScheme!.items.value = [itemA, itemB]
    editor.triggerSceneUpdate()

    const geometry = new BoxGeometry(1, 1, 1)
    const material = new MeshBasicMaterial()
    const mesh = new InstancedMesh(geometry, material, 2)
    mesh.setMatrixAt(0, new Matrix4())
    mesh.setMatrixAt(1, new Matrix4())
    mesh.setColorAt(0, new Color(0xffffff))
    mesh.setColorAt(1, new Color(0xffffff))

    const colors = useInstanceColor()
    const meshMap = new Map([['1', mesh]])
    const infoMap = new Map([
      ['a', { meshKey: '1', localIndex: 0 }],
      ['b', { meshKey: '1', localIndex: 1 }],
    ])

    // Unchanged target RGB (already 0xffffff) must skip buffer dirtying and updateRanges.
    const initialVersion = mesh.instanceColor!.version
    colors.updateModelItems([itemA], meshMap, infoMap, null)
    expect(mesh.instanceColor!.updateRanges).toHaveLength(0)
    expect(mesh.instanceColor!.version).toBe(initialVersion)

    // Mutating instance color to a differing RGB records a partial update range.
    mesh.setColorAt(0, new Color(0xff0000))
    colors.updateModelItems([itemA], meshMap, infoMap, null)
    expect(mesh.instanceColor!.updateRanges).toHaveLength(1)

    colors.updateInstancesColor(
      'model',
      null,
      null,
      null,
      new Map([
        [0, 'a'],
        [1, 'b'],
      ]),
      meshMap,
      infoMap,
      null
    )
    expect(mesh.instanceColor!.updateRanges).toHaveLength(0)

    mesh.setColorAt(0, new Color(0x00ff00))
    colors.updateModelItems([itemA], meshMap, infoMap, null)
    expect(mesh.instanceColor!.updateRanges).toHaveLength(1)

    colors.updateInstanceColorById(
      'b',
      'model',
      null,
      null,
      null,
      new Map([
        ['a', 0],
        ['b', 1],
      ]),
      meshMap,
      infoMap,
      null
    )
    expect(mesh.instanceColor!.updateRanges).toHaveLength(0)

    mesh.dispose()
    geometry.dispose()
    material.dispose()
    vi.unstubAllGlobals()
  })
})
