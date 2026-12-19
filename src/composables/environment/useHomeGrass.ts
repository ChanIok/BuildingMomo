import { computed, markRaw, onScopeDispose, shallowRef, watch, type Ref } from 'vue'
import {
  DoubleSide,
  Group,
  InstancedMesh,
  LinearMipmapLinearFilter,
  Matrix4,
  Mesh,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  NoColorSpace,
  ShaderChunk,
  SRGBColorSpace,
  Texture,
  Vector2,
  Vector3,
  type BufferGeometry,
  type Material,
  type Object3D,
} from 'three'
import { GLTFLoader, type GLTF } from 'three/addons/loaders/GLTFLoader.js'
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js'
import {
  applyEnvironmentLighting,
  applyFoliageNormals,
  applyFoliageTransmission,
  applyShadingQuality,
  type ShadingQuality,
} from '@nuan5-pro/render'
import { matrixTransform } from '@/lib/transform/matrixTransform'
import {
  hasActiveRenderContext,
  prepareSceneObject,
} from '@/composables/renderer/useFurnitureRender'
import type { AppItem } from '@/types/editor'

// Protected static asset under stable path; Cloudflare Functions gates it alongside home-terrain.glb.
export const HOME_GRASS_URL = import.meta.env.BASE_URL + 'assets/terrain/home-grass.glb?v=6'

export interface HomeGrassPrototypeSpec {
  kind: string
  meshIndex: number
  fadeStartCm: number
  fadeEndCm: number
}

export interface HomeGrassExtras {
  version: 2
  prototypes: HomeGrassPrototypeSpec[]
  moundPatches: Record<string, { bufferView: number; count: number }>
}

export interface DecodedMoundPatch {
  count: number
  positions: Float32Array
  quaternions: Float32Array
  scaleXY: Float32Array
  scaleZ: Float32Array
  kindIndex: Uint8Array
}

export interface MipLevelPixels {
  width: number
  height: number
  data: Uint8ClampedArray<ArrayBuffer>
}

export interface UseHomeGrassOptions {
  enabled: Ref<boolean>
  shadingQuality: Ref<ShadingQuality>
  antialias: Ref<boolean>
  items: Ref<readonly AppItem[]>
  invalidate: () => void
}

interface PrototypePrimitive {
  geometry: BufferGeometry
  sourceMaterial: MeshStandardMaterial
}

interface MoundPrimitiveSlot {
  geometry: BufferGeometry
  material: MeshStandardMaterial
  fadeUniform: { value: Vector2 }
  mesh: InstancedMesh | null
  capacity: number
}

interface LoadedMoundRuntime {
  extras: HomeGrassExtras
  moundPatches: Map<string, DecodedMoundPatch>
  root: Group
  moundCamUniform: { value: Vector3 }
  moundSlots: MoundPrimitiveSlot[][]
  preparedKinds: Set<number>
  hasActiveMounds: boolean
  ownedMaterials: Set<Material>
  ownedGeometries: Set<BufferGeometry>
  ownedTextures: Set<Texture>
  sourceScene: Object3D
}

const MOUND_PERF_FADE_SCALE = 0.85
const MOUND_RECORD_BYTES = 20
const DIRECT_CALL =
  'RE_Direct( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );'

const SRGB_TO_LINEAR = new Float32Array(256)
for (let i = 0; i < 256; i++) {
  const s = i / 255
  SRGB_TO_LINEAR[i] = s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

const LINEAR_TO_SRGB_LUT_SIZE = 4096
const LINEAR_TO_SRGB = new Uint8Array(LINEAR_TO_SRGB_LUT_SIZE)
for (let i = 0; i < LINEAR_TO_SRGB_LUT_SIZE; i++) {
  const v = i / (LINEAR_TO_SRGB_LUT_SIZE - 1)
  const s = v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055
  LINEAR_TO_SRGB[i] = Math.round(Math.max(0, Math.min(1, s)) * 255)
}

function linearToSrgbByte(v: number): number {
  if (v <= 0) return 0
  if (v >= 1) return 255
  if (v < 0.01) {
    const s = v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055
    return Math.round(Math.max(0, Math.min(1, s)) * 255)
  }
  return LINEAR_TO_SRGB[Math.round(v * (LINEAR_TO_SRGB_LUT_SIZE - 1))]!
}

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v
}

/** Boosts purple/blue blossom texels (B > G) on Mip 1 over adjacent green leaves. */
function blossomChromaBoost(gSrgb: number, bSrgb: number): number {
  const diff = bSrgb - gSrgb
  if (diff <= 0) return 1
  return 1 + 3.5 * (diff >= 80 ? 1 : diff / 80)
}

/** Detects purple rose (B > G) and neutral-white daisy blossoms in sRGB space for Mip 2+
 * winner-take-most downsampling so distant 36-45 m flower tufts do not dissolve into green.
 * Thresholds cover PBR baseColor albedos (e.g. FlowerWhite_12 petals at [105..140] sRGB vs
 * green grass blades with minChannel < 80 and G - min > 20) as well as brighter white cards. */
function distantBlossomScore(rSrgb: number, gSrgb: number, bSrgb: number): number {
  const purpleChroma = clamp01((bSrgb - gSrgb) / 55)
  const minChannel = Math.min(rSrgb, gSrgb, bSrgb)
  const whiteDaisy =
    clamp01((minChannel - 85) / 30) * clamp01(1 - Math.max(0, gSrgb - minChannel - 16) / 14)
  return purpleChroma > whiteDaisy ? purpleChroma : whiteDaisy
}

/** Builds mip levels 1..N using alpha^2-weighted linear RGB downsampling and binary-searched
 * coverage-preserving alpha rescaling so petals and thin blades keep full saturation and
 * cutout coverage at 15–45 m without transparent background bleed. */
