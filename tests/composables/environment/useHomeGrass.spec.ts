import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import {
  BufferAttribute,
  BufferGeometry,
  Euler,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  Quaternion,
  Scene,
  Texture,
  Vector2,
  Vector3,
  type WebGLProgramParametersWithUniforms,
  type WebGLRenderer,
} from 'three'
import {
  HOME_GRASS_URL,
  buildMoundInstanceMatrix,
  decodeMoundPatchBuffer,
  generateCoveragePreservingMipChain,
  useHomeGrass,
  type HomeGrassExtras,
} from '@/composables/environment/useHomeGrass'
import { matrixTransform } from '@/lib/transform/matrixTransform'
import type { AppItem } from '@/types/editor'
import type { ShadingQuality } from '@nuan5-pro/render'

const mocks = vi.hoisted(() => ({
  parseAsync: vi.fn(),
  hasActiveRenderContext: vi.fn(() => false),
  prepareSceneObject: vi.fn<
    (root: unknown, stale?: () => boolean, options?: unknown) => Promise<boolean>
  >(async () => true),
  applyFoliageNormals: vi.fn((material: unknown) => material),
  applyFoliageTransmission: vi.fn((material: unknown) => material),
  applyEnvironmentLighting: vi.fn((material: unknown) => material),
  applyShadingQuality: vi.fn((material: unknown) => material),
}))

vi.mock('three/addons/loaders/GLTFLoader.js', () => ({
  GLTFLoader: class {
    setMeshoptDecoder() {
      return this
    }
    parseAsync(bytes: ArrayBuffer, path: string) {
      return mocks.parseAsync(bytes, path)
    }
  },
}))

vi.mock('three/addons/libs/meshopt_decoder.module.js', () => ({
  MeshoptDecoder: {},
}))

vi.mock('@nuan5-pro/render', () => ({
  applyFoliageNormals: mocks.applyFoliageNormals,
  applyFoliageTransmission: mocks.applyFoliageTransmission,
  applyEnvironmentLighting: mocks.applyEnvironmentLighting,
  applyShadingQuality: mocks.applyShadingQuality,
}))

vi.mock('@/composables/renderer/useFurnitureRender', () => ({
  hasActiveRenderContext: mocks.hasActiveRenderContext,
  prepareSceneObject: mocks.prepareSceneObject,
}))

function makeItem(
  gameId: number,
  x: number,
  y: number,
  z: number,
  rotation: { x: number; y: number; z: number } = { x: 0, y: 0, z: 0 },
  scale: { X: number; Y: number; Z: number } = { X: 1, Y: 1, Z: 1 }
): AppItem {
  return {
    internalId: `item-${gameId}-${x}-${y}-${z}`,
    gameId,
    instanceId: 1,
    x,
    y,
    z,
    rotation,
    groupId: 0,
    extra: {
      Scale: scale,
      AttachID: 0,
    },
  }
}

function quantizeQuatComponent(value: number): number {
  return Math.max(-127, Math.min(127, Math.round(value * 127)))
}

function packMoundRecordsV2(
  records: Array<{
    x: number
    y: number
    z: number
    quat: Quaternion
    scaleXYByte: number
    scaleZByte: number
    kindIndex: number
  }>
): ArrayBuffer {
  const buffer = new ArrayBuffer(records.length * 20)
  const view = new DataView(buffer)
  records.forEach((rec, i) => {
    const base = i * 20
    view.setFloat32(base, rec.x, true)
    view.setFloat32(base + 4, rec.y, true)
    view.setFloat32(base + 8, rec.z, true)
    view.setInt8(base + 12, quantizeQuatComponent(rec.quat.x))
    view.setInt8(base + 13, quantizeQuatComponent(rec.quat.y))
    view.setInt8(base + 14, quantizeQuatComponent(rec.quat.z))
    view.setInt8(base + 15, quantizeQuatComponent(rec.quat.w))
    view.setUint8(base + 16, rec.scaleXYByte)
    view.setUint8(base + 17, rec.scaleZByte)
    view.setUint8(base + 18, rec.kindIndex)
    view.setUint8(base + 19, 0)
  })
  return buffer
}

function makePrototypeMesh(
  name: string,
  options: {
    materialName?: string
    withAO?: boolean
    withNormalMap?: boolean
    roughness?: number
    specularIntensity?: number
    minZ?: number
    maxZ?: number
  } = {}
): Mesh {
  const {
    materialName = name,
    withAO = true,
    withNormalMap = false,
    roughness = 1,
    specularIntensity,
    minZ = 0,
    maxZ = 40,
  } = options
  const geo = new BufferGeometry()
  geo.setAttribute(
    'position',
    new BufferAttribute(new Float32Array([0, 0, minZ, 10, 0, minZ, 5, 0, maxZ]), 3)
  )
  geo.setAttribute('normal', new BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), 3))
  if (withAO) {
    geo.setAttribute('_foliage_ao', new BufferAttribute(new Float32Array([0.45, 0.45, 1.0]), 1))
  }
  const mat =
    specularIntensity !== undefined
      ? new MeshPhysicalMaterial({
          name: materialName,
          map: new Texture(),
          normalMap: withNormalMap ? new Texture() : null,
          roughness,
          specularIntensity,
          alphaTest: 0.3333,
        })
      : new MeshStandardMaterial({
          name: materialName,
          map: new Texture(),
          normalMap: withNormalMap ? new Texture() : null,
          roughness,
          alphaTest: 0.3333,
        })
  const mesh = new Mesh(geo, mat)
  mesh.name = name
  return mesh
}

