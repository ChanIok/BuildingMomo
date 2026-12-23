import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BufferAttribute,
  BufferGeometry,
  Group,
  Mesh,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  RepeatWrapping,
  Texture,
} from 'three'
import { installHomeTerrainWater } from '@/composables/environment/homeTerrainWater'

vi.mock('@nuan5-pro/render', () => ({
  applyEnvironmentLighting: vi.fn((material) => material),
}))

function makeRiverMesh(positions: number[], prebakedDepths?: Float32Array, prebakedItemSize = 1) {
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3))
  if (prebakedDepths) {
    geometry.setAttribute(
      '_terrain_water_depth',
      new BufferAttribute(prebakedDepths, prebakedItemSize)
    )
  }
  const normalMap = new Texture()
  const material = new MeshStandardMaterial({ name: 'MI_River_SLW_Home', normalMap })
  return { mesh: new Mesh(geometry, material), sourceMaterial: material, normalMap }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('installHomeTerrainWater', () => {
  it('aliases prebaked _terrain_water_depth onto terrainWaterDepth', () => {
    const root = new Group()
    const prebaked = new Float32Array([12.5, 45, 180])
    const { mesh, sourceMaterial, normalMap } = makeRiverMesh(
      [0, 0, 10, 10, 0, 10, 0, 10, 10],
      prebaked
    )
    const disposeSpy = vi.spyOn(sourceMaterial, 'dispose')
    root.add(mesh)

    installHomeTerrainWater(root, () => ({ mode: 'studio', minute: 720 }))

    expect(mesh.geometry.getAttribute('terrainWaterDepth')).toBe(
      mesh.geometry.getAttribute('_terrain_water_depth')
    )
    expect(mesh.material).toBeInstanceOf(MeshPhysicalMaterial)
    const physical = mesh.material as MeshPhysicalMaterial
    expect(physical.name).toBe('MI_River_SLW_Home')
    expect(physical.normalMap).toBe(normalMap)
    expect(normalMap.wrapS).toBe(RepeatWrapping)
    expect(normalMap.wrapT).toBe(RepeatWrapping)
    expect(physical.userData.water).toEqual({ family: 'single-layer-water' })
    expect(disposeSpy).toHaveBeenCalledTimes(1)
  })

  it('throws when _terrain_water_depth is absent or invalid', () => {
    const missingRoot = new Group()
    missingRoot.add(makeRiverMesh([0, 0, 10, 10, 0, 10, 500, 500, 10]).mesh)
    expect(() =>
      installHomeTerrainWater(missingRoot, () => ({ mode: 'home', minute: 720 }))
    ).toThrow('Authored home river depth is missing')

    const mismatchedRoot = new Group()
    mismatchedRoot.add(
      makeRiverMesh([0, 0, 10, 10, 0, 10, 0, 10, 10], new Float32Array([1, 2, 3, 4, 5, 6]), 2).mesh
    )
    expect(() =>
      installHomeTerrainWater(mismatchedRoot, () => ({ mode: 'studio', minute: 720 }))
    ).toThrow('Authored home river depth is missing')
  })

  it('throws when the authored river normal map is missing', () => {
    const root = new Group()
    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new BufferAttribute(new Float32Array([0, 0, 0]), 3))
    const material = new MeshStandardMaterial({ name: 'MI_River_SLW_Home' })
    root.add(new Mesh(geometry, material))

    expect(() => installHomeTerrainWater(root, () => ({ mode: 'studio', minute: 720 }))).toThrow(
      'Authored home river normal is missing'
    )
  })
})