export function generateCoveragePreservingMipChain(
  baseData: Uint8ClampedArray,
  baseWidth: number,
  baseHeight: number,
  alphaTest: number
): MipLevelPixels[] {
  if (baseWidth <= 1 && baseHeight <= 1) {
    return []
  }
  if (
    baseWidth <= 0 ||
    baseHeight <= 0 ||
    (baseWidth & (baseWidth - 1)) !== 0 ||
    (baseHeight & (baseHeight - 1)) !== 0 ||
    baseData.length < baseWidth * baseHeight * 4
  ) {
    return []
  }

  const alphaThresholdByte = Math.round(Math.max(0, Math.min(1, alphaTest)) * 255)
  let baseCovered = 0
  const basePixels = baseWidth * baseHeight
  for (let i = 0; i < basePixels; i++) {
    if (baseData[i * 4 + 3]! >= alphaThresholdByte) baseCovered++
  }
  const targetCoverage = baseCovered / basePixels

  const levels: MipLevelPixels[] = []
  let prevData = baseData
  let prevW = baseWidth
  let prevH = baseHeight

  while (prevW > 1 || prevH > 1) {
    const level = levels.length + 1
    const w = Math.max(1, prevW >> 1)
    const h = Math.max(1, prevH >> 1)
    const pixelCount = w * h
    const nextData = new Uint8ClampedArray(new ArrayBuffer(pixelCount * 4))
    const avgAlpha = new Float32Array(pixelCount)
    const distantMip = level >= 2

    for (let y = 0; y < h; y++) {
      const sy0 = Math.min(y * 2, prevH - 1)
      const sy1 = Math.min(sy0 + 1, prevH - 1)
      const row0 = sy0 * prevW
      const row1 = sy1 * prevW

      for (let x = 0; x < w; x++) {
        const sx0 = Math.min(x * 2, prevW - 1)
        const sx1 = Math.min(sx0 + 1, prevW - 1)

        const o00 = (row0 + sx0) * 4
        const o10 = (row0 + sx1) * 4
        const o01 = (row1 + sx0) * 4
        const o11 = (row1 + sx1) * 4

        const a00 = prevData[o00 + 3]! / 255
        const a10 = prevData[o10 + 3]! / 255
        const a01 = prevData[o01 + 3]! / 255
        const a11 = prevData[o11 + 3]! / 255

        let w00: number
        let w10: number
        let w01: number
        let w11: number
        let cellAlpha = (a00 + a10 + a01 + a11) * 0.25

        if (distantMip) {
          const s00 =
            a00 > 0 && a00 >= alphaTest
              ? distantBlossomScore(prevData[o00]!, prevData[o00 + 1]!, prevData[o00 + 2]!)
              : 0
          const s10 =
            a10 > 0 && a10 >= alphaTest
              ? distantBlossomScore(prevData[o10]!, prevData[o10 + 1]!, prevData[o10 + 2]!)
              : 0
          const s01 =
            a01 > 0 && a01 >= alphaTest
              ? distantBlossomScore(prevData[o01]!, prevData[o01 + 1]!, prevData[o01 + 2]!)
              : 0
          const s11 =
            a11 > 0 && a11 >= alphaTest
              ? distantBlossomScore(prevData[o11]!, prevData[o11 + 1]!, prevData[o11 + 2]!)
              : 0

          w00 = (a00 * a00 + 1e-4) * (1 + 24 * s00)
          w10 = (a10 * a10 + 1e-4) * (1 + 24 * s10)
          w01 = (a01 * a01 + 1e-4) * (1 + 24 * s01)
          w11 = (a11 * a11 + 1e-4) * (1 + 24 * s11)

          const maxBlossom = Math.max(s00, s10, s01, s11)
          if (maxBlossom > 0.35) {
            const maxChildAlpha = Math.max(a00, a10, a01, a11)
            cellAlpha += (maxChildAlpha - cellAlpha) * (0.55 * maxBlossom)
          }
        } else {
          w00 = (a00 * a00 + 1e-4) * blossomChromaBoost(prevData[o00 + 1]!, prevData[o00 + 2]!)
          w10 = (a10 * a10 + 1e-4) * blossomChromaBoost(prevData[o10 + 1]!, prevData[o10 + 2]!)
          w01 = (a01 * a01 + 1e-4) * blossomChromaBoost(prevData[o01 + 1]!, prevData[o01 + 2]!)
          w11 = (a11 * a11 + 1e-4) * blossomChromaBoost(prevData[o11 + 1]!, prevData[o11 + 2]!)
        }
        const wSum = w00 + w10 + w01 + w11

        const sumR =
          SRGB_TO_LINEAR[prevData[o00]!]! * w00 +
          SRGB_TO_LINEAR[prevData[o10]!]! * w10 +
          SRGB_TO_LINEAR[prevData[o01]!]! * w01 +
          SRGB_TO_LINEAR[prevData[o11]!]! * w11
        const sumG =
          SRGB_TO_LINEAR[prevData[o00 + 1]!]! * w00 +
          SRGB_TO_LINEAR[prevData[o10 + 1]!]! * w10 +
          SRGB_TO_LINEAR[prevData[o01 + 1]!]! * w01 +
          SRGB_TO_LINEAR[prevData[o11 + 1]!]! * w11
        const sumB =
          SRGB_TO_LINEAR[prevData[o00 + 2]!]! * w00 +
          SRGB_TO_LINEAR[prevData[o10 + 2]!]! * w10 +
          SRGB_TO_LINEAR[prevData[o01 + 2]!]! * w01 +
          SRGB_TO_LINEAR[prevData[o11 + 2]!]! * w11

        const idx = y * w + x
        const dst = idx * 4
        nextData[dst] = linearToSrgbByte(sumR / wSum)
        nextData[dst + 1] = linearToSrgbByte(sumG / wSum)
        nextData[dst + 2] = linearToSrgbByte(sumB / wSum)
        avgAlpha[idx] = cellAlpha
      }
    }

    let bestK = 1
    if (targetCoverage > 0 && targetCoverage < 1 && alphaTest > 0) {
      const coverageAt = (k: number): number => {
        let covered = 0
        for (let i = 0; i < pixelCount; i++) {
          const scaled = avgAlpha[i]! * k
          if ((scaled >= 1 ? 1 : scaled) >= alphaTest) covered++
        }
        return covered / pixelCount
      }

      const cov1 = coverageAt(1)
      if (cov1 < targetCoverage) {
        let lo = 1
        let hi = 4
        if (coverageAt(hi) <= targetCoverage) {
          bestK = hi
        } else {
          for (let iter = 0; iter < 5; iter++) {
            const mid = (lo + hi) * 0.5
            if (coverageAt(mid) < targetCoverage) lo = mid
            else hi = mid
          }
          bestK = (lo + hi) * 0.5
        }
      } else if (cov1 > targetCoverage) {
        let lo = 0.25
        let hi = 1
        for (let iter = 0; iter < 5; iter++) {
          const mid = (lo + hi) * 0.5
          if (coverageAt(mid) > targetCoverage) hi = mid
          else lo = mid
        }
        bestK = (lo + hi) * 0.5
      }
    }

    for (let i = 0; i < pixelCount; i++) {
      const scaled = avgAlpha[i]! * bestK
      nextData[i * 4 + 3] = scaled >= 1 ? 255 : Math.round(scaled * 255)
    }

    // 1-pass RGB dilation into fully transparent border texels so bilinear taps never pull black.
    for (let y = 0; y < h; y++) {
      const rowOff = y * w
      for (let x = 0; x < w; x++) {
        const dst = (rowOff + x) * 4
        if (nextData[dst + 3]! > 0) continue

        let nCount = 0
        let nr = 0
        let ng = 0
        let nb = 0
        if (x > 0) {
          const o = dst - 4
          if (nextData[o + 3]! > 0) {
            nr += SRGB_TO_LINEAR[nextData[o]!]!
            ng += SRGB_TO_LINEAR[nextData[o + 1]!]!
            nb += SRGB_TO_LINEAR[nextData[o + 2]!]!
            nCount++
          }
        }
        if (x + 1 < w) {
          const o = dst + 4
          if (nextData[o + 3]! > 0) {
            nr += SRGB_TO_LINEAR[nextData[o]!]!
            ng += SRGB_TO_LINEAR[nextData[o + 1]!]!
            nb += SRGB_TO_LINEAR[nextData[o + 2]!]!
            nCount++
          }
        }
        if (y > 0) {
          const o = dst - w * 4
          if (nextData[o + 3]! > 0) {
            nr += SRGB_TO_LINEAR[nextData[o]!]!
            ng += SRGB_TO_LINEAR[nextData[o + 1]!]!
            nb += SRGB_TO_LINEAR[nextData[o + 2]!]!
            nCount++
          }
        }
        if (y + 1 < h) {
          const o = dst + w * 4
          if (nextData[o + 3]! > 0) {
            nr += SRGB_TO_LINEAR[nextData[o]!]!
            ng += SRGB_TO_LINEAR[nextData[o + 1]!]!
            nb += SRGB_TO_LINEAR[nextData[o + 2]!]!
            nCount++
          }
        }
        if (nCount > 0) {
          const inv = 1 / nCount
          nextData[dst] = linearToSrgbByte(nr * inv)
          nextData[dst + 1] = linearToSrgbByte(ng * inv)
          nextData[dst + 2] = linearToSrgbByte(nb * inv)
        }
      }
    }

    levels.push({ width: w, height: h, data: nextData })
    prevData = nextData
    prevW = w
    prevH = h
  }

  return levels
}

