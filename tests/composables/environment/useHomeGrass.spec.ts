import { deflateRawSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import {
  BufferAttribute,
  BufferGeometry,
  ClampToEdgeWrapping,
  DataArrayTexture,
  Euler,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  NearestFilter,
  NoColorSpace,
  PerspectiveCamera,
  Quaternion,
  RepeatWrapping,
  Scene,
  SRGBColorSpace,
  Texture,
  Vector2,
  Vector3,
  type WebGLProgramParametersWithUniforms,
  type WebGLRenderer,
} from 'three'
import {
  HOME_GRASS_DISTANCE_CONFIGS,
  HOME_GRASS_URL,
  acquireSharedHomeGrassAsset,
  buildDataArrayTextureFromSlices,
  buildGrassItemWorldMatrix,
  buildGrassItemWorldMatrixInto,
  buildMoundInstanceMatrix,
  buildMoundInstanceMatrix3x4,
  buildOffscreenSchemeMoundPayload,
  buildOffscreenGrassPayload,
  createGrassItemInfoCache,
  decodeMoundPatchBuffer,
  generateCoveragePreservingMipChain,
  inflateDeflateRaw,
  rasterizeTerrainFlattenMask,
  releaseSharedHomeGrassAsset,
  useHomeGrass,
  type GrassFlattenItemInfo,
  type HomeGrassExtras,
} from '@/composables/environment/useHomeGrass'
import { matrixTransform } from '@/lib/transform/matrixTransform'
import {
  SCALE_RENDER_COMPENSATION_X_GAME_IDS,
  applyScaleRenderCompensationToPositionInPlace,
} from '@/lib/transform/scaleRenderCompensation'
import type { HomeGrassDistancePreference, MaterialAssetProfile } from '@/stores/settingsStore'
import type { AppItem } from '@/types/editor'
import type { ShadingQuality } from '@nuan5-pro/render'
import { makeAppItem } from '../../fixtures/item'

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
  for (let i = 0; i < 10; i++) {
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
  it('uses the v10 cache-busted native grass asset URL', () => {
    expect(HOME_GRASS_URL).toContain('home-grass.glb?v=10')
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

    // Row-major 3x4 packer matches exact transpose of top 3 rows of buildMoundInstanceMatrix.
    const out3x4 = new Float32Array(12)
    buildMoundInstanceMatrix3x4(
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
      out3x4,
      0
    )
    const expected3x4 = [
      out[0],
      out[4],
      out[8],
      out[12],
      out[1],
      out[5],
      out[9],
      out[13],
      out[2],
      out[6],
      out[10],
      out[14],
    ]
    for (let i = 0; i < 12; i++) {
      expect(out3x4[i]).toBeCloseTo(expected3x4[i]!, 5)
    }
  })

  it('inflates raw deflate-raw-json streams and packs RGBA8 slices into a DataArrayTexture', async () => {
    const payload = { grass_lod0: { wgsl: 'fn _k() {}' }, flowerBlue: { wgsl: 'fn _k() {}' } }
    const compressed = new Uint8Array(deflateRawSync(Buffer.from(JSON.stringify(payload), 'utf8')))
    const inflated = await inflateDeflateRaw(compressed)
    expect(JSON.parse(new TextDecoder().decode(inflated))).toEqual(payload)

    const slice0 = { width: 2, height: 2, data: new Uint8Array(16).fill(100) }
    const slice1 = { width: 2, height: 2, data: new Uint8Array(16).fill(200) }
    const arrTex = buildDataArrayTextureFromSlices([slice0, slice1], {
      name: 'flowerBlue-slot2-array',
      srgb: true,
      wrapU: true,
      wrapV: false,
    })
    expect(arrTex).toBeInstanceOf(DataArrayTexture)
    expect(arrTex!.colorSpace).toBe(SRGBColorSpace)
    expect(arrTex!.wrapS).toBe(RepeatWrapping)
    expect(arrTex!.wrapT).toBe(ClampToEdgeWrapping)
    expect(arrTex!.flipY).toBe(false)
    expect(arrTex!.image.width).toBe(2)
    expect(arrTex!.image.height).toBe(2)
    expect(arrTex!.image.depth).toBe(2)
    const packed = arrTex!.image.data as Uint8Array
    expect(packed[0]).toBe(100)
    expect(packed[16]).toBe(200)
    arrTex!.dispose()
  })

  it('rasterizes oriented 2D OBB furniture footprints into terrainField alpha with feathering, height filtering, and tree trunk clamping', () => {
    // 41x41 terrain grid covering [-1025, +1025] cm (step = 50 cm) at uniform terrainZ = 100 cm.
    const width = 41
    const height = 41
    const extent: readonly [number, number, number] = [1025, 1025, 200]
    const origin: readonly [number, number, number] = [0, 0, 100]
    const heightOffset = 32768
    const terrainZ = 100
    const hU16 = terrainZ + heightOffset
    const baseData = new Uint8Array(width * height * 4)
    for (let i = 0; i < width * height; i++) {
      baseData[i * 4] = (hU16 >> 8) & 0xff
      baseData[i * 4 + 1] = hU16 & 0xff
      baseData[i * 4 + 2] = 255
      baseData[i * 4 + 3] = 255
    }
    const field = {
      width,
      height,
      origin,
      extent,
      heightOffset,
      cachedPosZ: 0,
      flipY: true,
    }
    const readAlpha = (buf: Uint8Array, srcX: number, srcY: number) => {
      const ix = Math.round((srcX + extent[0]) / 50 - 0.5)
      const iy = Math.round((srcY + extent[1]) / 50 - 0.5)
      return buf[(iy * width + ix) * 4 + 3]!
    }

    const catalog: Record<number, GrassFlattenItemInfo> = {
      1001: { size: [400, 120, 10], categoryId: 4002 }, // Carpet (400 x 120 x 10 cm)
      1002: { size: [600, 600, 500], categoryId: 6002 }, // Tall Tree (600 x 600 x 500 cm)
      1003: { size: [600, 600, 140], categoryId: 6005 }, // Flower Mound (Terrain category)
    }
    const getInfo = (id: number) => catalog[id] ?? null

    // 1. Floating carpet (minZ = 200 > terrainZ + 75) leaves baseData untouched with zero copy.
    const floatingCarpet = makeItem(1001, 0, 0, 200)
    const afterFloating = rasterizeTerrainFlattenMask(field, baseData, [floatingCarpet], getInfo)
    expect(afterFloating).toBe(baseData)

    // 2. Ground-placed carpet rotated 45 deg around Z flattens interior & diagonal tips, feathers perimeter,
    //    and leaves perpendicular non-OBB cells untouched at 255.
    const rotatedCarpet = makeItem(1001, 0, 0, 100, { x: 0, y: 0, z: 45 })
    const afterCarpet = rasterizeTerrainFlattenMask(field, baseData, [rotatedCarpet], getInfo)
    expect(afterCarpet).not.toBe(baseData)
    expect(readAlpha(afterCarpet, 0, 0)).toBe(0)
    // Along +45 deg diagonal: distance from center = 141 cm < hx=200 cm -> strictly inside -> A = 0.
    expect(readAlpha(afterCarpet, 100, 100)).toBe(0)
    // Along -45 deg perpendicular axis: distance = 141 cm vs hy=60 cm -> +81 cm outside > 65 cm -> A = 255.
    expect(readAlpha(afterCarpet, 100, -100)).toBe(255)
    // Feather band just outside hy=60 cm along -45 deg axis: (50, -50) -> dist = 70.7 cm -> signedDist = +10.7 cm.
    const featherAlpha = readAlpha(afterCarpet, 50, -50)
    expect(featherAlpha).toBeGreaterThan(0)
    expect(featherAlpha).toBeLessThan(255)

    // 3. Tall tree (category 6002, height 500 > 300) clamps footprint to <= 80 cm trunk radius.
    const tallTree = makeItem(1002, 0, 0, 100)
    const afterTree = rasterizeTerrainFlattenMask(field, baseData, [tallTree], getInfo)
    expect(readAlpha(afterTree, 0, 0)).toBe(0)
    // At 200 cm from trunk center (well inside 300 cm canopy radius, outside 80+65=145 cm trunk+feather): A = 255!
    expect(readAlpha(afterTree, 200, 0)).toBe(255)

    // 4. Wide terrain flower mound (category 6005, NOT tree) flattens full 600x600 footprint at 200 cm.
    const flowerMound = makeItem(1003, 0, 0, 100)
    const afterMound = rasterizeTerrainFlattenMask(field, baseData, [flowerMound], getInfo)
    expect(readAlpha(afterMound, 200, 0)).toBe(0)
  })

  it('applies ScaleRenderCompensation identically to useModelMode on non-uniformly scaled items', () => {
    const compensatedId = SCALE_RENDER_COMPENSATION_X_GAME_IDS[0]
    const item = makeItem(
      compensatedId,
      1000,
      -500,
      120,
      { x: 0, y: 0, z: 37 },
      { X: 0.7, Y: 1.3, Z: 1.1 }
    )
    const info: GrassFlattenItemInfo = {
      size: [400, 200, 100],
      compensationSizes: { sizeX: 420, sizeY: 210 },
    }

    const compensated = buildGrassItemWorldMatrix(item, true, info)
    const raw = matrixTransform.buildWorldMatrixFromItem(item, true)
    expect(
      new Vector3()
        .setFromMatrixPosition(compensated)
        .distanceTo(new Vector3().setFromMatrixPosition(raw))
    ).toBeGreaterThan(100)

    // Reference matching useModelMode.ts: local compose + applyScaleRenderCompensationToPositionInPlace + parent flip.
    const pos = new Vector3(item.x, item.y, item.z)
    const quat = new Quaternion().setFromEuler(
      new Euler(
        (-item.rotation.x * Math.PI) / 180,
        (-item.rotation.y * Math.PI) / 180,
        (item.rotation.z * Math.PI) / 180,
        'ZYX'
      )
    )
    applyScaleRenderCompensationToPositionInPlace(pos, item, quat, info.compensationSizes!)
    const expectedLocal = new Matrix4().compose(
      pos,
      quat,
      new Vector3(item.extra.Scale.Y, item.extra.Scale.X, item.extra.Scale.Z)
    )
    const expectedWorld = matrixTransform.applyParentFlip(expectedLocal)
    for (let i = 0; i < 16; i++) {
      expect(compensated.elements[i]).toBeCloseTo(expectedWorld.elements[i]!, 4)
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

  it('defers fetch until enabled with non-empty items, keeps active in economy quality, and detaches cleanly when disabled', async () => {
    const { fetchMock } = setupMockGlb()

    const enabled = ref(false)
    const shadingQuality = ref<ShadingQuality>('economy')
    const antialias = ref(false)
    const items = ref<readonly AppItem[]>([makeItem(1170000464, 0, 0, 100)])
    const invalidate = vi.fn()

    const scope = effectScope()
    const state = scope.run(() =>
      useHomeGrass({ enabled, shadingQuality, antialias, items, invalidate })
    )!
    await flushAsync()

    // Never fetches while disabled.
    expect(fetchMock).not.toHaveBeenCalled()
    expect(state.grassObject.value).toBeNull()

    // Empty scene without terrain enabled also does zero fetches when enabled.
    items.value = []
    enabled.value = true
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

    mocks.hasActiveRenderContext.mockReturnValue(true)
    const capture = await state.acquireCaptureMounds(items.value, new AbortController().signal)
    expect(mocks.prepareSceneObject).toHaveBeenLastCalledWith(capture?.root, expect.any(Function), {
      shadows: false,
    })
    expect(capture?.root).not.toBe(state.grassObject.value)
    expect(capture?.root.getObjectByName('home-grass-mound-0')).toBeInstanceOf(InstancedMesh)
    capture!.release()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Economy shading quality keeps explicit foliage visible without hidden suppression.
    shadingQuality.value = 'economy'
    await flushAsync()
    expect(state.grassObject.value).not.toBeNull()
    expect(state.grassObject.value!.visible).toBe(true)

    // Disabling hides & detaches grassObject (0 draw calls); re-enabling reuses cached runtime with no extra fetch.
    enabled.value = false
    await flushAsync()
    expect(state.grassObject.value).toBeNull()

    enabled.value = true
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
    // Force source.vertexColors = true (matching GLTFLoader when COLOR_0 Pivot Painter bytes exist).
    ;(flowerBlueProto.material as MeshStandardMaterial).vertexColors = true
    ;(flowerWhiteProto.material as MeshStandardMaterial).vertexColors = true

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
    expect(flowerMat.vertexColors).toBe(false)
    expect(whiteMat.vertexColors).toBe(false)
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

  it('hides foliage on gizmo drag start, rebuilds at updated transform on commit, restores on cancel, and ignores non-mound drags', async () => {
    setupMockGlb()

    const enabled = ref(true)
    const shadingQuality = ref<ShadingQuality>('original')
    const antialias = ref(true)
    const moundItem = makeItem(1170000464, 500, -300, 100)
    const chairItem = makeItem(1170000769, 100, 200, 0)
    const items = ref<readonly AppItem[]>([moundItem, chairItem])
    const suspended = ref(false)
    const suspendedItemIds = ref<ReadonlySet<string> | null>(new Set([moundItem.internalId]))
    const invalidate = vi.fn()

    const scope = effectScope()
    const state = scope.run(() =>
      useHomeGrass({
        enabled,
        shadingQuality,
        antialias,
        items,
        suspended,
        suspendedItemIds,
        invalidate,
      })
    )!
    await flushAsync()

    const root = state.grassObject.value!
    const mound0 = root.getObjectByName('home-grass-mound-0') as InstancedMesh
    expect(root.visible).toBe(true)

    const initialMatrix = new Matrix4()
    mound0.getMatrixAt(0, initialMatrix)
    const initialPos = new Vector3().setFromMatrixPosition(initialMatrix)
    const initialVersion = mound0.instanceMatrix.version

    // 1. Dragging a non-mound item leaves foliage visible with zero invalidations.
    invalidate.mockClear()
    suspendedItemIds.value = new Set([chairItem.internalId])
    suspended.value = true
    await flushAsync()
    expect(root.visible).toBe(true)
    expect(mound0.instanceMatrix.version).toBe(initialVersion)
    expect(invalidate).not.toHaveBeenCalled()

    suspended.value = false
    await flushAsync()
    expect(root.visible).toBe(true)
    expect(invalidate).not.toHaveBeenCalled()

    // 2. Starting a gizmo drag on a mound hides the foliage layer immediately without rebuilding matrices.
    suspendedItemIds.value = new Set([moundItem.internalId])
    suspended.value = true
    await flushAsync()
    expect(root.visible).toBe(false)
    expect(mound0.instanceMatrix.version).toBe(initialVersion)
    expect(invalidate).toHaveBeenCalledTimes(1)

    // 3. Cancelling the drag (no item change) restores visibility cleanly without stale hidden state.
    invalidate.mockClear()
    suspended.value = false
    await flushAsync()
    expect(root.visible).toBe(true)
    expect(mound0.instanceMatrix.version).toBe(initialVersion)
    expect(invalidate).toHaveBeenCalledTimes(1)

    // 4. Starting a drag then committing a moved/rotated/scaled mound updates matrices & version on release.
    invalidate.mockClear()
    suspended.value = true
    await flushAsync()
    expect(root.visible).toBe(false)
    expect(invalidate).toHaveBeenCalledTimes(1)

    invalidate.mockClear()
    const movedMound: AppItem = {
      ...moundItem,
      x: 1500,
      y: -800,
      z: 250,
      rotation: { x: 0, y: 0, z: 45 },
      extra: {
        ...moundItem.extra,
        Scale: { X: 1.5, Y: 1.5, Z: 1.2 },
      },
    }
    // Match handleGizmoMouseUp order: commit items then end drag in the same tick.
    items.value = [movedMound, chairItem]
    suspended.value = false
    await flushAsync()

    expect(root.visible).toBe(true)
    expect(mound0.instanceMatrix.version).toBeGreaterThan(initialVersion)
    expect(invalidate).toHaveBeenCalledTimes(1)

    const movedMatrix = new Matrix4()
    mound0.getMatrixAt(0, movedMatrix)
    const movedPos = new Vector3().setFromMatrixPosition(movedMatrix)
    expect(movedPos.distanceTo(initialPos)).toBeGreaterThan(900)

    const expectedWorld = matrixTransform.buildWorldMatrixFromItem(movedMound, true)
    const expectedPos = new Vector3(10, 20, 15).applyMatrix4(expectedWorld)
    expect(movedPos.distanceTo(expectedPos)).toBeLessThan(1e-3)

    // 5. Mid-drag item updates defer rebuild until drag finishes.
    invalidate.mockClear()
    const versionAfterMove = mound0.instanceMatrix.version
    suspended.value = true
    await flushAsync()
    expect(root.visible).toBe(false)

    const secondMove: AppItem = { ...movedMound, x: 2500 }
    items.value = [secondMove, chairItem]
    await flushAsync()
    expect(root.visible).toBe(false)
    expect(mound0.instanceMatrix.version).toBe(versionAfterMove)

    invalidate.mockClear()
    suspended.value = false
    await flushAsync()
    expect(root.visible).toBe(true)
    expect(mound0.instanceMatrix.version).toBeGreaterThan(versionAfterMove)
    expect(invalidate).toHaveBeenCalledTimes(1)

    const secondMatrix = new Matrix4()
    mound0.getMatrixAt(0, secondMatrix)
    const secondExpected = new Vector3(10, 20, 15).applyMatrix4(
      matrixTransform.buildWorldMatrixFromItem(secondMove, true)
    )
    expect(
      new Vector3().setFromMatrixPosition(secondMatrix).distanceTo(secondExpected)
    ).toBeLessThan(1e-3)

    scope.stop()
  })

  it('builds native WebGPU grass + mound payload, prevents double-draw, and honors terrainEnabled & gizmo suspend', async () => {
    const flowerBlueProto = makePrototypeMesh('flowerBlue', {
      materialName: 'FlowerBlue_58',
      roughness: 0.8,
      specularIntensity: 0.2,
    })
    const flowerWhiteProto = makePrototypeMesh('flowerWhite', {
      materialName: 'FlowerWhite_12',
      roughness: 1.0,
      specularIntensity: 0.2,
    })
    const grassLod0 = makePrototypeMesh('grass_lod0', { materialName: 'Grass0' })
    const grassLod1 = makePrototypeMesh('grass_lod1', { materialName: 'Grass1' })
    const grassBillboard = makePrototypeMesh('grass_billboard', { materialName: 'Grass2' })

    // Ensure computeBoundingBox() is exercised from a clean null state on all geometries.
    for (const m of [flowerBlueProto, flowerWhiteProto, grassLod0, grassLod1, grassBillboard]) {
      m.geometry.boundingBox = null
    }

    const flowerPatchBuf = packMoundRecordsV2([
      {
        x: 10,
        y: -20,
        z: 15,
        quat: new Quaternion(),
        scaleXYByte: 109,
        scaleZByte: 109,
        kindIndex: 0,
      },
    ])
    const grassPatchBuf = packMoundRecordsV2([
      {
        x: 30,
        y: 40,
        z: 5,
        quat: new Quaternion(),
        scaleXYByte: 146,
        scaleZByte: 120,
        kindIndex: 0,
      },
      {
        x: -25,
        y: 12,
        z: 8,
        quat: new Quaternion(),
        scaleXYByte: 109,
        scaleZByte: 109,
        kindIndex: 0,
      },
    ])

    const shaderSourcesJson = {
      flowerBlue: { wgsl: 'fn _k(_i: _I) -> _O {}', vsWgsl: 'fn _v(_vi: _VI) -> _VO {}' },
      flowerWhite: { wgsl: 'fn _k(_i: _I) -> _O {}' },
      grass_lod0: { wgsl: 'fn _k(_i: _I) -> _O {}', vsWgsl: 'fn _v(_vi: _VI) -> _VO {}' },
    }
    const compressedSources = new Uint8Array(
      deflateRawSync(Buffer.from(JSON.stringify(shaderSourcesJson), 'utf8'))
    )
    const paramsBuf = new Float32Array([1, 2, 3, 4]).buffer

    // Terrain field 4x3 RGBA8 bytes (A=255 everywhere, NPOT dimensions, terrainZ = 100 cm).
    const fieldW = 4
    const fieldH = 3
    const hU16 = 32768 + 100
    const fieldPixels = new Uint8Array(fieldW * fieldH * 4)
    for (let i = 0; i < fieldW * fieldH; i++) {
      fieldPixels[i * 4] = (hU16 >> 8) & 0xff
      fieldPixels[i * 4 + 1] = hU16 & 0xff
      fieldPixels[i * 4 + 2] = 0xff
      fieldPixels[i * 4 + 3] = 0xff
    }

    const closeSpy = vi.fn()
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({
        width: fieldW,
        height: fieldH,
        data: fieldPixels,
        close: closeSpy,
      }))
    )

    const sliceTex = new Texture()
    sliceTex.image = { width: 2, height: 2, data: new Uint8Array(16).fill(180) }
    const normTex = new Texture()
    const flattenTex = new Texture()

    // Forward-compatible v8 schema: LOD2 uses kernelKey 'grass_lod0' with no 'grass_billboard' kernel.
    const extras: HomeGrassExtras = {
      version: 2,
      prototypes: [
        {
          kind: 'flowerBlue',
          kernelKey: 'flowerBlue',
          meshIndex: 0,
          fadeStartCm: 12000,
          fadeEndCm: 16000,
        },
        {
          kind: 'flowerWhite',
          kernelKey: 'flowerWhite',
          meshIndex: 1,
          fadeStartCm: 12000,
          fadeEndCm: 16000,
        },
      ],
      grassPrototypes: [
        {
          kind: 'grass',
          lod: 0,
          meshIndex: 2,
          minDistCm: 0,
          maxDistCm: 3000,
          kernelKey: 'grass_lod0',
        },
        {
          kind: 'grass',
          lod: 1,
          meshIndex: 3,
          minDistCm: 3000,
          maxDistCm: 7500,
          kernelKey: 'grass_lod0',
        },
        {
          kind: 'grass',
          lod: 2,
          meshIndex: 4,
          minDistCm: 7500,
          maxDistCm: 13000,
          kernelKey: 'grass_lod0',
        },
      ],
      terrainField: {
        imageIndex: 0,
        width: fieldW,
        height: fieldH,
        encoding: 'rgba8_u16be_height_rg_weight_b',
        originUE: [0, 0, 100],
        extentUE: [400, 300, 200],
        cachedPosZ: 0,
        heightOffset: 32768,
        cellStepCm: 101,
        placementJitter: 1,
        startCullCm: 11000,
        endCullCm: 13000,
        scaleMin: 0.5,
        scaleMax: 1.5,
        scaleZMin: 1,
        scaleZMax: 1,
        alignToSurface: true,
        randomRotation: true,
      },
      moundPatches: {
        '1170000466': { bufferView: 0, count: 1 },
      },
      grassMoundPatches: {
        '1170000467': { bufferView: 1, count: 2 },
      },
      nativeKernels: {
        shaderSourcesEncoding: 'deflate-raw-json',
        shaderSourcesBufferView: 2,
        kernels: {
          flowerBlue: {
            key: 'flowerBlue',
            kind: 0,
            shadingMode: 6,
            blendMode: 1,
            twoSided: true,
            castsShadow: true,
            alphaCutoff: 0.3333,
            uVec4Count: 1,
            featureFlags: 28671,
            slotFixupMask: 1,
            paramsBufferView: 3,
            paramsFloatCount: 4,
            arrayLayer: 1,
            slots: [
              { slot: 0, texKind: 0, samplerFlags: 3, fixupCode: 1, textureIndex: 1 },
              {
                slot: 1,
                texKind: 1,
                samplerFlags: 7,
                fixupCode: 0,
                textureIndex: 0,
                arrayTextureIndices: [0, 0],
              },
            ],
          },
          flowerWhite: {
            key: 'flowerWhite',
            kind: 0,
            shadingMode: 6,
            blendMode: 1,
            twoSided: true,
            castsShadow: true,
            alphaCutoff: 0.3333,
            uVec4Count: 1,
            featureFlags: 28655,
            slotFixupMask: 0,
            paramsBufferView: 3,
            paramsFloatCount: 4,
            slots: [
              {
                slot: 0,
                texKind: 0,
                samplerFlags: 0,
                textureIndex: 2,
                nearest: true,
                noMipmaps: true,
              },
            ],
          },
          grass_lod0: {
            key: 'grass_lod0',
            kind: 0,
            shadingMode: 6,
            blendMode: 1,
            twoSided: true,
            castsShadow: false,
            alphaCutoff: 0.3333,
            uVec4Count: 1,
            featureFlags: 26575,
            slotFixupMask: 0,
            paramsBufferView: 3,
            paramsFloatCount: 4,
            slots: [{ slot: 0, texKind: 0, samplerFlags: 7, textureIndex: 0 }],
          },
        },
      },
    }

    const scene = new Group()
    scene.add(flowerBlueProto, flowerWhiteProto, grassLod0, grassLod1, grassBillboard)
    mocks.parseAsync.mockResolvedValue({
      scene,
      parser: {
        json: {
          images: [{ bufferView: 4, mimeType: 'image/webp' }],
          extras: { homeGrass: extras },
        },
        getDependency: vi.fn(async (type: string, index: number) => {
          if (type === 'mesh') {
            return [flowerBlueProto, flowerWhiteProto, grassLod0, grassLod1, grassBillboard][index]
          }
          if (type === 'bufferView') {
            if (index === 0) return flowerPatchBuf
            if (index === 1) return grassPatchBuf
            if (index === 2) return compressedSources
            if (index === 3) return paramsBuf
            if (index === 4) return new Uint8Array([1, 2, 3, 4]).buffer
          }
          if (type === 'texture') {
            if (index === 0) return sliceTex
            if (index === 1) return normTex
            if (index === 2) return flattenTex
          }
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
    mocks.hasActiveRenderContext.mockReturnValue(true)

    const enabled = ref(true)
    const shadingQuality = ref<ShadingQuality>('original')
    const antialias = ref(true)
    const items = ref<readonly AppItem[]>([])
    const terrainEnabled = ref(true)
    const grassDistance = ref<HomeGrassDistancePreference>('far')
    const webgpuActive = ref(true)
    const suspended = ref(false)
    const suspendedItemIds = ref<ReadonlySet<string> | null>(null)
    const itemCatalog: Record<number, GrassFlattenItemInfo> = {
      1170000769: { size: [300, 300, 10], categoryId: 4002 }, // Carpet at terrainZ=100
    }
    const invalidate = vi.fn()

    const scope = effectScope()
    const state = scope.run(() =>
      useHomeGrass({
        enabled,
        shadingQuality,
        antialias,
        items,
        terrainEnabled,
        grassDistance,
        webgpuActive,
        suspended,
        suspendedItemIds,
        getItemInfo: (id) => itemCatalog[id] ?? null,
        invalidate,
      })
    )!
    await vi.waitFor(() => {
      expect(state.webgpuGrassPayload.value).not.toBeNull()
      expect(state.grassObject.value).not.toBeNull()
    })

    // 1. Loads even with empty items when terrainEnabled=true, skipping WebGL2 shader prep while WebGPU active.
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(mocks.prepareSceneObject).not.toHaveBeenCalled()
    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(state.grassObject.value!.visible).toBe(false)

    const initialPayload = state.webgpuGrassPayload.value!
    expect(initialPayload).not.toBeNull()
    expect(initialPayload.terrainEnabled).toBe(true)
    expect(initialPayload.terrainField?.width).toBe(fieldW)
    expect(initialPayload.terrainField?.height).toBe(fieldH)
    expect(initialPayload.terrainField?.flipY).toBe(true)
    expect(initialPayload.terrainField?.startCullCm).toBe(
      HOME_GRASS_DISTANCE_CONFIGS.far.startCullCm
    )
    expect(initialPayload.terrainField?.endCullCm).toBe(HOME_GRASS_DISTANCE_CONFIGS.far.endCullCm)
    expect(initialPayload.grassLods).toHaveLength(3)
    expect(initialPayload.grassLods.map((l) => [l.minDistCm, l.maxDistCm])).toEqual([
      [0, 4200],
      [4200, 9500],
      [9500, 22000],
    ])
    expect(initialPayload.moundBatches).toEqual([])

    // All grass LOD & flower mound geometries computed bounding boxes for _vi.bmin/_vi.bmax.
    for (const m of [flowerBlueProto, flowerWhiteProto, grassLod0, grassLod1, grassBillboard]) {
      expect(m.geometry.boundingBox).not.toBeNull()
    }

    // Dynamic nativeKernels works cleanly without 'grass_billboard'; DataArrayTexture & nearest slots match.
    expect(Object.keys(initialPayload.kernels).sort()).toEqual([
      'flowerBlue',
      'flowerWhite',
      'grass_lod0',
    ])
    const fbArrayTex = initialPayload.kernels.flowerBlue!.slots[1]!.texture
    expect(fbArrayTex).toBeInstanceOf(DataArrayTexture)
    expect(fbArrayTex!.colorSpace).toBe(SRGBColorSpace)
    expect(fbArrayTex!.wrapS).toBe(RepeatWrapping)
    expect(fbArrayTex!.wrapT).toBe(RepeatWrapping)
    expect((fbArrayTex as DataArrayTexture).image.depth).toBe(2)

    const fwFlattenTex = initialPayload.kernels.flowerWhite!.slots[0]!.texture as Texture
    expect(fwFlattenTex.colorSpace).toBe(NoColorSpace)
    expect(fwFlattenTex.wrapS).toBe(ClampToEdgeWrapping)
    expect(fwFlattenTex.minFilter).toBe(NearestFilter)
    expect(fwFlattenTex.magFilter).toBe(NearestFilter)
    expect(fwFlattenTex.generateMipmaps).toBe(false)

    const stableFieldDataRef = initialPayload.terrainField!.data

    // 1b. Switching grassDistance updates LOD/cull envelopes in O(1) without re-copying terrainField.data.
    grassDistance.value = 'ultra'
    await flushAsync()
    const ultraPayload = state.webgpuGrassPayload.value!
    expect(ultraPayload.terrainEnabled).toBe(true)
    expect(ultraPayload.terrainField!.startCullCm).toBe(42000)
    expect(ultraPayload.terrainField!.endCullCm).toBe(48000)
    expect(ultraPayload.grassLods.map((l) => [l.minDistCm, l.maxDistCm])).toEqual([
      [0, 4500],
      [4500, 10500],
      [10500, 48000],
    ])
    expect(ultraPayload.terrainField!.data).toBe(stableFieldDataRef)

    grassDistance.value = 'standard'
    await flushAsync()
    const stdPayload = state.webgpuGrassPayload.value!
    expect(stdPayload.terrainField!.startCullCm).toBe(10000)
    expect(stdPayload.terrainField!.endCullCm).toBe(12500)
    expect(stdPayload.grassLods.map((l) => [l.minDistCm, l.maxDistCm])).toEqual([
      [0, 3800],
      [3800, 8000],
      [8000, 12500],
    ])

    // 1c. grassDistance = 'off' disables terrainEnabled while keeping placed moundBatches active!
    const flowerItem = makeItem(1170000466, 500, -300, 100)
    const grassItem = makeItem(1170000467, -200, 400, 50)
    items.value = [flowerItem, grassItem]
    grassDistance.value = 'off'
    await flushAsync()

    const offGrassPayload = state.webgpuGrassPayload.value!
    expect(offGrassPayload.terrainEnabled).toBe(false)
    expect(offGrassPayload.moundBatches).toHaveLength(4)
    expect(offGrassPayload.moundBatches!.every((b) => b.visible)).toBe(true)

    // 2. Placing a flower mound + a grass mound builds native mound batches even when terrainEnabled=false.
    grassDistance.value = 'far'
    terrainEnabled.value = false
    await flushAsync()

    const withMounds = state.webgpuGrassPayload.value!
    expect(withMounds.terrainEnabled).toBe(false)
    expect(withMounds.terrainField!.data).toBe(stableFieldDataRef)
    expect(state.grassObject.value!.visible).toBe(false)
    expect(withMounds.moundBatches).toHaveLength(4) // 1 flower + 3 grass LODs

    const flowerBatch = withMounds.moundBatches!.find((b) => b.id === 'flower-mound-0')!
    const grassBatches = withMounds.moundBatches!.filter((b) =>
      b.id?.startsWith('grass-mound-lod-')
    )
    expect(flowerBatch.instanceCount).toBe(1)
    expect(flowerBatch.visible).toBe(true)
    expect(grassBatches).toHaveLength(3)
    expect(grassBatches.map((gb) => [gb.minDistCm, gb.fadeEndCm])).toEqual([
      [0, 4200],
      [4200, 9500],
      [9500, 15000],
    ])
    for (const gb of grassBatches) {
      expect(gb.instanceCount).toBe(2)
      expect(gb.visible).toBe(true)
      expect(gb.fadeStartCm).toBeLessThan(gb.fadeEndCm)
    }

    // 3. Gizmo drag on flower mound hides ONLY flower batch in O(1) without bumping version.
    const flowerVerBefore = flowerBatch.version
    const grassVerBefore = grassBatches[0]!.version
    suspendedItemIds.value = new Set([flowerItem.internalId])
    suspended.value = true
    await flushAsync()

    const suspendedPayload = state.webgpuGrassPayload.value!
    const suspendedFlower = suspendedPayload.moundBatches!.find((b) => b.id === 'flower-mound-0')!
    const activeGrass = suspendedPayload.moundBatches!.find((b) => b.id === 'grass-mound-lod-0')!
    expect(suspendedFlower.visible).toBe(false)
    expect(suspendedFlower.version).toBe(flowerVerBefore)
    expect(activeGrass.visible).toBe(true)
    expect(activeGrass.version).toBe(grassVerBefore)

    // 4. Commit moved flower mound bumps flower version and restores visible=true at new world position.
    const movedFlower: AppItem = { ...flowerItem, x: 1800, y: -900, z: 220 }
    items.value = [movedFlower, grassItem]
    suspended.value = false
    await flushAsync()

    const committedPayload = state.webgpuGrassPayload.value!
    const committedFlower = committedPayload.moundBatches!.find((b) => b.id === 'flower-mound-0')!
    expect(committedFlower.visible).toBe(true)
    expect(committedFlower.version).toBeGreaterThan(flowerVerBefore!)
    const expectedWorld = matrixTransform.buildWorldMatrixFromItem(movedFlower, true)
    const expectedPos = new Vector3(10, 20, 15).applyMatrix4(expectedWorld)
    expect(committedFlower.instances[3]).toBeCloseTo(expectedPos.x, 3)
    expect(committedFlower.instances[7]).toBeCloseTo(expectedPos.y, 3)
    expect(committedFlower.instances[11]).toBeCloseTo(expectedPos.z, 3)

    // 4b. Gizmo drag on grass mound hides ONLY grass mound batches in O(1), cancel restores without version bump.
    const grassVerAfterMove = committedPayload.moundBatches!.find(
      (b) => b.id === 'grass-mound-lod-0'
    )!.version
    const flowerVerAfterMove = committedFlower.version
    suspendedItemIds.value = new Set([grassItem.internalId])
    suspended.value = true
    await flushAsync()

    const grassSuspendedPayload = state.webgpuGrassPayload.value!
    expect(
      grassSuspendedPayload.moundBatches!.find((b) => b.id === 'flower-mound-0')!.visible
    ).toBe(true)
    for (const gb of grassSuspendedPayload.moundBatches!.filter((b) =>
      b.id?.startsWith('grass-mound-lod-')
    )) {
      expect(gb.visible).toBe(false)
      expect(gb.version).toBe(grassVerAfterMove)
    }

    suspended.value = false
    await flushAsync()
    const restoredPayload = state.webgpuGrassPayload.value!
    expect(restoredPayload.moundBatches!.find((b) => b.id === 'flower-mound-0')!.version).toBe(
      flowerVerAfterMove
    )
    expect(restoredPayload.moundBatches!.find((b) => b.id === 'grass-mound-lod-0')!.visible).toBe(
      true
    )
    expect(restoredPayload.moundBatches!.find((b) => b.id === 'grass-mound-lod-0')!.version).toBe(
      grassVerAfterMove
    )

    // 4c. Dragging a non-mound item leaves all batches visible with zero invalidations.
    const chairItem = makeItem(1170000769, 0, 0, 100)
    items.value = [movedFlower, grassItem, chairItem]
    await flushAsync()
    invalidate.mockClear()
    suspendedItemIds.value = new Set([chairItem.internalId])
    suspended.value = true
    await flushAsync()
    expect(invalidate).not.toHaveBeenCalled()
    expect(state.webgpuGrassPayload.value!.moundBatches!.every((b) => b.visible)).toBe(true)
    suspended.value = false
    await flushAsync()
    expect(invalidate).not.toHaveBeenCalled()

    // 4d. Ground carpet flattens terrainField.data alpha when terrainEnabled=true, and defers rasterization during drag.
    terrainEnabled.value = true
    await flushAsync()
    const flattenedData = state.webgpuGrassPayload.value!.terrainField!.data
    expect(flattenedData).not.toBe(stableFieldDataRef)
    // Center cell (ix=1, iy=1) at (-100, 0) lies inside 300x300 carpet centered at (0,0) -> A = 0.
    expect(flattenedData[(1 * fieldW + 1) * 4 + 3]).toBe(0)

    // Mid-drag item move must NOT re-rasterize terrainField.data until drag ends.
    suspended.value = true
    items.value = [movedFlower, grassItem, makeItem(1170000769, 10000, 10000, 100)]
    await flushAsync()
    expect(state.webgpuGrassPayload.value!.terrainField!.data).toBe(flattenedData)

    // Drag commit re-rasterizes and restores full baseTerrainData (no ground item in bounds).
    suspended.value = false
    await flushAsync()
    expect(state.webgpuGrassPayload.value!.terrainField!.data).toBe(stableFieldDataRef)

    // 5. Switching webgpuActive=false reveals legacy WebGL2 flower mounds cleanly.
    webgpuActive.value = false
    await flushAsync()
    expect(state.grassObject.value!.visible).toBe(true)

    // 6. Entering economy keeps explicit grass active; disabling grass clears webgpuGrassPayload to null.
    shadingQuality.value = 'economy'
    await flushAsync()
    expect(state.webgpuGrassPayload.value).not.toBeNull()

    enabled.value = false
    await flushAsync()
    expect(state.webgpuGrassPayload.value).toBeNull()
    expect(state.grassObject.value).toBeNull()

    scope.stop()
  })

  it('culls interior mound tufts and presses down perimeter tufts under overlapping neighbor furniture even when terrainEnabled is false', async () => {
    const flowerBlueProto = makePrototypeMesh('flowerBlue', { materialName: 'FlowerBlue_58' })
    const grassLod0 = makePrototypeMesh('grass_lod0', { materialName: 'Grass0' })
    const pondPatchBuf = packMoundRecordsV2([
      // Tuft 0: at local (0, 0, 0) -> world (0, 0, 100) -> inside carpet [200x200] -> culled (flatten < 0.18).
      { x: 0, y: 0, z: 0, quat: new Quaternion(), scaleXYByte: 109, scaleZByte: 109, kindIndex: 0 },
      // Tuft 1: at local (120, 0, 0) -> world (120, 0, 100) -> 20cm outside hx=100 -> perimeter press-down.
      {
        x: 120,
        y: 0,
        z: 0,
        quat: new Quaternion(),
        scaleXYByte: 109,
        scaleZByte: 109,
        kindIndex: 0,
      },
      // Tuft 2: at local (500, 0, 0) -> world (500, 0, 100) -> far outside -> untouched full height.
      {
        x: 500,
        y: 0,
        z: 0,
        quat: new Quaternion(),
        scaleXYByte: 109,
        scaleZByte: 109,
        kindIndex: 0,
      },
    ])
    const compressedSources = new Uint8Array(
      deflateRawSync(
        Buffer.from(JSON.stringify({ grass_lod0: { wgsl: 'fn _k(_i: _I) -> _O {}' } }), 'utf8')
      )
    )
    const paramsBuf = new Float32Array([1, 2, 3, 4]).buffer
    const tex = new Texture()
    const extras: HomeGrassExtras = {
      version: 2,
      prototypes: [{ kind: 'flowerBlue', meshIndex: 0, fadeStartCm: 12000, fadeEndCm: 16000 }],
      grassPrototypes: [
        {
          kind: 'grass',
          lod: 0,
          meshIndex: 1,
          minDistCm: 0,
          maxDistCm: 4200,
          kernelKey: 'grass_lod0',
        },
      ],
      moundPatches: {},
      grassMoundPatches: {
        '1170000551': { bufferView: 0, count: 3 },
      },
      nativeKernels: {
        shaderSourcesEncoding: 'deflate-raw-json',
        shaderSourcesBufferView: 1,
        kernels: {
          grass_lod0: {
            key: 'grass_lod0',
            kind: 0,
            shadingMode: 6,
            blendMode: 1,
            twoSided: true,
            castsShadow: false,
            alphaCutoff: 0.3333,
            uVec4Count: 1,
            featureFlags: 0,
            slotFixupMask: 0,
            paramsBufferView: 2,
            paramsFloatCount: 4,
            slots: [{ slot: 0, texKind: 0, samplerFlags: 7, textureIndex: 0 }],
          },
        },
      },
    }

    const scene = new Group()
    scene.add(flowerBlueProto, grassLod0)
    mocks.parseAsync.mockResolvedValue({
      scene,
      parser: {
        json: { extras: { homeGrass: extras } },
        getDependency: vi.fn(async (type: string, index: number) => {
          if (type === 'mesh') return index === 0 ? flowerBlueProto : grassLod0
          if (type === 'bufferView') {
            if (index === 0) return pondPatchBuf
            if (index === 1) return compressedSources
            if (index === 2) return paramsBuf
          }
          if (type === 'texture') return tex
          throw new Error(`Unexpected ${type}:${index}`)
        }),
      },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) }))
    )

    const catalog: Record<number, GrassFlattenItemInfo> = {
      1170000551: { size: [4753.6, 4438.2, 119.7], categoryId: 6005 }, // Pond mound itself
      1170000900: { size: [200, 200, 20], categoryId: 4002 }, // Pool/carpet placed on pond bank
    }
    const pondItem = makeItem(1170000551, 0, 0, 100)
    const carpetItem = makeItem(1170000900, 0, 0, 100)

    const enabled = ref(true)
    const shadingQuality = ref<ShadingQuality>('original')
    const antialias = ref(true)
    const items = ref<readonly AppItem[]>([pondItem])
    const terrainEnabled = ref(false)
    const webgpuActive = ref(true)
    const invalidate = vi.fn()

    const scope = effectScope()
    const state = scope.run(() =>
      useHomeGrass({
        enabled,
        shadingQuality,
        antialias,
        items,
        terrainEnabled,
        webgpuActive,
        getItemInfo: (id) => catalog[id] ?? null,
        invalidate,
      })
    )!
    await vi.waitFor(() => {
      expect(state.webgpuGrassPayload.value).not.toBeNull()
    })

    // 1. Pond mound alone must NEVER self-cull: all 3 tufts survive at full height.
    const aloneBatch = state.webgpuGrassPayload.value!.moundBatches![0]!
    expect(aloneBatch.instanceCount).toBe(3)
    const fullZ = aloneBatch.instances[10]! // col2.z of tuft 0

    // 2. Placing an overlapping carpet on the pond bank (while terrainEnabled=false!) culls interior
    //    tuft 0, presses down perimeter tuft 1's local Z scale, and leaves distant tuft 2 untouched.
    items.value = [pondItem, carpetItem]
    await flushAsync()

    const flattenedBatch = state.webgpuGrassPayload.value!.moundBatches![0]!
    expect(state.webgpuGrassPayload.value!.terrainEnabled).toBe(false)
    expect(flattenedBatch.instanceCount).toBe(2)
    // Surviving index 0 is former tuft 1 at x=120 with pressed-down Z scale in (0.25, 1.0) * fullZ.
    expect(flattenedBatch.instances[3]).toBeCloseTo(120, 3)
    const pressedZ = flattenedBatch.instances[10]!
    expect(pressedZ).toBeGreaterThan(fullZ * 0.25)
    expect(pressedZ).toBeLessThan(fullZ * 0.99)
    // Surviving index 1 is former tuft 2 at x=500 with untouched fullZ.
    expect(flattenedBatch.instances[12 + 3]).toBeCloseTo(500, 3)
    expect(flattenedBatch.instances[12 + 10]).toBeCloseTo(fullZ, 5)

    scope.stop()
  })

  it('caches per-gameId grass flatten info and invalidates cleanly on clear()', () => {
    const resolver = vi.fn((gameId: number): GrassFlattenItemInfo | null =>
      gameId === 100 ? { size: [120, 80, 50], categoryId: 4001 } : null
    )
    const cache = createGrassItemInfoCache(resolver)

    expect(cache.get(100)).toEqual({ size: [120, 80, 50], categoryId: 4001 })
    expect(cache.get(100)).toEqual({ size: [120, 80, 50], categoryId: 4001 })
    expect(cache.get(999)).toBeNull()
    expect(cache.get(999)).toBeNull()
    expect(resolver).toHaveBeenCalledTimes(2)
    expect(cache.size).toBe(2)

    cache.clear()
    expect(cache.size).toBe(0)
    expect(cache.get(100)).toEqual({ size: [120, 80, 50], categoryId: 4001 })
    expect(resolver).toHaveBeenCalledTimes(3)
  })

  it('toggles terrainEnabled true -> false -> true (Top View) without refetching GLB and loads cleanly when cold-starting in Top View', async () => {
    const flowerBlueProto = makePrototypeMesh('FlowerBlue_58')
    const grassLod0 = makePrototypeMesh('GrassLOD0')
    const compressedSources = new Uint8Array(
      deflateRawSync(
        Buffer.from(JSON.stringify({ grass_lod0: { wgsl: 'fn _k(_i: _I) -> _O {}' } }), 'utf8')
      )
    )
    const paramsBuf = new Float32Array([1, 2, 3, 4]).buffer
    const tex = new Texture()
    const terrainBytes = new Uint8Array(4 * 4 * 4)
    terrainBytes.fill(255)
    const extras: HomeGrassExtras = {
      version: 2,
      prototypes: [{ kind: 'flowerBlue', meshIndex: 0, fadeStartCm: 12000, fadeEndCm: 16000 }],
      grassPrototypes: [
        {
          kind: 'grass',
          lod: 0,
          meshIndex: 1,
          minDistCm: 0,
          maxDistCm: 4200,
          kernelKey: 'grass_lod0',
        },
      ],
      moundPatches: {},
      grassMoundPatches: {},
      terrainField: {
        width: 4,
        height: 4,
        originUE: [0, 0, 0],
        extentUE: [400, 400, 1000],
        heightOffset: 32768,
        cachedPosZ: 0,
        cellStepCm: 50,
        placementJitter: 1,
        scaleMin: 0.8,
        scaleMax: 1.2,
        scaleZMin: 0.8,
        scaleZMax: 1.2,
        startCullCm: 18000,
        endCullCm: 22000,
        imageIndex: 0,
      },
      nativeKernels: {
        shaderSourcesEncoding: 'deflate-raw-json',
        shaderSourcesBufferView: 1,
        kernels: {
          grass_lod0: {
            key: 'grass_lod0',
            kind: 0,
            shadingMode: 6,
            blendMode: 1,
            twoSided: true,
            castsShadow: false,
            alphaCutoff: 0.3333,
            uVec4Count: 1,
            featureFlags: 0,
            slotFixupMask: 0,
            paramsBufferView: 2,
            paramsFloatCount: 4,
            slots: [{ slot: 0, texKind: 0, samplerFlags: 7, textureIndex: 0 }],
          },
        },
      },
    }

    const mockImageData = { width: 4, height: 4, data: new Uint8ClampedArray(terrainBytes) }
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext() {
          return {
            imageSmoothingEnabled: false,
            globalCompositeOperation: 'copy',
            drawImage: vi.fn(),
            getImageData: () => mockImageData,
          }
        }
      }
    )

    const scene = new Group()
    scene.add(flowerBlueProto, grassLod0)
    mocks.parseAsync.mockResolvedValue({
      scene,
      parser: {
        json: {
          extras: { homeGrass: extras },
          images: [{ bufferView: 3, mimeType: 'image/webp' }],
        },
        getDependency: vi.fn(async (type: string, index: number) => {
          if (type === 'mesh') return index === 0 ? flowerBlueProto : grassLod0
          if (type === 'bufferView') {
            if (index === 1) return compressedSources
            if (index === 2) return paramsBuf
            if (index === 3) return terrainBytes.buffer
          }
          if (type === 'texture') return tex
          throw new Error(`Unexpected ${type}:${index}`)
        }),
      },
    })
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => new ArrayBuffer(8),
    }))
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ width: 4, height: 4, close: vi.fn() }))
    )

    // Case 1: Cold start in Top View (terrainEnabled=false, 0 items) -> does not fetch until Perspective.
    const enabled = ref(true)
    const shadingQuality = ref<ShadingQuality>('original')
    const antialias = ref(true)
    const items = ref<readonly AppItem[]>([])
    const terrainEnabled = ref(false)
    const webgpuActive = ref(true)
    const invalidate = vi.fn()

    const scope = effectScope()
    const state = scope.run(() =>
      useHomeGrass({
        enabled,
        shadingQuality,
        antialias,
        items,
        terrainEnabled,
        webgpuActive,
        invalidate,
      })
    )!

    await flushAsync()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(state.webgpuGrassPayload.value).toBeNull()

    // Switch Top -> Perspective: shouldLoad flips true and fetches once.
    terrainEnabled.value = true
    await vi.waitFor(() => {
      expect(state.webgpuGrassPayload.value?.terrainEnabled).toBe(true)
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const initialTerrainDataRef = state.webgpuGrassPayload.value!.terrainField!.data

    // Switch Perspective -> Top: hides ground grass without refetching or discarding flatten buffer.
    terrainEnabled.value = false
    await nextTick()
    expect(state.webgpuGrassPayload.value?.terrainEnabled).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Switch Top -> Perspective: restores ground grass immediately reusing same terrain data buffer.
    terrainEnabled.value = true
    await nextTick()
    expect(state.webgpuGrassPayload.value?.terrainEnabled).toBe(true)
    expect(state.webgpuGrassPayload.value!.terrainField!.data).toBe(initialTerrainDataRef)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Non-geometry edit (lamp state / ColorMap change) does not rebuild grass or re-invalidate.
    const itemA = makeAppItem({
      internalId: 'lamp-grass',
      gameId: 100,
      x: 0,
      y: 0,
      z: 0,
      extra: { Scale: { X: 1, Y: 1, Z: 1 }, AttachID: 0, state: 0, ColorMap: { '1': 11 } },
    })
    items.value = [itemA]
    await nextTick()
    const payloadAfterGeo = state.webgpuGrassPayload.value
    invalidate.mockClear()

    items.value = [
      {
        ...itemA,
        extra: { ...itemA.extra, state: 1, ColorMap: { '1': 12 } },
      },
    ]
    await nextTick()
    expect(state.webgpuGrassPayload.value).toBe(payloadAfterGeo)
    expect(invalidate).not.toHaveBeenCalled()

    scope.stop()
  })

  function setupNativeTerrainGrassFixture(
    options: {
      fieldSize?: number
      extentXY?: number
      cellStepCm?: number
      withFlowerMound?: boolean
      withGrassMound?: boolean
      withFlowerMap?: boolean
      onMipCanvasDraw?: (...args: unknown[]) => void
    } = {}
  ) {
    const fieldW = options.fieldSize ?? 8
    const fieldH = options.fieldSize ?? 8
    const extentXY = options.extentXY ?? 400
    const cellStepCm = options.cellStepCm ?? 50

    const flowerProto = makePrototypeMesh('flowerBlue', { materialName: 'FlowerBlue_58' })
    if (options.withFlowerMap) {
      const flowerMap = new Texture()
      flowerMap.image = { width: 8, height: 8 }
      ;(flowerProto.material as MeshStandardMaterial).map = flowerMap
    }

    const grassLod0 = makePrototypeMesh('grass_lod0', { materialName: 'Grass0' })
    const shaderSources: Record<string, { wgsl: string }> = {
      grass_lod0: { wgsl: 'fn _k(_i: _I) -> _O {}' },
    }
    if (options.withFlowerMound) {
      shaderSources.flowerBlue = { wgsl: 'fn _k(_i: _I) -> _O {}' }
    }
    const compressedSources = new Uint8Array(
      deflateRawSync(Buffer.from(JSON.stringify(shaderSources), 'utf8'))
    )
    const paramsBuf = new Float32Array([1, 2, 3, 4]).buffer
    const tex = new Texture()
    const flowerPatchBuf = options.withFlowerMound
      ? packMoundRecordsV2([
          {
            x: 0,
            y: 0,
            z: 10,
            quat: new Quaternion(),
            scaleXYByte: 109,
            scaleZByte: 109,
            kindIndex: 0,
          },
        ])
      : null
    const grassPatchBuf = options.withGrassMound
      ? packMoundRecordsV2([
          {
            x: 0,
            y: 0,
            z: 12,
            quat: new Quaternion(),
            scaleXYByte: 109,
            scaleZByte: 109,
            kindIndex: 0,
          },
        ])
      : null

    const terrainBytes = new Uint8Array(fieldW * fieldH * 4)
    for (let i = 0; i < fieldW * fieldH; i++) {
      // Terrain at Z = 0 across all cells.
      terrainBytes[i * 4] = 0x80
      terrainBytes[i * 4 + 1] = 0x00
      terrainBytes[i * 4 + 2] = 255
      terrainBytes[i * 4 + 3] = 255
    }

    const kernels: HomeGrassExtras['nativeKernels'] = {
      shaderSourcesEncoding: 'deflate-raw-json',
      shaderSourcesBufferView: 1,
      kernels: {
        ...(options.withFlowerMound
          ? {
              flowerBlue: {
                key: 'flowerBlue',
                kind: 1 as const,
                shadingMode: 6,
                blendMode: 1 as const,
                twoSided: true,
                castsShadow: false,
                alphaCutoff: 0.3333,
                uVec4Count: 1,
                featureFlags: 0,
                slotFixupMask: 0,
                paramsBufferView: 2,
                paramsFloatCount: 4,
                slots: [{ slot: 0, texKind: 0 as const, samplerFlags: 7, textureIndex: 0 }],
              },
            }
          : {}),
        grass_lod0: {
          key: 'grass_lod0',
          kind: 0,
          shadingMode: 6,
          blendMode: 1,
          twoSided: true,
          castsShadow: false,
          alphaCutoff: 0.3333,
          uVec4Count: 1,
          featureFlags: 0,
          slotFixupMask: 0,
          paramsBufferView: 2,
          paramsFloatCount: 4,
          slots: [{ slot: 0, texKind: 0, samplerFlags: 7, textureIndex: 0 }],
        },
      },
    }

    const extras: HomeGrassExtras = {
      version: 2,
      prototypes: [
        {
          kind: 'flowerBlue',
          ...(options.withFlowerMound ? { kernelKey: 'flowerBlue' } : {}),
          meshIndex: 0,
          fadeStartCm: 12000,
          fadeEndCm: 16000,
        },
      ],
      grassPrototypes: [
        {
          kind: 'grass',
          lod: 0,
          meshIndex: 1,
          minDistCm: 0,
          maxDistCm: 4200,
          kernelKey: 'grass_lod0',
        },
      ],
      moundPatches: options.withFlowerMound ? { '2001': { bufferView: 4, count: 1 } } : {},
      grassMoundPatches: options.withGrassMound ? { '2002': { bufferView: 5, count: 1 } } : {},
      terrainField: {
        width: fieldW,
        height: fieldH,
        originUE: [0, 0, 0],
        extentUE: [extentXY, extentXY, 1000],
        heightOffset: 32768,
        cachedPosZ: 0,
        cellStepCm,
        placementJitter: 1,
        scaleMin: 0.8,
        scaleMax: 1.2,
        scaleZMin: 0.8,
        scaleZMax: 1.2,
        startCullCm: 18000,
        endCullCm: 22000,
        imageIndex: 0,
      },
      nativeKernels: kernels,
    }

    const mockTerrainImageData = {
      width: fieldW,
      height: fieldH,
      data: new Uint8ClampedArray(terrainBytes),
    }
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        width: number
        height: number
        constructor(w: number, h: number) {
          this.width = w
          this.height = h
        }
        getContext() {
          return {
            imageSmoothingEnabled: false,
            globalCompositeOperation: 'copy',
            drawImage: (...args: unknown[]) => {
              if (this.width === 8 && this.height === 8) options.onMipCanvasDraw?.(...args)
            },
            getImageData: () =>
              this.width === fieldW && this.height === fieldH
                ? mockTerrainImageData
                : {
                    width: this.width,
                    height: this.height,
                    data: new Uint8ClampedArray(this.width * this.height * 4).fill(255),
                  },
          }
        }
      }
    )
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({
        width: fieldW,
        height: fieldH,
        data: terrainBytes,
        close: vi.fn(),
      }))
    )

    const scene = new Group()
    scene.add(flowerProto, grassLod0)
    mocks.parseAsync.mockResolvedValue({
      scene,
      parser: {
        json: {
          extras: { homeGrass: extras },
          images: [{ bufferView: 3, mimeType: 'image/webp' }],
        },
        getDependency: vi.fn(async (type: string, index: number) => {
          if (type === 'mesh') return index === 0 ? flowerProto : grassLod0
          if (type === 'bufferView') {
            if (index === 1) return compressedSources
            if (index === 2) return paramsBuf
            if (index === 3) return terrainBytes.buffer
            if (index === 4 && flowerPatchBuf) return flowerPatchBuf
            if (index === 5 && grassPatchBuf) return grassPatchBuf
          }
          if (type === 'texture') return tex
          throw new Error(`Unexpected ${type}:${index}`)
        }),
      },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => new ArrayBuffer(8),
      }))
    )
  }

  it('re-rasterizes terrain flatten mask when compensationSizes arrive via itemInfoRevision', async () => {
    setupNativeTerrainGrassFixture()

    // Use a scale-compensated furniture ID scaled asymmetrically so changing compensationSizes shifts its OBB.
    let compSizeX = 100
    const itemInfoRevision = ref(0)
    const items = ref<readonly AppItem[]>([
      makeAppItem({
        internalId: 'scaled-mound',
        gameId: SCALE_RENDER_COMPENSATION_X_GAME_IDS[0],
        x: 0,
        y: 0,
        z: 0,
        extra: { Scale: { X: 2, Y: 1, Z: 1 }, AttachID: 0 },
      }),
    ])
    const invalidate = vi.fn()

    const scope = effectScope()
    const state = scope.run(() =>
      useHomeGrass({
        enabled: ref(true),
        shadingQuality: ref<ShadingQuality>('original'),
        antialias: ref(true),
        items,
        terrainEnabled: ref(true),
        webgpuActive: ref(true),
        itemInfoRevision,
        getItemInfo: () => ({
          size: [100, 100, 60],
          compensationSizes: { sizeX: compSizeX, sizeY: 100 },
        }),
        invalidate,
      })
    )!

    await vi.waitFor(() => {
      expect(state.webgpuGrassPayload.value?.terrainField?.data).toBeDefined()
    })
    const beforeMask = new Uint8Array(state.webgpuGrassPayload.value!.terrainField!.data)

    // Async model bounds arrive with wider compensationSizes.sizeX -> shifts OBB -> must re-rasterize.
    compSizeX = 360
    itemInfoRevision.value++
    await nextTick()
    const afterMask = state.webgpuGrassPayload.value!.terrainField!.data
    expect(Array.from(afterMask)).not.toEqual(Array.from(beforeMask))

    scope.stop()
  })

  it('ignores suspendedItemIds changes while not dragging and skips terrain flatten rasterization when moving a floating non-mound item', async () => {
    setupNativeTerrainGrassFixture()

    const groundChair = makeAppItem({ internalId: 'ground-chair', gameId: 1001, x: 0, y: 0, z: 0 })
    const floatingChair = makeAppItem({
      internalId: 'floating-chair',
      gameId: 1001,
      x: 50,
      y: 0,
      z: 500,
    })
    const items = ref<readonly AppItem[]>([groundChair, floatingChair])
    const suspended = ref(false)
    const suspendedItemIds = ref<ReadonlySet<string> | null>(new Set())
    const getItemInfo = vi.fn(() => ({ size: [100, 100, 80] as [number, number, number] }))
    const invalidate = vi.fn()

    const scope = effectScope()
    const state = scope.run(() =>
      useHomeGrass({
        enabled: ref(true),
        shadingQuality: ref<ShadingQuality>('original'),
        antialias: ref(true),
        items,
        terrainEnabled: ref(true),
        webgpuActive: ref(true),
        suspended,
        suspendedItemIds,
        getItemInfo,
        invalidate,
      })
    )!

    await vi.waitFor(() => {
      expect(state.webgpuGrassPayload.value?.terrainField?.data).toBeDefined()
    })
    const initialPayload = state.webgpuGrassPayload.value
    const initialMask = initialPayload!.terrainField!.data
    const shared = await acquireSharedHomeGrassAsset()
    try {
      const empty = buildOffscreenGrassPayload(shared!, [], getItemInfo, 'far')
      expect(empty.terrainEnabled).toBe(true)
      expect(empty.terrainField!.data).not.toEqual(initialMask)
      const occupied = buildOffscreenGrassPayload(shared!, items.value, getItemInfo, 'far')
      expect(occupied.terrainField!.data).toEqual(initialMask)
      expect(state.webgpuGrassPayload.value!.terrainField!.data).toBe(initialMask)
    } finally {
      releaseSharedHomeGrassAsset()
    }
    invalidate.mockClear()
    getItemInfo.mockClear()

    // 1. Changing suspendedItemIds while suspended=false must do zero work.
    suspendedItemIds.value = new Set(['floating-chair'])
    await nextTick()
    expect(invalidate).not.toHaveBeenCalled()
    expect(getItemInfo).not.toHaveBeenCalled()
    expect(state.webgpuGrassPayload.value).toBe(initialPayload)

    // 2. Moving the floating chair well above terrain Z band skips full flatten rasterization & payload rebuild.
    items.value = [groundChair, { ...floatingChair, x: 180, z: 600 }]
    await nextTick()
    expect(invalidate).not.toHaveBeenCalled()
    expect(state.webgpuGrassPayload.value).toBe(initialPayload)
    expect(state.webgpuGrassPayload.value!.terrainField!.data).toBe(initialMask)

    // 3. Moving the ground chair DOES touch the terrain flatten band and re-rasterizes.
    items.value = [
      { ...groundChair, x: 200 },
      { ...floatingChair, x: 180, z: 600 },
    ]
    await nextTick()
    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(state.webgpuGrassPayload.value!.terrainField!.data).not.toBe(initialMask)

    scope.stop()
  })

  it('applies incremental dirty-rect terrain flatten and per-mound updates on >256-item schemes without hiding mounds or building legacy WebGL2 slots under WebGPU', async () => {
    const mipCanvasDrawSpy = vi.fn()
    setupNativeTerrainGrassFixture({
      fieldSize: 16,
      extentXY: 800,
      cellStepCm: 100,
      withFlowerMound: true,
      withFlowerMap: true,
      onMipCanvasDraw: mipCanvasDrawSpy,
    })

    // Build a >256-item scheme: 2 flower mounds + 1 movable ground chair + 280 distant static items.
    const moundA = makeAppItem({ internalId: 'mound-a', gameId: 2001, x: -300, y: 0, z: 0 })
    const moundB = makeAppItem({ internalId: 'mound-b', gameId: 2001, x: 400, y: 0, z: 0 })
    const groundChair = makeAppItem({ internalId: 'chair-0', gameId: 1001, x: 0, y: 0, z: 0 })
    const filler: AppItem[] = []
    for (let i = 0; i < 280; i++) {
      filler.push(
        makeAppItem({
          internalId: `filler-${i}`,
          gameId: 1002,
          x: 5000 + i * 20,
          y: 5000,
          z: 500,
        })
      )
    }

    const items = ref<readonly AppItem[]>([moundA, moundB, groundChair, ...filler])
    const webgpuActive = ref(true)
    const getItemInfo = vi.fn((gameId: number) => ({
      size: (gameId === 2001 ? [120, 120, 60] : [160, 160, 80]) as [number, number, number],
    }))
    const invalidate = vi.fn()

    const scope = effectScope()
    const state = scope.run(() =>
      useHomeGrass({
        enabled: ref(true),
        shadingQuality: ref<ShadingQuality>('original'),
        antialias: ref(true),
        items,
        terrainEnabled: ref(true),
        webgpuActive,
        getItemInfo,
        invalidate,
      })
    )!

    await vi.waitFor(() => {
      expect(state.webgpuGrassPayload.value?.terrainField?.data).toBeDefined()
    })

    // Under WebGPU, legacy WebGL2 moundSlots and CPU coverage-preserving mip chains are NOT built.
    expect(mipCanvasDrawSpy).not.toHaveBeenCalled()
    expect(state.grassObject.value!.children).toHaveLength(0)
    expect(state.webgpuGrassPayload.value!.moundBatches![0]!.instanceCount).toBe(2)
    expect(state.webgpuGrassPayload.value!.moundBatches![0]!.visible).toBe(true)

    const initialVersion = state.webgpuGrassPayload.value!.terrainField!.version ?? 0
    const initialData = state.webgpuGrassPayload.value!.terrainField!.data
    getItemInfo.mockClear()
    invalidate.mockClear()

    // Move chair directly onto moundA (-300, 0, 0): incremental path updates ONLY dirty cells + moundA
    // synchronously in <1ms without deferring/hiding untouched mounds or scanning all 283 items.
    const movedChair = { ...groundChair, x: -300, y: 0, z: 0 }
    items.value = [moundA, moundB, movedChair, ...filler]
    await nextTick()

    const updatedPayload = state.webgpuGrassPayload.value!
    expect(updatedPayload.terrainField!.version).toBeGreaterThan(initialVersion)
    expect(updatedPayload.terrainField!.data).not.toBe(initialData)
    // MoundA's tuft is culled by movedChair while moundB's tuft stays visible (never suspended/hidden!).
    expect(updatedPayload.moundBatches![0]!.visible).toBe(true)
    expect(updatedPayload.moundBatches![0]!.instanceCount).toBe(1)
    // Incremental update queried getItemInfo only for the moved chair + dirty moundA, not all 280 filler items.
    expect(getItemInfo.mock.calls.length).toBeLessThan(10)

    // Switching to WebGL2 lazily constructs legacy moundSlots and reveals them.
    webgpuActive.value = false
    await nextTick()
    expect(state.grassObject.value!.visible).toBe(true)
    expect(state.grassObject.value!.children.length).toBeGreaterThan(0)

    scope.stop()
  })

  it('keeps flower mounds visible without blinking and coalesces rapid itemInfoRevision bursts during progressive model loading', async () => {
    setupNativeTerrainGrassFixture({
      fieldSize: 16,
      extentXY: 800,
      cellStepCm: 100,
      withFlowerMound: true,
    })

    const moundA = makeAppItem({ internalId: 'mound-a', gameId: 2001, x: -300, y: 0, z: 0 })
    const moundB = makeAppItem({ internalId: 'mound-b', gameId: 2001, x: 400, y: 0, z: 0 })
    const nearChair = makeAppItem({
      internalId: 'chair-0',
      gameId: SCALE_RENDER_COMPENSATION_X_GAME_IDS[0],
      x: 0,
      y: 0,
      z: 0,
      extra: { Scale: { X: 2, Y: 1, Z: 1 }, AttachID: 0 },
    })
    const filler: AppItem[] = []
    for (let i = 0; i < 280; i++) {
      filler.push(
        makeAppItem({
          internalId: `filler-${i}`,
          gameId: 1002,
          x: 5000 + i * 20,
          y: 5000,
          z: 500,
        })
      )
    }

    let compSizeX = 100
    const itemInfoRevision = ref(0)
    const items = ref<readonly AppItem[]>([moundA, moundB, nearChair, ...filler])
    const getItemInfo = vi.fn((gameId: number) => ({
      size: (gameId === 2001 ? [120, 120, 60] : [160, 160, 80]) as [number, number, number],
      ...(gameId === SCALE_RENDER_COMPENSATION_X_GAME_IDS[0]
        ? { compensationSizes: { sizeX: compSizeX, sizeY: 160 } }
        : {}),
    }))
    const invalidate = vi.fn()

    const scope = effectScope()
    const state = scope.run(() =>
      useHomeGrass({
        enabled: ref(true),
        shadingQuality: ref<ShadingQuality>('original'),
        antialias: ref(true),
        items,
        terrainEnabled: ref(true),
        webgpuActive: ref(true),
        itemInfoRevision,
        getItemInfo,
        invalidate,
      })
    )!

    await vi.waitFor(() => {
      expect(state.webgpuGrassPayload.value?.moundBatches?.[0]?.visible).toBe(true)
    })
    expect(state.webgpuGrassPayload.value!.moundBatches![0]!.instanceCount).toBe(2)

    vi.useFakeTimers()
    try {
      getItemInfo.mockClear()
      invalidate.mockClear()

      // Simulate 5 progressive model chunks arriving every 50ms: mounds must NEVER flip visible=false,
      // and rapid bursts must coalesce instead of rebuilding all items on each chunk.
      for (let chunk = 1; chunk <= 5; chunk++) {
        compSizeX = 100 + chunk * 60
        itemInfoRevision.value++
        await nextTick()
        expect(state.webgpuGrassPayload.value!.moundBatches![0]!.visible).toBe(true)
        expect(invalidate).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(50)
      }
      expect(getItemInfo).not.toHaveBeenCalled()

      // Once the progressive burst settles (>180ms), one coalesced rebuild swaps the updated buffers cleanly.
      await vi.advanceTimersByTimeAsync(200)
      expect(state.webgpuGrassPayload.value!.moundBatches![0]!.visible).toBe(true)
      expect(invalidate).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
      scope.stop()
    }
  })

  it('shares a single home-grass.glb fetch between foreground useHomeGrass and acquireSharedHomeGrassAsset and builds flattened offscreen mound payloads', async () => {
    setupNativeTerrainGrassFixture({
      fieldSize: 16,
      extentXY: 800,
      cellStepCm: 100,
      withFlowerMound: true,
      withGrassMound: true,
    })

    const fetchSpy = vi.mocked(globalThis.fetch)
    const moundA = makeAppItem({ internalId: 'mound-a', gameId: 2001, x: -300, y: 0, z: 0 })
    const moundB = makeAppItem({ internalId: 'mound-b', gameId: 2001, x: 400, y: 0, z: 0 })
    const grassMound = makeAppItem({
      internalId: 'grass-mound-1',
      gameId: 2002,
      x: 0,
      y: 400,
      z: 0,
    })
    const coveringChair = makeAppItem({
      internalId: 'chair-cover',
      gameId: 1001,
      x: -300,
      y: 0,
      z: 0,
    })

    // Verify buildGrassItemWorldMatrixInto matches buildGrassItemWorldMatrix bit-for-bit.
    const scratch = new Matrix4()
    const info: GrassFlattenItemInfo = { size: [120, 120, 60] }
    const expectedMat = buildGrassItemWorldMatrix(moundA, true, info)
    expect(buildGrassItemWorldMatrixInto(moundA, scratch, true, info)).toBe(scratch)
    expect(Array.from(scratch.elements)).toEqual(Array.from(expectedMat.elements))

    const items = ref<readonly AppItem[]>([moundA, moundB])
    const scope = effectScope()
    const fg = scope.run(() =>
      useHomeGrass({
        enabled: ref(true),
        shadingQuality: ref<ShadingQuality>('original'),
        antialias: ref(true),
        items,
        terrainEnabled: ref(true),
        webgpuActive: ref(true),
        invalidate: vi.fn(),
      })
    )!

    try {
      await vi.waitFor(() => {
        expect(fg.webgpuGrassPayload.value?.moundBatches?.[0]?.instanceCount).toBe(2)
      })
      expect(fetchSpy).toHaveBeenCalledTimes(1)

      // Acquiring the shared asset reuses the exact same parsed GLB without a second fetch.
      const shared = await acquireSharedHomeGrassAsset()
      expect(shared).not.toBeNull()
      expect(shared!.hasMoundPatches).toBe(true)
      expect(shared!.kernels).toBe(fg.webgpuGrassPayload.value!.kernels)
      expect(fetchSpy).toHaveBeenCalledTimes(1)

      // Build offscreen mound-only payload for another scheme where coveringChair overlaps moundA.
      const offscreenPayload = buildOffscreenSchemeMoundPayload(
        shared!,
        [moundA, moundB, grassMound, coveringChair],
        (gameId) => ({
          size: (gameId === 2001 || gameId === 2002 ? [120, 120, 60] : [160, 160, 80]) as [
            number,
            number,
            number,
          ],
        })
      )
      expect(offscreenPayload.terrainEnabled).toBe(false)
      expect(offscreenPayload.terrainField).toBeNull()
      expect(offscreenPayload.grassLods).toEqual([])
      expect(offscreenPayload.kernels).toBe(shared!.kernels)
      expect(offscreenPayload.moundBatches).toHaveLength(2)

      const flowerBatch = offscreenPayload.moundBatches!.find((b) => b.id === 'flower-mound-0')
      const grassBatch = offscreenPayload.moundBatches!.find((b) => b.id === 'grass-mound-lod-0')
      expect(flowerBatch?.geometry).toBe(fg.webgpuGrassPayload.value!.moundBatches![0]!.geometry)
      // moundA's tuft is culled by coveringChair; moundB's tuft remains visible.
      expect(flowerBatch?.instanceCount).toBe(1)
      expect(flowerBatch?.visible).toBe(true)
      // Grass mound batch uses the shared grass LOD geometry and stays visible.
      expect(grassBatch?.geometry).toBe(fg.webgpuGrassPayload.value!.grassLods[0]!.geometry)
      expect(grassBatch?.instanceCount).toBe(1)
      expect(grassBatch?.visible).toBe(true)
    } finally {
      scope.stop()
      releaseSharedHomeGrassAsset()
    }
  })

  it('switches home-grass tier on materialProfile change, falls back on 404, closes old ImageBitmaps, and keys shared leases by profile', async () => {
    class MockImageBitmap {
      close = vi.fn()
    }
    vi.stubGlobal('ImageBitmap', MockImageBitmap)

    const bitmapsByTier: MockImageBitmap[] = []
    const buildFixtureForCall = () => {
      const bitmap = new MockImageBitmap()
      bitmapsByTier.push(bitmap)
      setupNativeTerrainGrassFixture({
        fieldSize: 8,
        extentXY: 400,
        cellStepCm: 50,
        withFlowerMound: true,
      })
      // Attach ImageBitmap to the prototype flower texture returned by parseAsync so disposal closes it.
      const prevParse = mocks.parseAsync.getMockImplementation()
      mocks.parseAsync.mockImplementation(async (bytes, path) => {
        const result = await prevParse!(bytes, path)
        result.scene.traverse((node: unknown) => {
          if (node instanceof Mesh && node.material instanceof MeshStandardMaterial) {
            node.material.map = new Texture(bitmap as unknown as HTMLImageElement)
          }
        })
        return result
      })
    }

    buildFixtureForCall()
    const lowUrl = HOME_GRASS_URL.replace('home-grass.glb', 'home-grass-low.glb')
    const liteUrl = HOME_GRASS_URL.replace('home-grass.glb', 'home-grass-lite.glb')
    const fetchMock = vi.fn(async (url: string) => {
      if (url === lowUrl) {
        return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }
      }
      return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) }
    })
    vi.stubGlobal('fetch', fetchMock)

    const materialProfile = ref<MaterialAssetProfile>('full')
    const moundA = makeAppItem({ internalId: 'mound-a', gameId: 2001, x: 0, y: 0, z: 0 })
    const scope = effectScope()
    const fg = scope.run(() =>
      useHomeGrass({
        enabled: ref(true),
        shadingQuality: ref<ShadingQuality>('original'),
        antialias: ref(true),
        items: ref<readonly AppItem[]>([moundA]),
        terrainEnabled: ref(true),
        materialProfile,
        webgpuActive: ref(true),
        invalidate: vi.fn(),
      })
    )!

    try {
      await vi.waitFor(() => {
        expect(fg.webgpuGrassPayload.value?.moundBatches?.[0]?.instanceCount).toBe(1)
      })
      expect(fetchMock).toHaveBeenCalledWith(HOME_GRASS_URL, expect.any(Object))
      expect(bitmapsByTier[0]!.close).not.toHaveBeenCalled()

      // Switch to low profile: old full profile asset + ImageBitmap is disposed, -low 404s -> falls back to -lite.
      buildFixtureForCall()
      vi.stubGlobal('fetch', fetchMock)
      materialProfile.value = 'low'

      await vi.waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(liteUrl, expect.any(Object))
        expect(fg.webgpuGrassPayload.value?.moundBatches?.[0]?.instanceCount).toBe(1)
      })
      expect(fetchMock).toHaveBeenCalledWith(lowUrl, expect.any(Object))
      expect(bitmapsByTier[0]!.close).toHaveBeenCalledTimes(1)

      // Acquiring the shared asset for 'low' reuses the active 'low' singleton with zero extra fetches.
      const callsBefore = fetchMock.mock.calls.length
      const sharedLow = await acquireSharedHomeGrassAsset(undefined, 'low')
      expect(sharedLow).not.toBeNull()
      expect(fetchMock.mock.calls.length).toBe(callsBefore)
    } finally {
      scope.stop()
      releaseSharedHomeGrassAsset()
    }
    expect(bitmapsByTier[1]!.close).toHaveBeenCalledTimes(1)
  })
})