function makeFakeShader(): WebGLProgramParametersWithUniforms {
  return {
    uniforms: {},
    vertexShader: `
#include <common>
void main() {
  #include <beginnormal_vertex>
  #include <begin_vertex>
  #include <project_vertex>
}`,
    fragmentShader: `
#include <common>
void main() {
  #include <map_fragment>
  #include <alphatest_fragment>
  #include <normal_fragment_begin>
  #include <normal_fragment_maps>
  #include <lights_fragment_begin>
  #include <lights_fragment_maps>
  #include <lights_fragment_end>
  #include <aomap_fragment>
}`,
  } as unknown as WebGLProgramParametersWithUniforms
}

async function flushAsync() {
  await nextTick()
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
  }
  await nextTick()
}

beforeEach(() => {
  mocks.parseAsync.mockReset()
  mocks.hasActiveRenderContext.mockReset().mockReturnValue(false)
  mocks.prepareSceneObject.mockReset().mockResolvedValue(true)
  mocks.applyFoliageNormals.mockClear()
  mocks.applyFoliageTransmission.mockClear()
  mocks.applyEnvironmentLighting.mockClear()
  mocks.applyShadingQuality.mockClear()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('home grass flower-mound pure helpers (v2)', () => {
  it('uses the v6 cache-busted flower-only asset URL', () => {
    expect(HOME_GRASS_URL).toContain('home-grass.glb?v=6')
  })

  it('builds alpha-weighted linear RGB + coverage-preserving mipmaps without background bleed', () => {
    // 8x8 texture: top-left pixel of each 2x2 block is an opaque purple petal (25% coverage),
    // while the other 3 pixels are transparent dark green (A=0). Standard box-average mipping
    // would dilute RGB by 4x and drop alpha to 0.25 < 0.3333 (0% coverage!).
    const width = 8
    const height = 8
    const base = new Uint8ClampedArray(width * height * 4)
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const off = (y * width + x) * 4
        if (x % 2 === 0 && y % 2 === 0) {
          base[off] = 152
          base[off + 1] = 128
          base[off + 2] = 224
          base[off + 3] = 255
        } else {
          base[off] = 0
          base[off + 1] = 60
          base[off + 2] = 0
          base[off + 3] = 0
        }
      }
    }

    const alphaTest = 0.3333
    const mips = generateCoveragePreservingMipChain(base, width, height, alphaTest)
    expect(mips.map((m) => [m.width, m.height])).toEqual([
      [4, 4],
      [2, 2],
      [1, 1],
    ])

    // Mip 1 (4x4): alpha^2-weighted RGB must remain vivid purple with zero dark-green dilution.
    const mip1 = mips[0]!
    expect(mip1.data[0]).toBeGreaterThanOrEqual(150)
    expect(mip1.data[1]).toBeGreaterThanOrEqual(126)
    expect(mip1.data[2]).toBeGreaterThanOrEqual(222)
    // Coverage-preserving alpha rescaling must lift avgAlpha=0.25 above alphaTest=0.3333.
    expect(mip1.data[3]! / 255).toBeGreaterThanOrEqual(alphaTest)

    // Non-power-of-two or 1x1 returns empty chain cleanly.
    expect(generateCoveragePreservingMipChain(new Uint8ClampedArray(4), 1, 1, alphaTest)).toEqual(
      []
    )
    expect(generateCoveragePreservingMipChain(new Uint8ClampedArray(36), 3, 3, alphaTest)).toEqual(
      []
    )
  })

  it('prioritizes purple blossom chroma (B > G) over adjacent green leaves in mip RGB while leaving white/green cards neutral', () => {
    // 2x2 opaque block: 1 purple rose texel + 3 green leaf texels. Standard equal-weight averaging
    // would desaturate to muddy olive-green (G >= B); blossom-chroma priority keeps lavender B > G.
    const purpleAndGreen = new Uint8ClampedArray([
      152, 128, 224, 255, 70, 120, 50, 255, 70, 120, 50, 255, 70, 120, 50, 255,
    ])
    const purpleMips = generateCoveragePreservingMipChain(purpleAndGreen, 2, 2, 0.3333)
    expect(purpleMips).toHaveLength(1)
    const pData = purpleMips[0]!.data
    expect(pData[2]!).toBeGreaterThan(pData[1]! + 40)

    // 2x2 opaque white/green block: B <= G on every texel, so chroma boost is identically 1.0.
    const whiteAndGreen = new Uint8ClampedArray([
      240, 240, 240, 255, 70, 120, 50, 255, 70, 120, 50, 255, 70, 120, 50, 255,
    ])
    const whiteMips = generateCoveragePreservingMipChain(whiteAndGreen, 2, 2, 0.3333)
    expect(whiteMips).toHaveLength(1)
    const wData = whiteMips[0]!.data
    expect(wData[1]!).toBeGreaterThan(wData[2]!)
  })

  it('retains distinct white daisy and purple rose blossom clusters at Mip 3 (8x8) and Mip 4 (4x4)', () => {
    const size = 64
    const alphaTest = 0.3333
    const base = new Uint8ClampedArray(size * size * 4)

    // Opaque green grass meadow background matching real PBR leaf sRGB ranges.
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const off = (y * size + x) * 4
        base[off] = 65
        base[off + 1] = 88
        base[off + 2] = 48
        base[off + 3] = 255
      }
    }

    const paintRect = (
      buf: Uint8ClampedArray,
      x0: number,
      y0: number,
      w: number,
      h: number,
      r: number,
      g: number,
      b: number
    ) => {
      for (let y = y0; y < y0 + h; y++) {
        for (let x = x0; x < x0 + w; x++) {
          const off = (y * size + x) * 4
          buf[off] = r
          buf[off + 1] = g
          buf[off + 2] = b
          buf[off + 3] = 255
        }
      }
    }

    // Sparse 4x4 white jasmine daisies (both bright [225,225,215] and real PBR albedo [126,127,115]).
    paintRect(base, 8, 8, 4, 4, 225, 225, 215)
    paintRect(base, 40, 8, 4, 4, 126, 127, 115)
    // Sparse 6x6 purple rose clusters.
    paintRect(base, 8, 40, 6, 6, 150, 125, 210)
    paintRect(base, 40, 40, 6, 6, 82, 69, 124)

    const mips = generateCoveragePreservingMipChain(base, size, size, alphaTest)
    const mip3 = mips[2]! // 8x8
    const mip4 = mips[3]! // 4x4
    expect([mip3.width, mip3.height]).toEqual([8, 8])
    expect([mip4.width, mip4.height]).toEqual([4, 4])

    const inspectMip = (mip: { width: number; height: number; data: Uint8ClampedArray }) => {
      let brightWhiteCount = 0
      let pbrWhiteCount = 0
      let saturatedPurpleCount = 0
      let opaqueGreenCount = 0
      for (let i = 0; i < mip.width * mip.height; i++) {
        const off = i * 4
        const r = mip.data[off]!
        const g = mip.data[off + 1]!
        const b = mip.data[off + 2]!
        const a = mip.data[off + 3]! / 255
        if (a < alphaTest) continue
        const mn = Math.min(r, g, b)
        const mx = Math.max(r, g, b)
        if (b - g >= 35) {
          saturatedPurpleCount++
        } else if (mn >= 180 && mx - mn <= 25) {
          brightWhiteCount++
        } else if (mn >= 100 && mx - mn <= 25) {
          pbrWhiteCount++
        } else if (g > r + 15 && g > b + 25) {
          opaqueGreenCount++
        }
      }
      return { brightWhiteCount, pbrWhiteCount, saturatedPurpleCount, opaqueGreenCount }
    }

    const m3 = inspectMip(mip3)
    expect(m3.brightWhiteCount).toBeGreaterThanOrEqual(1)
    expect(m3.pbrWhiteCount).toBeGreaterThanOrEqual(1)
    expect(m3.saturatedPurpleCount).toBeGreaterThanOrEqual(2)
    expect(m3.opaqueGreenCount).toBeGreaterThan(0)

    const m4 = inspectMip(mip4)
    expect(m4.brightWhiteCount).toBeGreaterThanOrEqual(1)
    expect(m4.pbrWhiteCount).toBeGreaterThanOrEqual(1)
    expect(m4.saturatedPurpleCount).toBeGreaterThanOrEqual(2)

    // Cutout meadow card (realistic sparse grass blades + floating 4x4 white daisy in alpha=0 air):
    // blossom alpha solidity lift preserves cohesive white daisy coverage through Mip 3 and Mip 4.
    const cutout = new Uint8ClampedArray(size * size * 4)
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const off = (y * size + x) * 4
        const onGrassBlade = y >= 48 || (y >= 32 && x % 8 < 2)
        cutout[off] = 65
        cutout[off + 1] = 88
        cutout[off + 2] = 48
        cutout[off + 3] = onGrassBlade ? 255 : 0
      }
    }
    paintRect(cutout, 24, 8, 4, 4, 126, 127, 115)
    const cutoutMips = generateCoveragePreservingMipChain(cutout, size, size, alphaTest)
    expect(inspectMip(cutoutMips[2]!).pbrWhiteCount).toBeGreaterThanOrEqual(1)
    expect(inspectMip(cutoutMips[3]!).pbrWhiteCount).toBeGreaterThanOrEqual(1)
  })

  it('decodes 20-byte v2 quaternion records and builds positive-determinant 3D surface-aligned matrices', () => {
    const slopeTiltQuat = new Quaternion().setFromEuler(new Euler(0.32, -0.45, 1.25, 'ZYX'))
    const buffer = packMoundRecordsV2([
      {
        x: 120.5,
        y: -45.25,
        z: 32.75,
        quat: slopeTiltQuat,
        scaleXYByte: 255, // 2.0
        scaleZByte: 0, // 0.25
        kindIndex: 2,
      },
    ])
    const decoded = decodeMoundPatchBuffer(buffer, 1)
    expect(decoded.count).toBe(1)
    expect(decoded.positions[0]).toBeCloseTo(120.5, 5)
    expect(decoded.positions[1]).toBeCloseTo(-45.25, 5)
    expect(decoded.positions[2]).toBeCloseTo(32.75, 5)

    const decodedQuat = new Quaternion(
      decoded.quaternions[0]!,
      decoded.quaternions[1]!,
      decoded.quaternions[2]!,
      decoded.quaternions[3]!
    )
    expect(decodedQuat.length()).toBeCloseTo(1, 6)
    expect(Math.abs(decodedQuat.dot(slopeTiltQuat))).toBeGreaterThan(0.999)
    expect(decoded.scaleXY[0]).toBeCloseTo(2.0, 5)
    expect(decoded.scaleZ[0]).toBeCloseTo(0.25, 5)
    expect(decoded.kindIndex[0]).toBe(2)

    // Zero quaternion bytes fall back safely to identity (0, 0, 0, 1).
    const zeroBuf = new ArrayBuffer(20)
    const zeroDecoded = decodeMoundPatchBuffer(zeroBuf, 1)
    expect(Array.from(zeroDecoded.quaternions)).toEqual([0, 0, 0, 1])

    // Subarray view with non-zero byteOffset and count clamping.
    const padded = new Uint8Array(4 + buffer.byteLength)
    padded.set(new Uint8Array(buffer), 4)
    const sliced = decodeMoundPatchBuffer(new Uint8Array(padded.buffer, 4, buffer.byteLength), 5)
    expect(sliced.count).toBe(1)
    expect(sliced.positions[0]).toBeCloseTo(120.5, 5)

    const item = makeItem(
      1170000464,
      1000,
      -2500,
      180,
      { x: 12, y: -8, z: 37 },
      { X: 1.4, Y: 0.9, Z: 1.2 }
    )
    const W = matrixTransform.buildWorldMatrixFromItem(item, true)
    expect(W.determinant()).toBeLessThan(0)

    const out = new Float32Array(16)
    buildMoundInstanceMatrix(
      W,
      decoded.positions[0]!,
      decoded.positions[1]!,
      decoded.positions[2]!,
      decoded.quaternions[0]!,
      decoded.quaternions[1]!,
      decoded.quaternions[2]!,
      decoded.quaternions[3]!,
      decoded.scaleXY[0]!,
      decoded.scaleZ[0]!,
      out,
      0
    )
    const M_inst = new Matrix4().fromArray(out)

    // Positive determinant guarantees uninverted triangle winding and normals.
    expect(M_inst.determinant()).toBeGreaterThan(0)

    // Tuft origin (0,0,0) in M_inst must equal W * p_UE where p_UE = (x_three, -y_three, z_three).
    const rootWorld = new Vector3(0, 0, 0).applyMatrix4(M_inst)
    const expectedWorld = new Vector3(
      decoded.positions[0]!,
      -decoded.positions[1]!,
      decoded.positions[2]!
    ).applyMatrix4(W)
    expect(rootWorld.distanceTo(expectedWorld)).toBeLessThan(1e-4)

    // Tilted local +Z stem axis maps to the exact world-space slope-aligned direction.
    const stemTipWorld = new Vector3(0, 0, 40).applyMatrix4(M_inst).sub(rootWorld)
    const M_rh = W.clone().multiply(new Matrix4().makeScale(1, -1, 1))
    const T_tuft = new Matrix4().compose(
      new Vector3(decoded.positions[0]!, decoded.positions[1]!, decoded.positions[2]!),
      decodedQuat,
      new Vector3(decoded.scaleXY[0]!, decoded.scaleXY[0]!, decoded.scaleZ[0]!)
    )
    const reference = M_rh.multiply(T_tuft)
    const expectedStemTip = new Vector3(0, 0, 40).applyMatrix4(reference).sub(expectedWorld)
    expect(stemTipWorld.distanceTo(expectedStemTip)).toBeLessThan(1e-4)

    for (let i = 0; i < 16; i++) {
      expect(M_inst.elements[i]).toBeCloseTo(Math.fround(reference.elements[i]!), 4)
    }
  })
})