function extractBaseImagePixels(
  source: CanvasImageSource
): { width: number; height: number; data: Uint8ClampedArray } | null {
  let width = 0
  let height = 0
  if ('naturalWidth' in source && typeof source.naturalWidth === 'number') {
    width = source.naturalWidth || Number(source.width) || 0
    height = source.naturalHeight || Number(source.height) || 0
  } else if ('width' in source && 'height' in source) {
    width = Number(source.width) || 0
    height = Number(source.height) || 0
  }
  if (width <= 1 || height <= 1 || (width & (width - 1)) !== 0 || (height & (height - 1)) !== 0) {
    return null
  }

  let ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height)
    ctx = canvas.getContext('2d', { willReadFrequently: true })
  } else if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    ctx = canvas.getContext('2d', { willReadFrequently: true })
  }
  if (!ctx) return null

  ctx.imageSmoothingEnabled = false
  ctx.globalCompositeOperation = 'copy'
  ctx.drawImage(source, 0, 0, width, height)
  const imageData = ctx.getImageData(0, 0, width, height)
  return { width, height, data: imageData.data }
}

function applyCoveragePreservingMipmaps(texture: Texture, alphaTest: number): void {
  if (typeof ImageData === 'undefined') return
  const source = texture.image as CanvasImageSource | undefined
  if (!source) return

  const base = extractBaseImagePixels(source)
  if (!base) return

  const mipPixels = generateCoveragePreservingMipChain(
    base.data,
    base.width,
    base.height,
    alphaTest
  )
  if (mipPixels.length === 0) return

  const mipImages = mipPixels.map((level) => new ImageData(level.data, level.width, level.height))
  // Keep original mip 0 untouched (preserves lossless WebP & dilated RGB without 2D-canvas premul).
  texture.mipmaps = [source, ...mipImages] as unknown as typeof texture.mipmaps
  texture.generateMipmaps = false
  texture.minFilter = LinearMipmapLinearFilter
  texture.colorSpace = SRGBColorSpace
  texture.needsUpdate = true
}

export function decodeMoundPatchBuffer(
  buffer: ArrayBuffer | ArrayBufferView,
  expectedCount: number
): DecodedMoundPatch {
  const view =
    buffer instanceof ArrayBuffer
      ? new DataView(buffer)
      : new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  const count = Math.max(
    0,
    Math.min(expectedCount, Math.floor(view.byteLength / MOUND_RECORD_BYTES))
  )

  const positions = new Float32Array(count * 3)
  const quaternions = new Float32Array(count * 4)
  const scaleXY = new Float32Array(count)
  const scaleZ = new Float32Array(count)
  const kindIndex = new Uint8Array(count)

  for (let i = 0; i < count; i++) {
    const base = i * MOUND_RECORD_BYTES
    const posOffset = i * 3
    const quatOffset = i * 4

    positions[posOffset] = view.getFloat32(base, true)
    positions[posOffset + 1] = view.getFloat32(base + 4, true)
    positions[posOffset + 2] = view.getFloat32(base + 8, true)

    const rawQx = view.getInt8(base + 12) / 127
    const rawQy = view.getInt8(base + 13) / 127
    const rawQz = view.getInt8(base + 14) / 127
    const rawQw = view.getInt8(base + 15) / 127
    const qLen = Math.hypot(rawQx, rawQy, rawQz, rawQw)
    if (qLen > 1e-6) {
      quaternions[quatOffset] = rawQx / qLen
      quaternions[quatOffset + 1] = rawQy / qLen
      quaternions[quatOffset + 2] = rawQz / qLen
      quaternions[quatOffset + 3] = rawQw / qLen
    } else {
      quaternions[quatOffset] = 0
      quaternions[quatOffset + 1] = 0
      quaternions[quatOffset + 2] = 0
      quaternions[quatOffset + 3] = 1
    }

    scaleXY[i] = 0.25 + (view.getUint8(base + 16) / 255) * 1.75
    scaleZ[i] = 0.25 + (view.getUint8(base + 17) / 255) * 1.75
    kindIndex[i] = view.getUint8(base + 18)
  }

  return { count, positions, quaternions, scaleXY, scaleZ, kindIndex }
}

/** Writes M_inst = (W * S) * T_tuft_three directly into a column-major Float32Array.
 * W = S * L has det < 0; negating column 1 of W yields M_rh = W * S (det > 0) so
 * RH local tuft positions and 3D AlignToSurface quaternions map to exact Three.js
 * world transforms without inverted winding. */
export function buildMoundInstanceMatrix(
  itemWorldMatrix: Matrix4,
  x: number,
  y: number,
  z: number,
  qx: number,
  qy: number,
  qz: number,
  qw: number,
  scaleXY: number,
  scaleZ: number,
  out: Float32Array,
  offset: number
): void {
  const m = itemWorldMatrix.elements

  // Column 0 of M_rh = +col0(W), Column 1 of M_rh = -col1(W), Column 2 = +col2(W), Column 3 = +col3(W).
  const m00 = m[0]!
  const m10 = m[1]!
  const m20 = m[2]!

  const m01 = -m[4]!
  const m11 = -m[5]!
  const m21 = -m[6]!

  const m02 = m[8]!
  const m12 = m[9]!
  const m22 = m[10]!

  const m03 = m[12]!
  const m13 = m[13]!
  const m23 = m[14]!

  const x2 = qx + qx
  const y2 = qy + qy
  const z2 = qz + qz
  const xx = qx * x2
  const xy = qx * y2
  const xz = qx * z2
  const yy = qy * y2
  const yz = qy * z2
  const zz = qz * z2
  const wx = qw * x2
  const wy = qw * y2
  const wz = qw * z2

  const r00 = (1 - (yy + zz)) * scaleXY
  const r10 = (xy + wz) * scaleXY
  const r20 = (xz - wy) * scaleXY

  const r01 = (xy - wz) * scaleXY
  const r11 = (1 - (xx + zz)) * scaleXY
  const r21 = (yz + wx) * scaleXY

  const r02 = (xz + wy) * scaleZ
  const r12 = (yz - wx) * scaleZ
  const r22 = (1 - (xx + yy)) * scaleZ

  out[offset] = m00 * r00 + m01 * r10 + m02 * r20
  out[offset + 1] = m10 * r00 + m11 * r10 + m12 * r20
  out[offset + 2] = m20 * r00 + m21 * r10 + m22 * r20
  out[offset + 3] = 0

  out[offset + 4] = m00 * r01 + m01 * r11 + m02 * r21
  out[offset + 5] = m10 * r01 + m11 * r11 + m12 * r21
  out[offset + 6] = m20 * r01 + m21 * r11 + m22 * r21
  out[offset + 7] = 0

  out[offset + 8] = m00 * r02 + m01 * r12 + m02 * r22
  out[offset + 9] = m10 * r02 + m11 * r12 + m12 * r22
  out[offset + 10] = m20 * r02 + m21 * r12 + m22 * r22
  out[offset + 11] = 0

  out[offset + 12] = m00 * x + m01 * y + m02 * z + m03
  out[offset + 13] = m10 * x + m11 * y + m12 * z + m13
  out[offset + 14] = m20 * x + m21 * y + m22 * z + m23
  out[offset + 15] = 1
}

function collectMeshPrimitives(
  dep: Object3D,
  ownedGeometries: Set<BufferGeometry>
): PrototypePrimitive[] {
  const primitives: PrototypePrimitive[] = []
  dep.traverse((node) => {
    if (!(node instanceof Mesh)) return
    const geometry = node.geometry
    ownedGeometries.add(geometry)
    const materials = Array.isArray(node.material) ? node.material : [node.material]
    const material = materials[0]
    if (!(material instanceof MeshStandardMaterial)) return
    primitives.push({ geometry, sourceMaterial: material })
  })
  return primitives
}

function bindFoliageGeometryAttributes(
  geometry: BufferGeometry,
  material: MeshStandardMaterial
): { hasFoliageAO: boolean; aoRange: [number, number] } {
  const posCount = geometry.getAttribute('position')?.count ?? 0

  const transmission = material.userData.render?.foliageTransmission
  if (transmission?.model === 'face-mask' && transmission.vertex) {
    const red = geometry.getAttribute('_foliage_red')
    if (red && red.itemSize === 1 && red.count === posCount) {
      if (geometry.getAttribute('foliageRed') !== red) {
        geometry.setAttribute('foliageRed', red)
      }
    }
  }

  const ao = geometry.getAttribute('_foliage_ao')
  const hasFoliageAO = Boolean(ao && ao.itemSize === 1 && ao.count === posCount)
  if (hasFoliageAO && ao && geometry.getAttribute('foliageAO') !== ao) {
    geometry.setAttribute('foliageAO', ao)
  }

  const rawRange = material.userData.render?.foliageAO
  const aoRange: [number, number] =
    Array.isArray(rawRange) &&
    rawRange.length >= 2 &&
    Number.isFinite(rawRange[0]) &&
    Number.isFinite(rawRange[1])
      ? [rawRange[0], rawRange[1]]
      : [0, 1]

  return { hasFoliageAO, aoRange }
}