describe('useHomeGrass composable lifecycle', () => {
  function setupMockGlb(overrides?: { extras?: unknown }) {
    const flowerBlueProto = makePrototypeMesh('flowerBlue', {
      materialName: 'FlowerBlue_58',
      withAO: true,
      withNormalMap: true,
      roughness: 0.8,
      specularIntensity: 0.2,
      minZ: 0,
      maxZ: 40,
    })
    const flowerWhiteProto = makePrototypeMesh('flowerWhite', {
      materialName: 'FlowerWhite_12',
      withAO: true,
      withNormalMap: true,
      roughness: 1.0,
      specularIntensity: 0.2,
      minZ: -20,
      maxZ: 100,
    })

    const moundBuf = packMoundRecordsV2([
      {
        x: 10,
        y: -20,
        z: 15,
        quat: new Quaternion().setFromEuler(new Euler(0.2, 0.1, 0, 'ZYX')),
        scaleXYByte: 109,
        scaleZByte: 109,
        kindIndex: 0,
      },
      {
        x: -15,
        y: 25,
        z: 22,
        quat: new Quaternion().setFromEuler(new Euler(-0.15, 0.25, Math.PI, 'ZYX')),
        scaleXYByte: 146,
        scaleZByte: 120,
        kindIndex: 1,
      },
      {
        x: 30,
        y: 10,
        z: 28,
        quat: new Quaternion().setFromEuler(new Euler(0.1, -0.3, Math.PI / 2, 'ZYX')),
        scaleXYByte: 109,
        scaleZByte: 130,
        kindIndex: 1,
      },
    ])

    const extras: HomeGrassExtras = {
      version: 2,
      prototypes: [
        { kind: 'flowerBlue', meshIndex: 0, fadeStartCm: 12000, fadeEndCm: 16000 },
        { kind: 'flowerWhite', meshIndex: 1, fadeStartCm: 10000, fadeEndCm: 14000 },
      ],
      moundPatches: {
        '1170000464': { bufferView: 0, count: 3 },
      },
    }

    const scene = new Group()
    scene.add(flowerBlueProto, flowerWhiteProto)

    mocks.parseAsync.mockResolvedValue({
      scene,
      parser: {
        json: {
          extras: { homeGrass: overrides && 'extras' in overrides ? overrides.extras : extras },
        },
        getDependency: vi.fn(async (type: string, index: number) => {
          if (type === 'bufferView' && index === 0) return moundBuf
          if (type === 'mesh' && index === 0) return flowerBlueProto
          if (type === 'mesh' && index === 1) return flowerWhiteProto
          throw new Error(`Unexpected dependency ${type}:${index}`)
        }),
      },
    })

    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => new ArrayBuffer(8),
    }))
    vi.stubGlobal('fetch', fetchMock)

    return { fetchMock, flowerBlueProto, flowerWhiteProto }
  }

  it('defers fetch until active with non-empty items and detaches cleanly in economy quality', async () => {
    const { fetchMock } = setupMockGlb()

    const enabled = ref(true)
    const shadingQuality = ref<ShadingQuality>('economy')
    const antialias = ref(false)
    const items = ref<readonly AppItem[]>([makeItem(1170000464, 0, 0, 100)])
    const invalidate = vi.fn()

    const scope = effectScope()
    const state = scope.run(() =>
      useHomeGrass({ enabled, shadingQuality, antialias, items, invalidate })
    )!
    await flushAsync()

    // Never fetches in economy quality.
    expect(fetchMock).not.toHaveBeenCalled()
    expect(state.grassObject.value).toBeNull()

    // Empty scene in original quality also does zero fetches.
    items.value = []
    shadingQuality.value = 'original'
    antialias.value = true
    await flushAsync()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(state.grassObject.value).toBeNull()

    // Placing items triggers one lazy fetch and mounts only mound meshes (no ground ring).
    items.value = [makeItem(1170000464, 500, -300, 100)]
    await flushAsync()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(HOME_GRASS_URL, expect.any(Object))
    expect(state.grassObject.value).toBeInstanceOf(Group)
    expect(state.grassObject.value!.visible).toBe(true)
    expect(state.grassObject.value!.getObjectByName('home-grass-ring')).toBeUndefined()
    expect(state.grassObject.value!.getObjectByName('home-grass-mound-0')).toBeInstanceOf(
      InstancedMesh
    )
    expect(invalidate).toHaveBeenCalledWith()

    // Switching back to economy hides & detaches grassObject (0 draw calls).
    shadingQuality.value = 'economy'
    await flushAsync()
    expect(state.grassObject.value).toBeNull()

    // Re-enabling original reuses cached runtime with no extra fetch.
    shadingQuality.value = 'original'
    await flushAsync()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(state.grassObject.value).not.toBeNull()
    expect(state.grassObject.value!.visible).toBe(true)

    scope.stop()
  })

  it('rejects non-v2 extras.homeGrass metadata and disposes parsed resources', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { flowerBlueProto } = setupMockGlb({ extras: { version: 1 } })
    const geoDispose = vi.spyOn(flowerBlueProto.geometry, 'dispose')
    const matDispose = vi.spyOn(flowerBlueProto.material as MeshStandardMaterial, 'dispose')

    const enabled = ref(true)
    const shadingQuality = ref<ShadingQuality>('original')
    const antialias = ref(true)
    const items = ref<readonly AppItem[]>([makeItem(1170000464, 0, 0, 0)])
    const invalidate = vi.fn()

    const scope = effectScope()
    const state = scope.run(() =>
      useHomeGrass({ enabled, shadingQuality, antialias, items, invalidate })
    )!
    await flushAsync()

    expect(state.grassObject.value).toBeNull()
    expect(state.error.value).toContain('extras.homeGrass v2')
    expect(geoDispose).toHaveBeenCalledTimes(1)
    expect(matDispose).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalled()

    scope.stop()
  })

  it('builds non-shadow-casting flower mounds with height GTAO, spiral cavity occlusion, clamped alpha AA, and clean disposal', async () => {
    const { flowerBlueProto, flowerWhiteProto } = setupMockGlb()

    const enabled = ref(true)
    const shadingQuality = ref<ShadingQuality>('original')
    const antialias = ref(true)
    const items = ref<readonly AppItem[]>([makeItem(1170000769, 0, 0, 100)]) // non-mound item
    const invalidate = vi.fn()

    const scope = effectScope()
    const state = scope.run(() =>
      useHomeGrass({ enabled, shadingQuality, antialias, items, invalidate })
    )!
    await flushAsync()

    expect(flowerBlueProto.geometry.getAttribute('foliageAO')).toBe(
      flowerBlueProto.geometry.getAttribute('_foliage_ao')
    )
    expect(mocks.applyEnvironmentLighting).toHaveBeenCalled()
    expect(mocks.applyShadingQuality).toHaveBeenCalledWith(
      expect.any(MeshStandardMaterial),
      'original',
      'foliage'
    )

    // Non-mound items leave root hidden and allocate 0 mound meshes (0 draw calls).
    const root = state.grassObject.value!
    expect(root).toBeInstanceOf(Group)
    expect(root.visible).toBe(false)
    expect(root.getObjectByName('home-grass-mound-0')).toBeUndefined()
    expect(root.getObjectByName('home-grass-mound-1')).toBeUndefined()

    // Placing one #464 紫花田 spawns kind 0 (1 tuft) and kind 1 (2 tufts) InstancedMeshes.
    items.value = [makeItem(1170000464, 500, -300, 100)]
    await flushAsync()

    const mound0 = root.getObjectByName('home-grass-mound-0') as InstancedMesh
    const mound1 = root.getObjectByName('home-grass-mound-1') as InstancedMesh
    expect(root.visible).toBe(true)
    expect(mound0).toBeInstanceOf(InstancedMesh)
    expect(mound1).toBeInstanceOf(InstancedMesh)
    expect(mound0.visible).toBe(true)
    expect(mound0.count).toBe(1)
    expect(mound1.visible).toBe(true)
    expect(mound1.count).toBe(2)
    expect(mound0.castShadow).toBe(false)
    expect(mound0.receiveShadow).toBe(true)
    expect(mound0.customDepthMaterial).toBeUndefined()
    expect(mound0.frustumCulled).toBe(false)

    // Verify flower material calibration: FlowerBlue_58 gets zero specular (M2.b=0.001),
    // authored roughness 0.8, normalScale 1.55, softer stem floor 0.50/0.54, and crown direct boost;
    // FlowerWhite_12 remains completely untouched (roughness 1.0, specular 0.2, normalScale 1.45,
    // stem floor 0.38/0.42, crown boost 0, specularScale 1).
    const flowerMat = mound0.material as MeshPhysicalMaterial
    const whiteMat = mound1.material as MeshPhysicalMaterial
    expect(flowerMat.alphaToCoverage).toBe(true)
    expect(flowerMat.map?.anisotropy).toBe(4)
    expect(flowerMat.normalScale.x).toBeCloseTo(1.55, 5)
    expect(flowerMat.normalScale.y).toBeCloseTo(1.55, 5)
    expect(flowerMat.roughness).toBeCloseTo(0.8, 5)
    expect(flowerMat.specularIntensity).toBe(0)
    expect(whiteMat.normalScale.x).toBeCloseTo(1.45, 5)
    expect(whiteMat.normalScale.y).toBeCloseTo(1.45, 5)
    expect(whiteMat.roughness).toBeCloseTo(1.0, 5)
    expect(whiteMat.specularIntensity).toBeCloseTo(0.2, 5)
    expect(flowerMat.customProgramCacheKey()).toContain('home-grass-mound-v9:')

    const flowerShader = makeFakeShader()
    flowerMat.onBeforeCompile(flowerShader, {} as WebGLRenderer)
    expect(flowerShader.uniforms.uHgMinZ!.value).toBeCloseTo(0, 5)
    expect(flowerShader.uniforms.uHgInvSpanZ!.value).toBeCloseTo(1 / 40, 5)
    expect((flowerShader.uniforms.uHgHeightFloor!.value as Vector2).x).toBeCloseTo(0.5, 5)
    expect((flowerShader.uniforms.uHgHeightFloor!.value as Vector2).y).toBeCloseTo(0.54, 5)
    expect(flowerShader.uniforms.uHgCrownDirectBoost!.value).toBeCloseTo(0.22, 5)
    expect(flowerShader.uniforms.uHgSpecularScale!.value).toBe(0)
    expect(flowerShader.vertexShader).toContain(
      'vHgHeightNorm = clamp((position.z - uHgMinZ) * uHgInvSpanZ, 0.0, 1.0);'
    )
    expect(flowerShader.vertexShader.indexOf('vHgHeightNorm = clamp')).toBeLessThan(
      flowerShader.vertexShader.indexOf('transformed *= hmDistScale;')
    )
    expect(flowerShader.vertexShader).not.toContain('hmWorldTilt')
    expect(flowerShader.vertexShader).not.toContain('homeGrassClump')
    expect(flowerShader.fragmentShader).not.toContain('uGrassBaseAlbedo')
    expect(flowerShader.fragmentShader).not.toContain('uFurnitureMask')
    expect(flowerShader.fragmentShader).not.toContain('hgMip')
    expect(flowerShader.fragmentShader).toContain(
      'float hgAaWidth = clamp(fwidth(diffuseColor.a), 1e-4, 0.12);'
    )
    expect(flowerShader.fragmentShader).toContain('vec3 hgBaseNormal = normal;')
    expect(flowerShader.fragmentShader).toContain('hgBaseNormal *= faceDirection;')
    expect(flowerShader.fragmentShader).toContain('tbn[0] *= faceDirection;')
    expect(flowerShader.fragmentShader).toContain('tbn[1] *= faceDirection;')
    expect(flowerShader.fragmentShader).toContain('normal *= faceDirection;')
    expect(flowerShader.fragmentShader).toContain('hgDirectTransmission(')
    expect(flowerShader.fragmentShader).toContain(
      'getLightProbeIrradiance( lightProbe, -geometryNormal )'
    )
    expect(flowerShader.fragmentShader).toContain('getIBLIrradiance( -geometryNormal )')
    expect(flowerShader.fragmentShader).toContain(
      'float hgCavity = clamp(dot(geometryNormal, hgBaseNormal), 0.0, 1.0);'
    )
    expect(flowerShader.fragmentShader).toContain(
      'reflectedLight.indirectDiffuse *= mix(uHgHeightFloor.x, 1.0, smoothstep(0.02, 0.62, vHgHeightNorm));'
    )
    expect(flowerShader.fragmentShader).toContain(
      'reflectedLight.indirectDiffuse *= mix(0.56, 1.0, smoothstep(0.72, 0.99, hgCavity));'
    )
    expect(flowerShader.fragmentShader).toContain(
      'reflectedLight.directDiffuse *= mix(uHgHeightFloor.y, 1.0, smoothstep(0.02, 0.56, vHgHeightNorm));'
    )
    expect(flowerShader.fragmentShader).toContain(
      'reflectedLight.directDiffuse *= 1.0 + uHgCrownDirectBoost * smoothstep(0.58, 0.92, vHgHeightNorm) * smoothstep(0.78, 0.99, hgCavity);'
    )
    expect(flowerShader.fragmentShader).toContain(
      'reflectedLight.directSpecular *= uHgSpecularScale;'
    )
    expect(flowerShader.fragmentShader).toContain(
      'reflectedLight.indirectSpecular *= uHgSpecularScale;'
    )
    expect(flowerShader.fragmentShader).not.toContain('smoothstep(0.05, 0.55, vHomeGrassAO)')
    expect(flowerShader.fragmentShader).toContain(
      'reflectedLight.indirectDiffuse *= hgMultiBounce;'
    )
    expect(flowerShader.fragmentShader).toContain('computeSpecularOcclusion')
    expect(
      (flowerShader.uniforms.uMoundFadeRange!.value as { x: number; y: number }).x
    ).toBeCloseTo(12000, 5)
    expect(
      (flowerShader.uniforms.uMoundFadeRange!.value as { x: number; y: number }).y
    ).toBeCloseTo(16000, 5)

    // Buried root geometry (z in [-20, 100]) anchors uHgMinZ at ground level 0, and FlowerWhite_12
    // keeps its verified 0.38/0.42 height floors, 0 crown boost, and 1.0 specular scale.
    const whiteShader = makeFakeShader()
    whiteMat.onBeforeCompile(whiteShader, {} as WebGLRenderer)
    expect(whiteShader.uniforms.uHgMinZ!.value).toBeCloseTo(0, 5)
    expect(whiteShader.uniforms.uHgInvSpanZ!.value).toBeCloseTo(1 / 100, 5)
    expect((whiteShader.uniforms.uHgHeightFloor!.value as Vector2).x).toBeCloseTo(0.38, 5)
    expect((whiteShader.uniforms.uHgHeightFloor!.value as Vector2).y).toBeCloseTo(0.42, 5)
    expect(whiteShader.uniforms.uHgCrownDirectBoost!.value).toBe(0)
    expect(whiteShader.uniforms.uHgSpecularScale!.value).toBe(1)

    // onBeforeRender syncs camera world position and masks alpha writes ONLY for the color pass.
    const camera = new PerspectiveCamera()
    camera.position.set(123, -456, 789)
    camera.updateMatrixWorld()
    const colorMask = vi.fn()
    const setMask = vi.fn()
    const setLocked = vi.fn()
    const mockRenderer = {
      state: { buffers: { color: { setMask, setLocked } } },
      getContext: () => ({ colorMask }),
    } as unknown as WebGLRenderer
    const otherMat = new MeshStandardMaterial()
    mound0.onBeforeRender(mockRenderer, new Scene(), camera, mound0.geometry, otherMat, null)
    expect(colorMask).not.toHaveBeenCalled()
    mound0.onAfterRender(mockRenderer, new Scene(), camera, mound0.geometry, otherMat, null)
    expect(colorMask).not.toHaveBeenCalled()

    mound0.onBeforeRender(mockRenderer, new Scene(), camera, mound0.geometry, flowerMat, null)
    expect((flowerShader.uniforms.uMoundCamPos!.value as Vector3).toArray()).toEqual([
      123, -456, 789,
    ])
    expect(setMask).toHaveBeenCalledWith(true)
    expect(colorMask).toHaveBeenCalledWith(true, true, true, false)
    expect(setLocked).toHaveBeenCalledWith(true)
    mound0.onAfterRender(mockRenderer, new Scene(), camera, mound0.geometry, flowerMat, null)
    expect(setLocked).toHaveBeenLastCalledWith(false)
    expect(colorMask).toHaveBeenLastCalledWith(true, true, true, true)

    // Performance quality scales fade distance cleanly without refetching.
    shadingQuality.value = 'performance'
    await flushAsync()
    expect(
      (flowerShader.uniforms.uMoundFadeRange!.value as { x: number; y: number }).x
    ).toBeCloseTo(12000 * 0.85, 5)
    expect(
      (flowerShader.uniforms.uMoundFadeRange!.value as { x: number; y: number }).y
    ).toBeCloseTo(16000 * 0.85, 5)

    // Removing all mounds hides mound meshes & root cleanly (0 draw calls).
    items.value = []
    await flushAsync()
    expect(root.visible).toBe(false)
    expect(mound0.visible).toBe(false)
    expect(mound0.count).toBe(0)
    expect(mound1.visible).toBe(false)
    expect(mound1.count).toBe(0)

    // Scope disposal cleans up InstancedMesh, materials, and geometries.
    const mound0Dispose = vi.spyOn(mound0, 'dispose')
    const flowerMatDispose = vi.spyOn(flowerMat, 'dispose')
    const blueGeoDispose = vi.spyOn(flowerBlueProto.geometry, 'dispose')
    const whiteGeoDispose = vi.spyOn(flowerWhiteProto.geometry, 'dispose')
    scope.stop()
    expect(mound0Dispose).toHaveBeenCalledTimes(1)
    expect(flowerMatDispose).toHaveBeenCalledTimes(1)
    expect(blueGeoDispose).toHaveBeenCalledTimes(1)
    expect(whiteGeoDispose).toHaveBeenCalledTimes(1)
    expect(state.grassObject.value).toBeNull()
  })

  it('clears zero-strength occlusionTexture SSS mask carrier from material.aoMap while preserving foliageTransmission and height/cavity occlusion', async () => {
    const { flowerBlueProto } = setupMockGlb()
    const mat = flowerBlueProto.material as MeshStandardMaterial
    const sssCarrierTex = new Texture()
    mat.aoMap = sssCarrierTex
    mat.aoMapIntensity = 0
    mat.userData.render = {
      foliageNormals: 'authored',
      foliageAO: [0, 1],
      foliageTransmission: {
        model: 'mask-step',
        colorA: [0.036458, 0.030328, 0.009115],
        colorB: [0.015596, 0.020833, 0.012153],
        baseColorInfluence: 0,
        stepMask: 1,
        threshold: 0.8,
        singleSided: 0,
        mask: { role: 'O', uvScale: 1 },
      },
      foliageTransmissionMaskSRGB: false,
    }

    // Simulate real applyFoliageNormals injecting `attribute float foliageAO;` before our wrapper runs.
    mocks.applyFoliageNormals.mockImplementationOnce((target: unknown) => {
      const m = target as MeshStandardMaterial
      const prev = m.onBeforeCompile
      m.onBeforeCompile = function (shader, renderer) {
        prev.call(this, shader, renderer)
        shader.vertexShader = shader.vertexShader.replace(
          '#include <common>',
          '#include <common>\nattribute float foliageAO;\nvarying float vFoliageVertexAO;'
        )
      }
      return m
    })

    const enabled = ref(true)
    const shadingQuality = ref<ShadingQuality>('original')
    const antialias = ref(true)
    const items = ref<readonly AppItem[]>([makeItem(1170000464, 0, 0, 0)])
    const invalidate = vi.fn()

    const scope = effectScope()
    const state = scope.run(() =>
      useHomeGrass({ enabled, shadingQuality, antialias, items, invalidate })
    )!
    await flushAsync()

    const mound0 = state.grassObject.value!.getObjectByName('home-grass-mound-0') as InstancedMesh
    const flowerMat = mound0.material as MeshStandardMaterial

    // Zero-strength SSS carrier must NEVER remain on material.aoMap with aoMapIntensity = 1.
    expect(flowerMat.aoMap).toBeNull()
    expect(flowerMat.aoMapIntensity).toBe(0)
    expect(mocks.applyFoliageTransmission).toHaveBeenCalledWith(flowerMat, expect.any(Texture))
    expect(flowerMat.userData.foliageTransmissionMask).toBeInstanceOf(Texture)
    expect(flowerMat.userData.foliageTransmissionMask).not.toBe(sssCarrierTex)

    const shader = makeFakeShader()
    flowerMat.onBeforeCompile(shader, {} as WebGLRenderer)
    // Must not redeclare attribute float foliageAO already injected by applyFoliageNormals.
    expect(shader.vertexShader.match(/attribute float foliageAO;/g)?.length).toBe(1)
    expect(shader.vertexShader).not.toContain('vHomeGrassAO')
    expect(shader.vertexShader).toContain('varying float vHgHeightNorm;')
    expect(shader.fragmentShader).toContain('vec3 hgBaseNormal = normal;')
    expect(shader.fragmentShader).toContain('tbn[0] *= faceDirection;')
    expect(shader.fragmentShader).toContain(
      'reflectedLight.indirectDiffuse *= mix(uHgHeightFloor.x, 1.0, smoothstep(0.02, 0.62, vHgHeightNorm));'
    )
    expect(shader.fragmentShader).toContain(
      'reflectedLight.indirectDiffuse *= mix(0.56, 1.0, smoothstep(0.72, 0.99, hgCavity));'
    )
    expect(shader.fragmentShader).toContain(
      'reflectedLight.directDiffuse *= mix(uHgHeightFloor.y, 1.0, smoothstep(0.02, 0.56, vHgHeightNorm));'
    )
    expect(shader.fragmentShader).toContain(
      'reflectedLight.directDiffuse *= 1.0 + uHgCrownDirectBoost * smoothstep(0.58, 0.92, vHgHeightNorm) * smoothstep(0.78, 0.99, hgCavity);'
    )
    expect(shader.fragmentShader).toContain('reflectedLight.directSpecular *= uHgSpecularScale;')
    expect(shader.fragmentShader).toContain('reflectedLight.indirectSpecular *= uHgSpecularScale;')
    expect(shader.fragmentShader).not.toContain('hgDirectTransmission')
    expect(shader.fragmentShader).not.toContain('normal *= faceDirection;')
    expect(shader.fragmentShader).not.toContain('hgMultiBounce')

    scope.stop()
  })

  it('gates flower mound reveal behind GPU preparation on initial load and dynamic additions', async () => {
    setupMockGlb()
    mocks.hasActiveRenderContext.mockReturnValue(true)

    let resolveInitialPrep!: (ready: boolean) => void
    mocks.prepareSceneObject.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveInitialPrep = resolve
        })
    )

    const enabled = ref(true)
    const shadingQuality = ref<ShadingQuality>('original')
    const antialias = ref(true)
    const items = ref<readonly AppItem[]>([makeItem(1170000464, 500, -300, 100)])
    const invalidate = vi.fn()

    const scope = effectScope()
    const state = scope.run(() =>
      useHomeGrass({ enabled, shadingQuality, antialias, items, invalidate })
    )!
    await flushAsync()

    // grassObject remains null while initial GPU shader preparation is in flight (no shadow pass).
    expect(mocks.prepareSceneObject).toHaveBeenCalledTimes(1)
    expect(mocks.prepareSceneObject).toHaveBeenCalledWith(expect.any(Group), expect.any(Function))
    expect(state.grassObject.value).toBeNull()

    resolveInitialPrep(true)
    await flushAsync()

    expect(state.grassObject.value).toBeInstanceOf(Group)
    expect(state.grassObject.value!.visible).toBe(true)

    scope.stop()
  })

  it('re-prepares and reveals dynamically added mounds after deactivation cancels in-flight preparation', async () => {
    setupMockGlb()
    mocks.hasActiveRenderContext.mockReturnValue(true)

    const enabled = ref(true)
    const shadingQuality = ref<ShadingQuality>('original')
    const antialias = ref(true)
    const items = ref<readonly AppItem[]>([makeItem(1170000769, 0, 0, 100)])
    const invalidate = vi.fn()

    const scope = effectScope()
    const state = scope.run(() =>
      useHomeGrass({ enabled, shadingQuality, antialias, items, invalidate })
    )!
    await flushAsync()

    const root = state.grassObject.value!
    expect(root.visible).toBe(false)
    expect(mocks.prepareSceneObject).not.toHaveBeenCalled()

    const resolvers: Array<(ready: boolean) => void> = []
    mocks.prepareSceneObject.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolvers.push(resolve)
        })
    )

    // Dynamically adding a mound keeps meshes hidden while GPU preparation is in flight.
    items.value = [makeItem(1170000464, 500, -300, 100)]
    await flushAsync()

    const mound0 = root.getObjectByName('home-grass-mound-0') as InstancedMesh
    const mound1 = root.getObjectByName('home-grass-mound-1') as InstancedMesh
    expect(mound0.visible).toBe(false)
    expect(mound1.visible).toBe(false)
    expect(resolvers).toHaveLength(2)

    // Deactivating cancels the in-flight prep; settling stale promises must not reveal meshes.
    enabled.value = false
    await flushAsync()
    resolvers.splice(0).forEach((resolve) => resolve(true))
    await flushAsync()
    expect(state.grassObject.value).toBeNull()
    expect(mound0.visible).toBe(false)
    expect(mound1.visible).toBe(false)

    // Reactivating without changing items must re-run preparation and reveal both mounds once ready.
    enabled.value = true
    await flushAsync()
    expect(resolvers).toHaveLength(2)
    expect(mound0.visible).toBe(false)
    expect(mound1.visible).toBe(false)

    resolvers.splice(0).forEach((resolve) => resolve(true))
    await flushAsync()
    expect(state.grassObject.value).toBe(root)
    expect(root.visible).toBe(true)
    expect(mound0.visible).toBe(true)
    expect(mound1.visible).toBe(true)

    scope.stop()
  })
})