function createMoundMaterial(
  source: MeshStandardMaterial,
  geometry: BufferGeometry,
  shadingQuality: ShadingQuality,
  antialias: boolean,
  camUniform: { value: Vector3 },
  fadeUniform: { value: Vector2 },
  ownedMaterials: Set<Material>,
  ownedTextures: Set<Texture>,
  processedMipTextures: Set<Texture>
): MeshStandardMaterial {
  const material = source.clone()
  const { hasFoliageAO, aoRange } = bindFoliageGeometryAttributes(geometry, material)
  const authoredNormals = material.userData.render?.foliageNormals === 'authored'
  const authoredFoliageAO =
    authoredNormals &&
    Array.isArray(material.userData.render?.foliageAO) &&
    material.userData.render.foliageAO.length === 2
  const injectFoliageAO = hasFoliageAO && !authoredFoliageAO
  const injectTwoSidedNormal = !authoredNormals
  const injectWrapTranslucency = !material.userData.render?.foliageTransmission

  const isBlueFlower =
    material.name.includes('FlowerBlue') || (!material.roughnessMap && material.roughness < 0.9)

  // Prototype meshes are Z-up in cm; anchor height normalization at ground contact (z = 0)
  // so underground root extensions (-20..-29 cm) do not lift lower stems past the occlusion band.
  if (!geometry.boundingBox) geometry.computeBoundingBox()
  const bbox = geometry.boundingBox
  const rawMinZ = bbox ? bbox.min.z : 0
  const maxZ = bbox ? bbox.max.z : 1
  const minZ = maxZ > 0 ? Math.max(0, rawMinZ) : rawMinZ
  const invSpanZ = 1 / Math.max(maxZ - minZ, 1e-3)

  material.side = DoubleSide
  material.transparent = false
  if (material.normalMap) {
    const normalBoost = isBlueFlower ? 1.55 : 1.45
    material.normalScale.set(normalBoost, normalBoost)
  }
  if (isBlueFlower && material instanceof MeshPhysicalMaterial) {
    material.specularIntensity = 0
  }
  if (material.map) {
    material.map.anisotropy = Math.max(material.map.anisotropy, 4)
  }
  if (material.alphaMap) {
    material.alphaMap.anisotropy = Math.max(material.alphaMap.anisotropy, 4)
  }
  if (material.map || material.alphaMap || material.alphaTest > 0) {
    material.alphaTest = material.alphaTest > 0 ? material.alphaTest : 0.3
    material.alphaToCoverage = antialias
  }
  if (material.map && !processedMipTextures.has(material.map)) {
    processedMipTextures.add(material.map)
    applyCoveragePreservingMipmaps(material.map, material.alphaTest)
  }

  // Extract zero-strength occlusionTexture SSS mask carrier before clearing material.aoMap so
  // Three's <aomap_fragment> never interprets roughness/SSS masks (e.g. M2.r) as ambient occlusion.
  let transmissionMask: Texture | undefined
  const maskRole = material.userData.render?.foliageTransmission?.mask?.role
  if (material.userData.render?.foliageTransmission?.mask && material.aoMap) {
    const srgb = material.userData.render.foliageTransmissionMaskSRGB === true
    transmissionMask = material.aoMap.clone()
    transmissionMask.colorSpace = srgb ? SRGBColorSpace : NoColorSpace
    material.userData.foliageTransmissionMask = transmissionMask
    ownedTextures.add(transmissionMask)
  }
  if (maskRole === 'O' || material.aoMapIntensity === 0) {
    material.aoMap = null
    material.aoMapIntensity = 0
  }

  // Apply authored foliage normals before our compile wrapper so any `attribute float foliageAO`
  // injection is already visible to our shader guard and never redeclared.
  if (!material.flatShading) {
    applyFoliageNormals(material)
  }

  const prevCompile = material.onBeforeCompile
  const prevKey = material.customProgramCacheKey()

  material.onBeforeCompile = function (shader, renderer) {
    prevCompile.call(this, shader, renderer)
    shader.uniforms.uMoundCamPos = camUniform
    shader.uniforms.uMoundFadeRange = fadeUniform
    shader.uniforms.uHgMinZ = { value: minZ }
    shader.uniforms.uHgInvSpanZ = { value: invSpanZ }
    shader.uniforms.uHgHeightFloor = {
      value: new Vector2(isBlueFlower ? 0.5 : 0.38, isBlueFlower ? 0.54 : 0.42),
    }
    shader.uniforms.uHgCrownDirectBoost = { value: isBlueFlower ? 0.22 : 0 }
    shader.uniforms.uHgSpecularScale = { value: isBlueFlower ? 0 : 1 }

    const aoVertexDecl = injectFoliageAO
      ? !shader.vertexShader.includes('attribute float foliageAO;')
        ? '\nattribute float foliageAO;\nvarying float vHomeGrassAO;'
        : !shader.vertexShader.includes('varying float vHomeGrassAO;')
          ? '\nvarying float vHomeGrassAO;'
          : ''
      : ''

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
uniform vec3 uMoundCamPos;
uniform vec2 uMoundFadeRange;
uniform float uHgMinZ;
uniform float uHgInvSpanZ;
varying float vHgHeightNorm;${aoVertexDecl}`
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
vHgHeightNorm = clamp((position.z - uHgMinZ) * uHgInvSpanZ, 0.0, 1.0);
${injectFoliageAO ? 'vHomeGrassAO = foliageAO;' : ''}
#ifdef USE_INSTANCING
  vec3 hmWorldPos = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
#else
  vec3 hmWorldPos = (modelMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
#endif
float hmDist = length(hmWorldPos - uMoundCamPos);
float hmDistScale = 1.0 - smoothstep(uMoundFadeRange.x, uMoundFadeRange.y, hmDist);
if (hmDistScale <= 0.01) {
  transformed = vec3(0.0);
} else {
  transformed *= hmDistScale;
}`
      )

    const fragmentCommonDecls: string[] = [
      'uniform vec2 uHgHeightFloor;',
      'uniform float uHgCrownDirectBoost;',
      'uniform float uHgSpecularScale;',
      'varying float vHgHeightNorm;',
    ]
    if (injectFoliageAO) {
      fragmentCommonDecls.push('varying float vHomeGrassAO;')
    }
    if (injectWrapTranslucency) {
      fragmentCommonDecls.push(`vec3 hgBackIrradiance;
// UE5 TwoSidedBxDF (wrap=0.5, GGX roughness=0.6) plus thin-petal forward scatter.
vec3 hgDirectTransmission(vec3 lightColor, vec3 L, vec3 N, vec3 V, vec3 sssColor) {
  float wrapNoL = clamp((-dot(N, L) + 0.5) / 2.25, 0.0, 1.0);
  float cosTheta = clamp(-dot(V, L), 0.0, 1.0);
  float a2 = 0.36;
  float d = (cosTheta * a2 - cosTheta) * cosTheta + 1.0;
  float scatter = min(a2 / (PI * d * d), 0.48) * 0.65;
  float softWrap = clamp((dot(N, L) + 0.5) / 1.5, 0.0, 1.0) * 0.16;
  return lightColor * (wrapNoL * scatter + softWrap * RECIPROCAL_PI) * sssColor;
}`)
    }
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <common>',
      `#include <common>\n${fragmentCommonDecls.join('\n')}`
    )

    // Without vertex TANGENT, Three's getTangentFrame uses normal*faceDirection and then
    // normal_fragment_begin flips tbn[0..1] by faceDirection a second time (+T, +B, -N).
    // Restoring tbn[0..1] *= faceDirection makes post-map `normal *= faceDirection` yield
    // +(nx*T + ny*B + nz*N) on both faces, matching UE5 TwoSidedSign cancellation.
    // Capturing hgBaseNormal with faceDirection undone keeps it aligned with +N on both faces.
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <alphatest_fragment>',
        `#ifdef USE_ALPHATEST
  #ifdef ALPHA_TO_COVERAGE
    float hgAaWidth = clamp(fwidth(diffuseColor.a), 1e-4, 0.12);
    diffuseColor.a = clamp((diffuseColor.a - alphaTest) / hgAaWidth + 0.5, 0.0, 1.0);
    if (diffuseColor.a <= 0.004) discard;
  #else
    if (diffuseColor.a < alphaTest) discard;
  #endif
#endif`
      )
      .replace(
        '#include <normal_fragment_begin>',
        `#include <normal_fragment_begin>
vec3 hgBaseNormal = normal;
#if defined( DOUBLE_SIDED ) && ! defined( FLAT_SHADED )
  hgBaseNormal *= faceDirection;
#endif
#if defined( USE_NORMALMAP_TANGENTSPACE ) && ! defined( USE_TANGENT ) && defined( DOUBLE_SIDED ) && ! defined( FLAT_SHADED )
  tbn[0] *= faceDirection;
  tbn[1] *= faceDirection;
#endif`
      )

    if (injectTwoSidedNormal) {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
#ifdef DOUBLE_SIDED
  normal *= faceDirection;
#endif`
      )
    }

    if (injectWrapTranslucency) {
      const lightsBegin =
        'vec3 hgSssColor = mix(diffuseColor.rgb, sqrt(max(diffuseColor.rgb, vec3(0.0))), 0.35);\nhgBackIrradiance = vec3(0.0);\n' +
        ShaderChunk.lights_fragment_begin
          .split(DIRECT_CALL)
          .join(
            `${DIRECT_CALL}\nreflectedLight.directDiffuse += hgDirectTransmission(directLight.color, directLight.direction, geometryNormal, geometryViewDir, hgSssColor);`
          )
          .replace(
            'vec3 irradiance = getAmbientLightIrradiance( ambientLightColor );',
            'vec3 irradiance = getAmbientLightIrradiance( ambientLightColor );\nhgBackIrradiance = irradiance;'
          )
          .replace(
            'irradiance += getLightProbeIrradiance( lightProbe, geometryNormal );',
            'irradiance += getLightProbeIrradiance( lightProbe, geometryNormal );\nhgBackIrradiance += getLightProbeIrradiance( lightProbe, -geometryNormal );'
          )
          .replace(
            'irradiance += getHemisphereLightIrradiance( hemisphereLights[ i ], geometryNormal );',
            'irradiance += getHemisphereLightIrradiance( hemisphereLights[ i ], geometryNormal );\nhgBackIrradiance += getHemisphereLightIrradiance( hemisphereLights[ i ], -geometryNormal );'
          )
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <lights_fragment_begin>', lightsBegin)
        .replace(
          '#include <lights_fragment_end>',
          `#include <lights_fragment_end>
#if defined( USE_ENVMAP ) && defined( ENVMAP_TYPE_CUBE_UV )
  hgBackIrradiance += getIBLIrradiance( -geometryNormal );
#endif
reflectedLight.indirectDiffuse += max(hgBackIrradiance, vec3(0.0)) * hgSssColor * (0.45 * RECIPROCAL_PI);`
        )
    }

    const indirectAoBlock = injectFoliageAO
      ? `
  float hgAO = clamp(mix(${aoRange[0].toFixed(6)}, ${aoRange[1].toFixed(6)}, vHomeGrassAO), 0.0, 1.0);
  vec3 hgAoA = 2.0404 * diffuseColor.rgb - 0.3324;
  vec3 hgAoB = -4.7951 * diffuseColor.rgb + 0.6417;
  vec3 hgAoC = 2.7552 * diffuseColor.rgb + 0.6903;
  vec3 hgMultiBounce = max(vec3(hgAO), ((hgAO * hgAoA + hgAoB) * hgAO + hgAoC) * hgAO);
  reflectedLight.indirectDiffuse *= hgMultiBounce;
  #if defined( USE_ENVMAP ) && defined( STANDARD )
    float hgDotNV = saturate( dot( geometryNormal, geometryViewDir ) );
    reflectedLight.indirectSpecular *= computeSpecularOcclusion( hgDotNV, hgAO, material.roughness );
  #endif`
      : ''

    // Lower-canopy GTAO + lower-stem contact self-shadowing from mesh-local vertical height,
    // micro-cavity tilt occlusion inside petal spirals, and FlowerBlue zero-specular + crown lift.
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <aomap_fragment>',
      `#include <aomap_fragment>
{
  float hgCavity = clamp(dot(geometryNormal, hgBaseNormal), 0.0, 1.0);
  reflectedLight.indirectDiffuse *= mix(uHgHeightFloor.x, 1.0, smoothstep(0.02, 0.62, vHgHeightNorm));
  reflectedLight.indirectDiffuse *= mix(0.56, 1.0, smoothstep(0.72, 0.99, hgCavity));
  reflectedLight.directDiffuse *= mix(uHgHeightFloor.y, 1.0, smoothstep(0.02, 0.56, vHgHeightNorm));
  reflectedLight.directDiffuse *= 1.0 + uHgCrownDirectBoost * smoothstep(0.58, 0.92, vHgHeightNorm) * smoothstep(0.78, 0.99, hgCavity);
  reflectedLight.directSpecular *= uHgSpecularScale;
  reflectedLight.indirectSpecular *= uHgSpecularScale;${indirectAoBlock}
}`
    )
  }

  material.customProgramCacheKey = () =>
    `${prevKey}:home-grass-mound-v9:${injectFoliageAO}:${aoRange[0]}:${aoRange[1]}:${injectTwoSidedNormal}:${injectWrapTranslucency}`

  if (material.userData.render?.foliageTransmission) {
    applyFoliageTransmission(material, transmissionMask)
  }

  applyEnvironmentLighting(material)
  applyShadingQuality(material, shadingQuality, 'foliage')
  ownedMaterials.add(material)

  return material
}

function collectObjectTextures(root: Object3D, out: Set<Texture>, materials: Set<Material>) {
  root.traverse((node) => {
    if (!(node instanceof Mesh)) return
    for (const mat of Array.isArray(node.material) ? node.material : [node.material]) {
      materials.add(mat)
      for (const value of Object.values(mat)) {
        if (value instanceof Texture) out.add(value)
      }
      const transmissionMask = mat.userData.foliageTransmissionMask
      if (transmissionMask instanceof Texture) out.add(transmissionMask)
    }
  })
}

function disposeRuntime(runtime: LoadedMoundRuntime) {
  const textures = new Set<Texture>(runtime.ownedTextures)
  const materials = new Set<Material>(runtime.ownedMaterials)
  const geometries = new Set<BufferGeometry>(runtime.ownedGeometries)

  collectObjectTextures(runtime.sourceScene, textures, materials)
  collectObjectTextures(runtime.root, textures, materials)

  for (const slots of runtime.moundSlots) {
    for (const slot of slots) slot.mesh?.dispose()
  }

  const images = new Set<unknown>()
  for (const texture of textures) {
    images.add(texture.source.data)
    texture.dispose()
  }
  for (const image of images) {
    if (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) image.close()
  }

  materials.forEach((material) => material.dispose())
  geometries.forEach((geometry) => geometry.dispose())
}

function disposeParsedGltf(gltf: GLTF) {
  const textures = new Set<Texture>()
  const materials = new Set<Material>()
  const geometries = new Set<BufferGeometry>()
  gltf.scene.traverse((node) => {
    if (!(node instanceof Mesh)) return
    geometries.add(node.geometry)
    for (const mat of Array.isArray(node.material) ? node.material : [node.material]) {
      materials.add(mat)
      for (const value of Object.values(mat)) {
        if (value instanceof Texture) textures.add(value)
      }
    }
  })
  const images = new Set<unknown>()
  for (const texture of textures) {
    images.add(texture.source.data)
    texture.dispose()
  }
  for (const image of images) {
    if (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) image.close()
  }
  materials.forEach((mat) => mat.dispose())
  geometries.forEach((geo) => geo.dispose())
}

/** Masks framebuffer alpha writes during MSAA alpha-to-coverage so partial coverage
 * values drive hardware sub-sample masks without punching holes into the canvas alpha channel. */
function installMoundRenderHooks(
  mesh: InstancedMesh,
  material: MeshStandardMaterial,
  camUniform: { value: Vector3 }
) {
  mesh.onBeforeRender = (renderer, _scene, camera, _geometry, renderMaterial) => {
    if (renderMaterial !== material) return
    camUniform.value.setFromMatrixPosition(camera.matrixWorld)
    if (
      material.alphaToCoverage &&
      renderer?.state?.buffers?.color &&
      typeof renderer.getContext === 'function'
    ) {
      renderer.state.buffers.color.setMask(true)
      renderer.getContext().colorMask(true, true, true, false)
      renderer.state.buffers.color.setLocked(true)
    }
  }
  mesh.onAfterRender = (renderer, _scene, _camera, _geometry, renderMaterial) => {
    if (renderMaterial !== material) return
    if (
      material.alphaToCoverage &&
      renderer?.state?.buffers?.color &&
      typeof renderer.getContext === 'function'
    ) {
      renderer.state.buffers.color.setLocked(false)
      renderer.getContext().colorMask(true, true, true, true)
    }
  }
}

/** Lightweight GPU-instanced 3D flower foliage for placed flower-mound furniture items. */
export function useHomeGrass(options: UseHomeGrassOptions) {
  const grassObject = shallowRef<Group | null>(null)
  const error = shallowRef<string | null>(null)
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder)

  const active = computed(() => options.enabled.value && options.shadingQuality.value !== 'economy')
  const shouldLoad = computed(() => active.value && options.items.value.length > 0)

  let runtime: LoadedMoundRuntime | null = null
  let controller: AbortController | null = null
  let generation = 0
  let moundPrepGeneration = 0
  let pendingPrep = false
  let disposed = false
  let itemsDirty = true

  function syncFadeRanges(rt: LoadedMoundRuntime) {
    const fadeScale = options.shadingQuality.value === 'performance' ? MOUND_PERF_FADE_SCALE : 1
    for (let k = 0; k < rt.extras.prototypes.length; k++) {
      const proto = rt.extras.prototypes[k]!
      const slots = rt.moundSlots[k]
      if (!slots) continue
      for (const slot of slots) {
        slot.fadeUniform.value.set(proto.fadeStartCm * fadeScale, proto.fadeEndCm * fadeScale)
      }
    }
  }

  interface PendingMoundMesh {
    kind: number
    mesh: InstancedMesh
  }

  function rebuildMoundInstances(
    rt: LoadedMoundRuntime,
    items: readonly AppItem[]
  ): { hasActiveMounds: boolean; pending: PendingMoundMesh[] } {
    const protoCount = rt.moundSlots.length
    const counts = new Uint32Array(protoCount)

    // First pass: count instances per prototype kind so we resize each InstancedMesh at most once.
    const matchedItems: Array<{ item: AppItem; patch: DecodedMoundPatch }> = []
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!
      const patch = rt.moundPatches.get(String(item.gameId))
      if (!patch || patch.count === 0) continue
      matchedItems.push({ item, patch })
      const kinds = patch.kindIndex
      for (let j = 0; j < patch.count; j++) {
        const k = kinds[j]!
        if (k < protoCount) counts[k] = counts[k]! + 1
      }
    }

    // Ensure InstancedMesh capacity for every active kind and hide unused kinds cleanly.
    let hasActiveMounds = false
    const pending: PendingMoundMesh[] = []
    const targetArrays: Array<Float32Array[] | null> = new Array(protoCount).fill(null)
    for (let k = 0; k < protoCount; k++) {
      const needed = counts[k]!
      const slots = rt.moundSlots[k]!
      if (needed === 0) {
        for (const slot of slots) {
          if (slot.mesh) {
            slot.mesh.count = 0
            slot.mesh.visible = false
          }
        }
        continue
      }

      hasActiveMounds = true
      const needsPreparation = !rt.preparedKinds.has(k)
      const arrays: Float32Array[] = []
      for (const slot of slots) {
        if (!slot.mesh || slot.capacity < needed) {
          const nextCapacity = Math.max(needed, Math.ceil(slot.capacity * 1.5), 256)
          if (slot.mesh) {
            rt.root.remove(slot.mesh)
            slot.mesh.dispose()
          }
          const mesh = new InstancedMesh(slot.geometry, slot.material, nextCapacity)
          mesh.name = `home-grass-mound-${k}`
          mesh.frustumCulled = false
          mesh.castShadow = false
          mesh.receiveShadow = true
          installMoundRenderHooks(mesh, slot.material, rt.moundCamUniform)
          rt.root.add(mesh)
          slot.mesh = mesh
          slot.capacity = nextCapacity
        }
        slot.mesh.count = needed
        slot.mesh.visible = true
        slot.mesh.boundingBox = null
        if (needsPreparation) pending.push({ kind: k, mesh: slot.mesh })
        arrays.push(slot.mesh.instanceMatrix.array as Float32Array)
      }
      targetArrays[k] = arrays
    }

    if (!hasActiveMounds) return { hasActiveMounds: false, pending }

    const writeCursors = new Uint32Array(protoCount)
    for (let i = 0; i < matchedItems.length; i++) {
      const { item, patch } = matchedItems[i]!
      const worldMatrix = matrixTransform.buildWorldMatrixFromItem(item, true)
      const { count, positions, quaternions, scaleXY, scaleZ, kindIndex } = patch

      for (let j = 0; j < count; j++) {
        const k = kindIndex[j]!
        const arrays = k < protoCount ? targetArrays[k] : null
        if (!arrays || arrays.length === 0) continue

        const instIdx = writeCursors[k]!
        writeCursors[k] = instIdx + 1
        const offset = instIdx * 16
        const posOffset = j * 3
        const quatOffset = j * 4

        const primary = arrays[0]!
        buildMoundInstanceMatrix(
          worldMatrix,
          positions[posOffset]!,
          positions[posOffset + 1]!,
          positions[posOffset + 2]!,
          quaternions[quatOffset]!,
          quaternions[quatOffset + 1]!,
          quaternions[quatOffset + 2]!,
          quaternions[quatOffset + 3]!,
          scaleXY[j]!,
          scaleZ[j]!,
          primary,
          offset
        )

        for (let p = 1; p < arrays.length; p++) {
          arrays[p]!.set(primary.subarray(offset, offset + 16), offset)
        }
      }
    }

    for (let k = 0; k < protoCount; k++) {
      if (counts[k]! === 0) continue
      for (const slot of rt.moundSlots[k]!) {
        if (slot.mesh) slot.mesh.instanceMatrix.needsUpdate = true
      }
    }

    return { hasActiveMounds: true, pending }
  }

  function syncItems(rt: LoadedMoundRuntime): PendingMoundMesh[] {
    const result = rebuildMoundInstances(rt, options.items.value)
    rt.hasActiveMounds = result.hasActiveMounds
    itemsDirty = false
    return result.pending
  }

  function preparePendingMounds(rt: LoadedMoundRuntime, pending: PendingMoundMesh[]) {
    if (pending.length === 0) return
    if (!hasActiveRenderContext()) {
      for (const { kind } of pending) rt.preparedKinds.add(kind)
      return
    }
    const prep = ++moundPrepGeneration
    pendingPrep = true
    for (const { mesh } of pending) mesh.visible = false
    const stale = () => disposed || runtime !== rt || !active.value || prep !== moundPrepGeneration
    void Promise.all(pending.map(({ mesh }) => prepareSceneObject(mesh, stale)))
      .then((results) => {
        if (stale()) return
        const failedKinds = new Set<number>()
        pending.forEach(({ kind }, index) => {
          if (!results[index]) failedKinds.add(kind)
        })
        pending.forEach(({ kind, mesh }) => {
          if (!failedKinds.has(kind)) rt.preparedKinds.add(kind)
          mesh.visible = mesh.count > 0
        })
        rt.root.visible = rt.hasActiveMounds
        if (rt.hasActiveMounds) options.invalidate()
      })
      .catch((cause) => {
        if (stale()) return
        itemsDirty = true
        console.warn('[HomeGrass]', cause)
      })
      .finally(() => {
        if (prep === moundPrepGeneration) pendingPrep = false
      })
  }

  function buildRuntime(
    gltf: GLTF,
    extras: HomeGrassExtras,
    prototypeMeshes: Object3D[],
    decodedPatches: Map<string, DecodedMoundPatch>
  ): LoadedMoundRuntime {
    const root = new Group()
    root.name = 'home-grass-root'

    const ownedMaterials = new Set<Material>()
    const ownedGeometries = new Set<BufferGeometry>()
    const ownedTextures = new Set<Texture>()
    const processedMipTextures = new Set<Texture>()

    const shadingQuality = options.shadingQuality.value
    const antialias = options.antialias.value
    const moundCamUniform = { value: new Vector3() }
    const fadeScale = shadingQuality === 'performance' ? MOUND_PERF_FADE_SCALE : 1

    const moundSlots: MoundPrimitiveSlot[][] = []
    for (let k = 0; k < extras.prototypes.length; k++) {
      const protoSpec = extras.prototypes[k]!
      const dep = prototypeMeshes[k]
      const primitives = dep ? collectMeshPrimitives(dep, ownedGeometries) : []

      const slotsForKind: MoundPrimitiveSlot[] = []
      for (const prim of primitives) {
        const fadeUniform = {
          value: new Vector2(protoSpec.fadeStartCm * fadeScale, protoSpec.fadeEndCm * fadeScale),
        }
        const moundMat = createMoundMaterial(
          prim.sourceMaterial,
          prim.geometry,
          shadingQuality,
          antialias,
          moundCamUniform,
          fadeUniform,
          ownedMaterials,
          ownedTextures,
          processedMipTextures
        )
        slotsForKind.push({
          geometry: prim.geometry,
          material: moundMat,
          fadeUniform,
          mesh: null,
          capacity: 0,
        })
      }
      moundSlots.push(slotsForKind)
    }

    return {
      extras,
      moundPatches: decodedPatches,
      root,
      moundCamUniform,
      moundSlots,
      preparedKinds: new Set<number>(),
      hasActiveMounds: false,
      ownedMaterials,
      ownedGeometries,
      ownedTextures,
      sourceScene: gltf.scene,
    }
  }

  function startLoad() {
    if (disposed || runtime || controller) return

    const request = ++generation
    const activeController = new AbortController()
    controller = activeController
    const { signal } = activeController
    error.value = null

    void (async () => {
      let parsedGltf: GLTF | null = null
      let pendingRuntime: LoadedMoundRuntime | null = null
      try {
        const response = await fetch(HOME_GRASS_URL, { signal })
        if (!response.ok) throw new Error(`Home grass GLB HTTP ${response.status}`)
        const bytes = await response.arrayBuffer()
        if (disposed || request !== generation) return

        const gltf = await loader.parseAsync(bytes, '')
        parsedGltf = gltf
        if (disposed || request !== generation) {
          disposeParsedGltf(gltf)
          parsedGltf = null
          return
        }

        const extras = (gltf.parser?.json as { extras?: { homeGrass?: HomeGrassExtras } })?.extras
          ?.homeGrass
        if (!extras || extras.version !== 2 || !Array.isArray(extras.prototypes)) {
          throw new Error('Home grass GLB missing extras.homeGrass v2 metadata')
        }

        const [prototypeMeshes, patchEntries] = await Promise.all([
          Promise.all(
            extras.prototypes.map(
              (proto) => gltf.parser.getDependency('mesh', proto.meshIndex) as Promise<Object3D>
            )
          ),
          Promise.all(
            Object.entries(extras.moundPatches ?? {}).map(async ([itemId, patch]) => {
              const raw = (await gltf.parser.getDependency('bufferView', patch.bufferView)) as
                ArrayBuffer | ArrayBufferView
              return [itemId, decodeMoundPatchBuffer(raw, patch.count)] as const
            })
          ),
        ])

        if (disposed || request !== generation) {
          disposeParsedGltf(gltf)
          parsedGltf = null
          return
        }

        const decodedPatches = new Map<string, DecodedMoundPatch>(patchEntries)
        const nextRuntime = buildRuntime(gltf, extras, prototypeMeshes, decodedPatches)
        parsedGltf = null
        pendingRuntime = nextRuntime

        syncFadeRanges(nextRuntime)
        const initialPending = syncItems(nextRuntime)

        if (initialPending.length > 0) {
          const stale = () => disposed || request !== generation || signal.aborted
          const ready = await prepareSceneObject(nextRuntime.root, stale)
          if (stale()) {
            disposeRuntime(nextRuntime)
            pendingRuntime = null
            return
          }
          if (ready) {
            for (const { kind } of initialPending) nextRuntime.preparedKinds.add(kind)
          }
        }

        runtime = nextRuntime
        pendingRuntime = null

        if (itemsDirty) {
          syncFadeRanges(nextRuntime)
          const latePending = syncItems(nextRuntime)
          if (active.value && latePending.length > 0) {
            preparePendingMounds(nextRuntime, latePending)
          }
        }

        if (active.value) {
          nextRuntime.root.visible = nextRuntime.hasActiveMounds
          grassObject.value = markRaw(nextRuntime.root)
          if (nextRuntime.hasActiveMounds) options.invalidate()
        } else {
          nextRuntime.root.visible = false
          grassObject.value = null
        }
      } catch (cause) {
        if (pendingRuntime) disposeRuntime(pendingRuntime)
        if (parsedGltf) disposeParsedGltf(parsedGltf)
        if (disposed || request !== generation || signal.aborted) return
        error.value = cause instanceof Error ? cause.message : String(cause)
        console.warn('[HomeGrass]', cause)
      } finally {
        if (request === generation && controller === activeController) {
          controller = null
        }
      }
    })()
  }

  watch(
    active,
    (isActive) => {
      if (disposed) return

      if (!isActive) {
        moundPrepGeneration++
        if (pendingPrep) {
          pendingPrep = false
          itemsDirty = true
        }
        if (controller) {
          generation++
          controller.abort()
          controller = null
        }
        error.value = null
        if (runtime) {
          runtime.root.visible = false
        }
        if (grassObject.value !== null) {
          grassObject.value = null
          options.invalidate()
        }
        return
      }

      if (runtime) {
        syncFadeRanges(runtime)
        const pending = itemsDirty ? syncItems(runtime) : []
        if (pending.length > 0) preparePendingMounds(runtime, pending)
        runtime.root.visible = runtime.hasActiveMounds
        if (grassObject.value !== runtime.root) {
          grassObject.value = markRaw(runtime.root)
        }
        if (runtime.hasActiveMounds) options.invalidate()
        return
      }

      if (shouldLoad.value) startLoad()
    },
    { immediate: true }
  )

  watch(shouldLoad, (needLoad) => {
    if (!disposed && needLoad && !runtime) startLoad()
  })

  watch(options.shadingQuality, () => {
    if (disposed || !runtime || !active.value) return
    syncFadeRanges(runtime)
    if (runtime.hasActiveMounds) options.invalidate()
  })

  watch(
    options.items,
    () => {
      if (disposed) return
      itemsDirty = true
      if (!runtime || !active.value) return
      const hadVisible = runtime.root.visible
      const pending = syncItems(runtime)
      if (pending.length > 0) preparePendingMounds(runtime, pending)
      runtime.root.visible = runtime.hasActiveMounds
      if (hadVisible || runtime.hasActiveMounds) options.invalidate()
    },
    { flush: 'post' }
  )

  onScopeDispose(() => {
    disposed = true
    generation++
    moundPrepGeneration++
    pendingPrep = false
    controller?.abort()
    controller = null
    if (runtime) {
      disposeRuntime(runtime)
      runtime = null
    }
    grassObject.value = null
    error.value = null
  })

  return {
    grassObject,
    error,
  }
}
