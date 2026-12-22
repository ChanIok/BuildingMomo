import { computed, markRaw, onScopeDispose, shallowRef, watch, type Ref } from 'vue'
import { getActivePinia } from 'pinia'
import {
  ClampToEdgeWrapping,
  DataArrayTexture,
  DoubleSide,
  Group,
  InstancedMesh,
  LinearFilter,
  LinearMipmapLinearFilter,
  Matrix4,
  Mesh,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  NearestFilter,
  NoColorSpace,
  RepeatWrapping,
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
import { matrixTransform, resolvePositiveScaleAxis } from '@/lib/transform/matrixTransform'
import { decodeVp8lRgba } from '@/lib/environment/decodeVp8l'
import {
  applyScaleRenderCompensationToWorldMatrixInPlace,
  type ScaleCompensationSizes,
} from '@/lib/transform/scaleRenderCompensation'
import {
  hasActiveRenderContext,
  prepareSceneObject,
} from '@/composables/renderer/useFurnitureRender'
import {
  useSettingsStore,
  type HomeGrassDistancePreference,
  type MaterialAssetProfile,
} from '@/stores/settingsStore'
import { fetchTerrainTierArrayBuffer, TERRAIN_ASSET_BASE } from '@/lib/environment/terrainAssetUrl'
import type { AppItem } from '@/types/editor'

const HOME_GRASS_QUERY = '?v=10'

// Protected static asset under stable path; Cloudflare Functions gates it alongside home-terrain.glb.
export const HOME_GRASS_URL = `${TERRAIN_ASSET_BASE}home-grass.glb${HOME_GRASS_QUERY}`

export interface HomeGrassDistanceTierConfig {
  readonly lodRanges: readonly [
    readonly [number, number],
    readonly [number, number],
    readonly [number, number],
  ]
  readonly startCullCm: number
  readonly endCullCm: number
}

export const HOME_GRASS_DISTANCE_CONFIGS: Readonly<
  Record<Exclude<HomeGrassDistancePreference, 'off'>, HomeGrassDistanceTierConfig>
> = {
  standard: {
    lodRanges: [
      [0, 3800],
      [3800, 8000],
      [8000, 12500],
    ],
    startCullCm: 10000,
    endCullCm: 12500,
  },
  far: {
    lodRanges: [
      [0, 4200],
      [4200, 9500],
      [9500, 22000],
    ],
    startCullCm: 18000,
    endCullCm: 22000,
  },
  ultra: {
    lodRanges: [
      [0, 4500],
      [4500, 10500],
      [10500, 48000],
    ],
    startCullCm: 42000,
    endCullCm: 48000,
  },
}

export interface GrassFlattenItemInfo {
  readonly size: readonly [number, number, number]
  readonly categoryId?: number
  readonly compensationSizes?: ScaleCompensationSizes
}

export interface GrassItemInfoCache {
  get(gameId: number): GrassFlattenItemInfo | null
  clear(): void
  readonly size: number
}

/** Per-gameId cache avoiding repeated geometry/bounds resolution across thousands of placed items. */
export function createGrassItemInfoCache(
  resolve: (gameId: number) => GrassFlattenItemInfo | null
): GrassItemInfoCache {
  const entries = new Map<number, GrassFlattenItemInfo | null>()
  return {
    get(gameId: number): GrassFlattenItemInfo | null {
      if (entries.has(gameId)) return entries.get(gameId) ?? null
      const resolved = resolve(gameId)
      entries.set(gameId, resolved)
      return resolved
    },
    clear() {
      entries.clear()
    },
    get size() {
      return entries.size
    },
  }
}

/** Above this item count, post-initial terrain grass flattening re-rasterization runs in an idle slice. */
export const DEFERRED_TERRAIN_FLATTEN_ITEM_THRESHOLD = 256

export interface GrassFlattenObb {
  readonly internalId: string
  readonly gameId: number
  readonly cx: number
  readonly cy: number
  readonly ux: number
  readonly uy: number
  readonly vx: number
  readonly vy: number
  readonly hx: number
  readonly hy: number
  readonly aabbMinX: number
  readonly aabbMaxX: number
  readonly aabbMinY: number
  readonly aabbMaxY: number
  readonly minZ: number
  readonly maxZ: number
}

export type HomeGrassSlotFallbackKind = 0 | 1 | 2 | 3 | 4 | 5

export interface HomeGrassCompiledSlotDesc {
  texKind: 0 | 1 | 2
  samplerFlags: number
  fallbackKind?: HomeGrassSlotFallbackKind
}

export interface HomeGrassCompiledKernelSpec {
  key: string
  kind: 0 | 1 | 2
  shadingMode: number
  uVec4Count: number
  slots: readonly HomeGrassCompiledSlotDesc[]
  featureFlags: number
  wgsl: string
  clipWgsl?: string
  vsWgsl?: string
}

export interface HomeGrassKernelSlotInput {
  readonly texture: Texture | DataArrayTexture | null | undefined
  readonly srgb: boolean
  readonly wrapU: boolean
  readonly wrapV: boolean
  readonly texKind: 0 | 1 | 2
  readonly fixup: 0 | 1 | 2 | 3
  readonly fallbackKind?: HomeGrassSlotFallbackKind
}

export interface HomeGrassKernelInput {
  readonly kernel: HomeGrassCompiledKernelSpec
  readonly paramFloats: Float32Array
  readonly slots: readonly HomeGrassKernelSlotInput[]
  readonly fixupMask: number
  readonly alphaCutoff: number
  readonly twoSided: boolean
  readonly blendMode?: 0 | 1 | 2 | 3
  readonly castsShadow?: boolean
  readonly shadingModeOverride?: number
  readonly arrayLayer?: number
}

export interface HomeGrassLodMeshInput {
  readonly geometry: BufferGeometry
  readonly kernelKey: string
  readonly minDistCm: number
  readonly maxDistCm: number
}

export interface HomeGrassTerrainFieldInput {
  readonly data: Uint8Array
  readonly version?: number
  readonly width: number
  readonly height: number
  readonly origin: readonly [number, number, number]
  readonly extent: readonly [number, number, number]
  readonly heightOffset?: number
  readonly cachedPosZ?: number
  readonly cellStepCm: number
  readonly placementJitter?: number
  readonly startCullCm: number
  readonly endCullCm: number
  readonly scaleMin: number
  readonly scaleMax: number
  readonly scaleZMin?: number
  readonly scaleZMax?: number
  readonly alignToSurface?: boolean
  readonly randomRotation?: boolean
  readonly flipY?: boolean
}

export interface HomeGrassMoundBatchInput {
  readonly id?: string
  readonly geometry: BufferGeometry
  readonly kernelKey: string
  readonly instances: Float32Array
  readonly instanceCount?: number
  readonly version?: number
  readonly minDistCm?: number
  readonly fadeStartCm: number
  readonly fadeEndCm: number
  readonly boundingRadiusCm?: number
  readonly customDataByte?: number
  readonly visible: boolean
}

export interface HomeGrassPayload {
  readonly terrainEnabled: boolean
  readonly terrainField?: HomeGrassTerrainFieldInput | null
  readonly grassLods: readonly HomeGrassLodMeshInput[]
  readonly moundBatches?: readonly HomeGrassMoundBatchInput[]
  readonly kernels: Readonly<Record<string, HomeGrassKernelInput>>
  readonly excludeBoxes?: Float32Array | null
}

export interface SharedHomeGrassAsset {
  readonly kernels: HomeGrassPayload['kernels']
  readonly hasMoundPatches: boolean
}

export interface HomeGrassPrototypeSpec {
  kind: string
  meshIndex: number
  fadeStartCm: number
  fadeEndCm: number
  kernelKey?: string
}

export interface HomeGrassLodPrototypeSpec {
  kind: string
  lod: number
  meshIndex: number
  minDistCm: number
  maxDistCm: number
  kernelKey: string
  triangles?: number
  vertices?: number
}

export interface HomeGrassTerrainFieldSpec {
  imageIndex: number
  width: number
  height: number
  encoding: string
  originUE: [number, number, number]
  extentUE: [number, number, number]
  cachedPosZ?: number
  heightOffset?: number
  cellStepCm: number
  placementJitter?: number
  startCullCm: number
  endCullCm: number
  scaleMin: number
  scaleMax: number
  scaleZMin?: number
  scaleZMax?: number
  alignToSurface?: boolean
  randomRotation?: boolean
}

export interface HomeGrassNativeSlotSpec {
  slot: number
  texKind: 0 | 1 | 2
  samplerFlags: number
  fallbackKind?: number
  fixupCode?: number
  textureIndex: number
  arrayTextureIndices?: number[]
  nearest?: boolean
  noMipmaps?: boolean
  uePath?: string
}

export interface HomeGrassNativeKernelSpec {
  key: string
  uePath?: string
  kind: 0 | 1 | 2
  shadingMode: number
  blendMode: 0 | 1 | 2 | 3
  twoSided: boolean
  castsShadow: boolean
  alphaCutoff: number
  uVec4Count: number
  featureFlags: number
  slotFixupMask: number
  paramsBufferView: number
  paramsFloatCount: number
  arrayLayer?: number
  slots: HomeGrassNativeSlotSpec[]
}

export interface HomeGrassNativeKernelsExtras {
  shaderSourcesEncoding: string
  shaderSourcesBufferView: number
  shaderSourcesUncompressedBytes?: number
  kernels: Record<string, HomeGrassNativeKernelSpec>
}

export interface HomeGrassExtras {
  version: 2
  prototypes: HomeGrassPrototypeSpec[]
  grassPrototypes?: HomeGrassLodPrototypeSpec[]
  terrainField?: HomeGrassTerrainFieldSpec
  moundPatches: Record<string, { bufferView: number; count: number }>
  grassMoundPatches?: Record<string, { bufferView: number; count: number }>
  nativeKernels?: HomeGrassNativeKernelsExtras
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
  terrainEnabled?: Ref<boolean>
  grassDistance?: Ref<HomeGrassDistancePreference>
  materialProfile?: Ref<MaterialAssetProfile>
  webgpuActive?: Ref<boolean>
  suspended?: Ref<boolean>
  suspendedItemIds?: Ref<ReadonlySet<string> | null>
  getItemInfo?: (gameId: number) => GrassFlattenItemInfo | null
  itemInfoRevision?: Ref<number>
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

interface NativeShaderSourceBlob {
  wgsl?: string
  vsWgsl?: string
  clipWgsl?: string
  glsl?: string
  vsGlsl300?: string
  clipGlsl?: string
}

interface NativeMoundBufferSlot {
  id: string
  geometry: BufferGeometry
  kernelKey: string
  minDistCm: number
  fadeStartCm: number
  fadeEndCm: number
  instances: Float32Array
  capacity: number
  instanceCount: number
  version: number
}

interface NativeGrassMoundLodSpec {
  id: string
  geometry: BufferGeometry
  kernelKey: string
  minDistCm: number
  fadeStartCm: number
  fadeEndCm: number
}

interface DirtyPixelRect {
  readonly ixMin: number
  readonly ixMax: number
  readonly iyMin: number
  readonly iyMax: number
}

interface TerrainFlattenEntry {
  obb: GrassFlattenObb
  ixMin: number
  ixMax: number
  iyMin: number
  iyMax: number
  bxMin: number
  bxMax: number
  byMin: number
  byMax: number
  stamp: number
}

interface MoundFlattenerEntry {
  obb: GrassFlattenObb
  minCx: number
  maxCx: number
  minCy: number
  maxCy: number
  stamp: number
}

interface CachedFlowerMound {
  item: AppItem
  patch: DecodedMoundPatch
  obb: GrassFlattenObb | null
  kindMatrices: Array<Float32Array | null>
  kindCounts: Uint32Array
}

interface CachedGrassMound {
  item: AppItem
  patch: DecodedMoundPatch
  obb: GrassFlattenObb | null
  matrices: Float32Array
  count: number
}

interface IncrementalItemChange {
  readonly id: string
  readonly prev: AppItem | null
  readonly next: AppItem | null
}

interface LoadedNativeGrassState {
  kernels: Readonly<Record<string, HomeGrassKernelInput>>
  terrainField: HomeGrassTerrainFieldInput | null
  terrainMinZ: number
  terrainMaxZ: number
  terrainFieldVersion: number
  activeTerrainData: Uint8Array | null
  terrainWorkingData: Uint8Array | null
  terrainModifiedAlphaCount: number
  terrainScratchAlpha: Uint8Array | null
  terrainGrid: TerrainFlattenGrid | null
  terrainGridInitialized: boolean
  terrainFullRebuildNeeded: boolean
  pendingTerrainDirtyRects: DirtyPixelRect[]
  grassLods: readonly HomeGrassLodMeshInput[]
  flowerBatchSlots: Array<NativeMoundBufferSlot | null>
  grassMoundInstances: Float32Array
  grassMoundCapacity: number
  grassMoundCount: number
  grassMoundVersion: number
  grassMoundBatchSpecs: readonly NativeGrassMoundLodSpec[]
  moundFlattenerGrid: MoundFlattenerGrid
  moundFlattenerGridPopulated: boolean
  flowerMoundsInitialized: boolean
  grassMoundsInitialized: boolean
  flowerFullRebuildNeeded: boolean
  grassFullRebuildNeeded: boolean
  flowerMounds: Map<string, CachedFlowerMound>
  grassMounds: Map<string, CachedGrassMound>
  dirtyFlowerMoundIds: Set<string>
  dirtyFlowerMoundItems: Map<string, AppItem | null>
  dirtyGrassMoundIds: Set<string>
  dirtyGrassMoundItems: Map<string, AppItem | null>
  emittedOnce: boolean
  lastTerrainEnabled: boolean
  lastGrassDistance: HomeGrassDistancePreference
  lastFlowerSuspended: boolean
  lastGrassSuspended: boolean
}

interface HomeGrassFlowerSlotTemplate {
  readonly id: string
  readonly geometry: BufferGeometry
  readonly kernelKey: string
  readonly fadeStartCm: number
  readonly fadeEndCm: number
}

interface InternalSharedHomeGrassAsset extends SharedHomeGrassAsset {
  readonly profile: MaterialAssetProfile
  readonly gltf: GLTF
  readonly extras: HomeGrassExtras
  readonly prototypeMeshes: Object3D[]
  readonly grassProtoMeshes: Object3D[]
  readonly moundPatches: Map<string, DecodedMoundPatch>
  readonly grassMoundPatches: Map<string, DecodedMoundPatch>
  readonly terrainField: HomeGrassTerrainFieldInput | null
  readonly terrainMinZ: number
  readonly terrainMaxZ: number
  readonly grassLods: readonly HomeGrassLodMeshInput[]
  readonly flowerSlotTemplates: readonly (HomeGrassFlowerSlotTemplate | null)[]
  readonly grassMoundBatchSpecs: readonly NativeGrassMoundLodSpec[]
  readonly ownedGeometries: Set<BufferGeometry>
  readonly ownedTextures: Set<Texture>
}

interface LoadedMoundRuntime {
  sharedAsset: InternalSharedHomeGrassAsset
  extras: HomeGrassExtras
  prototypeMeshes: Object3D[]
  moundPatches: Map<string, DecodedMoundPatch>
  grassMoundPatches: Map<string, DecodedMoundPatch>
  root: Group
  moundCamUniform: { value: Vector3 }
  moundSlots: MoundPrimitiveSlot[][]
  legacySlotsBuilt: boolean
  preparedKinds: Set<number>
  activeFlowerItemIds: Set<string>
  activeGrassMoundItemIds: Set<string>
  hasActiveFlowerMounds: boolean
  hasActiveGrassMounds: boolean
  native: LoadedNativeGrassState | null
  ownedMaterials: Set<Material>
  ownedTextures: Set<Texture>
  sourceScene: Object3D
}

const MOUND_PERF_FADE_SCALE = 0.85
const MOUND_RECORD_BYTES = 20
const MOUND_ROW_MAJOR_FLOATS = 12
const SLOT_SAMPLER_WRAP_U = 1 << 0
const SLOT_SAMPLER_WRAP_V = 1 << 1
const SLOT_SAMPLER_SRGB = 1 << 2
// Category IDs from building-momo-furniture.json: 6001 = Potted Plant (盆栽), 6002 = Tree (树木).
const GRASS_FLATTEN_TREE_CATEGORIES = new Set([6001, 6002])
const GRASS_FLATTEN_TREE_MIN_HEIGHT_CM = 300
const GRASS_FLATTEN_TREE_MAX_HALF_EXTENT_CM = 80
const GRASS_FLATTEN_ABOVE_TERRAIN_CM = 75
const GRASS_FLATTEN_BELOW_TERRAIN_CM = 20
const GRASS_FLATTEN_MOUND_BELOW_CM = 35
const GRASS_FLATTEN_MOUND_CULL_THRESHOLD = 0.18
const GRASS_FLATTEN_MOUND_OVERLAP_SLACK_CM = 150
const GRASS_FLATTEN_INNER_CM = -20
const GRASS_FLATTEN_OUTER_CM = 65
const GRASS_FLATTEN_SPAN_CM = GRASS_FLATTEN_OUTER_CM - GRASS_FLATTEN_INNER_CM
const GRASS_FLATTEN_MARGIN_CM = 70
const TERRAIN_BUCKET_SHIFT = 3
const MOUND_GRID_CELL_CM = 400
const MOUND_GRID_CELL_OFFSET = 32768
const MOUND_GRID_CELL_STRIDE = 65536
const FAST_ITEM_DIFF_MAX_CHANGES = DEFERRED_TERRAIN_FLATTEN_ITEM_THRESHOLD
const ITEM_INFO_REVISION_COALESCE_MS = 180

function sameItemGeometry(a: AppItem, b: AppItem): boolean {
  if (a === b) return true
  const sa = a.extra?.Scale
  const sb = b.extra?.Scale
  return (
    a.gameId === b.gameId &&
    a.x === b.x &&
    a.y === b.y &&
    a.z === b.z &&
    (a.rotation.x ?? 0) === (b.rotation.x ?? 0) &&
    (a.rotation.y ?? 0) === (b.rotation.y ?? 0) &&
    (a.rotation.z ?? 0) === (b.rotation.z ?? 0) &&
    resolvePositiveScaleAxis(sa?.X) === resolvePositiveScaleAxis(sb?.X) &&
    resolvePositiveScaleAxis(sa?.Y) === resolvePositiveScaleAxis(sb?.Y) &&
    resolvePositiveScaleAxis(sa?.Z) === resolvePositiveScaleAxis(sb?.Z)
  )
}

function sameFloat32Slice(a: Float32Array | null, b: Float32Array | null): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function obb3dOverlapsWithSlack(a: GrassFlattenObb, b: GrassFlattenObb, slack: number): boolean {
  return (
    a.aabbMaxX >= b.aabbMinX - slack &&
    a.aabbMinX <= b.aabbMaxX + slack &&
    a.aabbMaxY >= b.aabbMinY - slack &&
    a.aabbMinY <= b.aabbMaxY + slack &&
    a.maxZ >= b.minZ - slack &&
    a.minZ <= b.maxZ + slack
  )
}

function reconcileSlices(
  prevSlice: readonly AppItem[],
  prevStart: number,
  prevEnd: number,
  nextSlice: readonly AppItem[],
  nextStart: number,
  nextEnd: number,
  changes: IncrementalItemChange[],
  maxChanges: number
): boolean {
  const prevById = new Map<string, AppItem>()
  for (let i = prevStart; i <= prevEnd; i++) {
    const item = prevSlice[i]!
    prevById.set(item.internalId, item)
  }

  for (let i = nextStart; i <= nextEnd; i++) {
    const nextItem = nextSlice[i]!
    const prevItem = prevById.get(nextItem.internalId)
    if (prevItem) {
      prevById.delete(nextItem.internalId)
      if (!sameItemGeometry(prevItem, nextItem)) {
        if (changes.length >= maxChanges) return false
        changes.push({ id: nextItem.internalId, prev: prevItem, next: nextItem })
      }
    } else {
      if (changes.length >= maxChanges) return false
      changes.push({ id: nextItem.internalId, prev: null, next: nextItem })
    }
  }

  for (const prevItem of prevById.values()) {
    if (changes.length >= maxChanges) return false
    changes.push({ id: prevItem.internalId, prev: prevItem, next: null })
  }

  return true
}

/**
 * Diffs two item snapshots up to `maxChanges` geometry-affecting edits/adds/deletes.
 * Returns `null` when changes exceed `maxChanges` (signaling a bulk rebuild).
 */
function diffItemsIncremental(
  prevItems: readonly AppItem[],
  nextItems: readonly AppItem[],
  maxChanges: number
): IncrementalItemChange[] | null {
  const prevLen = prevItems.length
  const nextLen = nextItems.length
  if (Math.abs(prevLen - nextLen) > maxChanges) return null

  const changes: IncrementalItemChange[] = []

  // Fast path: identical array length (covers moves, rotates, scales, and in-place edits).
  if (prevLen === nextLen) {
    let unmatchedPrev: AppItem[] | null = null
    let unmatchedNext: AppItem[] | null = null

    for (let i = 0; i < nextLen; i++) {
      const prevItem = prevItems[i]!
      const nextItem = nextItems[i]!
      if (prevItem === nextItem) continue

      if (prevItem.internalId === nextItem.internalId) {
        if (!sameItemGeometry(prevItem, nextItem)) {
          if (changes.length >= maxChanges) return null
          changes.push({ id: nextItem.internalId, prev: prevItem, next: nextItem })
        }
        continue
      }

      if (!unmatchedPrev) {
        unmatchedPrev = []
        unmatchedNext = []
      }
      if (unmatchedPrev.length >= maxChanges) return null
      unmatchedPrev.push(prevItem)
      unmatchedNext!.push(nextItem)
    }

    if (!unmatchedPrev) return changes
    return reconcileSlices(
      unmatchedPrev,
      0,
      unmatchedPrev.length - 1,
      unmatchedNext!,
      0,
      unmatchedNext!.length - 1,
      changes,
      maxChanges
    )
      ? changes
      : null
  }

  // Length changed (add / delete / paste): trim common pointer-equal prefix and suffix first.
  let prefix = 0
  const minLen = Math.min(prevLen, nextLen)
  while (prefix < minLen && prevItems[prefix] === nextItems[prefix]) {
    prefix++
  }

  let prevEnd = prevLen - 1
  let nextEnd = nextLen - 1
  while (prevEnd >= prefix && nextEnd >= prefix && prevItems[prevEnd] === nextItems[nextEnd]) {
    prevEnd--
    nextEnd--
  }

  return reconcileSlices(
    prevItems,
    prefix,
    prevEnd,
    nextItems,
    prefix,
    nextEnd,
    changes,
    maxChanges
  )
    ? changes
    : null
}

/** 2D coarse-bucket spatial grid over terrain heightfield pixels for O(|dirtyCells| * k) flattening. */
class TerrainFlattenGrid {
  readonly width: number
  readonly height: number
  readonly bucketCols: number
  readonly bucketRows: number
  private readonly buckets: Array<TerrainFlattenEntry[] | null>
  private readonly entriesById = new Map<string, TerrainFlattenEntry>()
  private queryStamp = 0

  constructor(width: number, height: number) {
    this.width = width
    this.height = height
    this.bucketCols = ((Math.max(1, width) - 1) >> TERRAIN_BUCKET_SHIFT) + 1
    this.bucketRows = ((Math.max(1, height) - 1) >> TERRAIN_BUCKET_SHIFT) + 1
    this.buckets = new Array<TerrainFlattenEntry[] | null>(this.bucketCols * this.bucketRows).fill(
      null
    )
  }

  clear(): void {
    if (this.entriesById.size === 0) return
    this.entriesById.clear()
    this.buckets.fill(null)
  }

  remove(internalId: string): DirtyPixelRect | null {
    const entry = this.entriesById.get(internalId)
    if (!entry) return null
    this.entriesById.delete(internalId)
    this.unlinkFromBuckets(entry)
    return {
      ixMin: entry.ixMin,
      ixMax: entry.ixMax,
      iyMin: entry.iyMin,
      iyMax: entry.iyMax,
    }
  }

  upsert(
    obb: GrassFlattenObb,
    ixMin: number,
    ixMax: number,
    iyMin: number,
    iyMax: number
  ): DirtyPixelRect | null {
    const bxMin = ixMin >> TERRAIN_BUCKET_SHIFT
    const bxMax = ixMax >> TERRAIN_BUCKET_SHIFT
    const byMin = iyMin >> TERRAIN_BUCKET_SHIFT
    const byMax = iyMax >> TERRAIN_BUCKET_SHIFT

    const existing = this.entriesById.get(obb.internalId)
    if (existing) {
      const oldRect: DirtyPixelRect = {
        ixMin: existing.ixMin,
        ixMax: existing.ixMax,
        iyMin: existing.iyMin,
        iyMax: existing.iyMax,
      }
      if (
        existing.bxMin === bxMin &&
        existing.bxMax === bxMax &&
        existing.byMin === byMin &&
        existing.byMax === byMax
      ) {
        existing.obb = obb
        existing.ixMin = ixMin
        existing.ixMax = ixMax
        existing.iyMin = iyMin
        existing.iyMax = iyMax
      } else {
        this.unlinkFromBuckets(existing)
        existing.obb = obb
        existing.ixMin = ixMin
        existing.ixMax = ixMax
        existing.iyMin = iyMin
        existing.iyMax = iyMax
        existing.bxMin = bxMin
        existing.bxMax = bxMax
        existing.byMin = byMin
        existing.byMax = byMax
        this.linkIntoBuckets(existing)
      }
      return oldRect
    }

    const entry: TerrainFlattenEntry = {
      obb,
      ixMin,
      ixMax,
      iyMin,
      iyMax,
      bxMin,
      bxMax,
      byMin,
      byMax,
      stamp: 0,
    }
    this.entriesById.set(obb.internalId, entry)
    this.linkIntoBuckets(entry)
    return null
  }

  queryRect(rect: DirtyPixelRect, out: TerrainFlattenEntry[]): void {
    out.length = 0
    if (this.entriesById.size === 0) return

    const bxMin = rect.ixMin >> TERRAIN_BUCKET_SHIFT
    const bxMax = rect.ixMax >> TERRAIN_BUCKET_SHIFT
    const byMin = rect.iyMin >> TERRAIN_BUCKET_SHIFT
    const byMax = rect.iyMax >> TERRAIN_BUCKET_SHIFT
    const stamp = ++this.queryStamp
    const cols = this.bucketCols

    for (let by = byMin; by <= byMax; by++) {
      const rowOff = by * cols
      for (let bx = bxMin; bx <= bxMax; bx++) {
        const bucket = this.buckets[rowOff + bx]
        if (!bucket) continue
        for (let i = 0; i < bucket.length; i++) {
          const entry = bucket[i]!
          if (entry.stamp === stamp) continue
          entry.stamp = stamp
          if (
            entry.ixMax < rect.ixMin ||
            entry.ixMin > rect.ixMax ||
            entry.iyMax < rect.iyMin ||
            entry.iyMin > rect.iyMax
          ) {
            continue
          }
          out.push(entry)
        }
      }
    }
    return
  }

  private linkIntoBuckets(entry: TerrainFlattenEntry): void {
    const cols = this.bucketCols
    for (let by = entry.byMin; by <= entry.byMax; by++) {
      const rowOff = by * cols
      for (let bx = entry.bxMin; bx <= entry.bxMax; bx++) {
        const idx = rowOff + bx
        let bucket = this.buckets[idx]
        if (!bucket) {
          bucket = []
          this.buckets[idx] = bucket
        }
        bucket.push(entry)
      }
    }
  }

  private unlinkFromBuckets(entry: TerrainFlattenEntry): void {
    const cols = this.bucketCols
    for (let by = entry.byMin; by <= entry.byMax; by++) {
      const rowOff = by * cols
      for (let bx = entry.bxMin; bx <= entry.bxMax; bx++) {
        const idx = rowOff + bx
        const bucket = this.buckets[idx]
        if (!bucket) continue
        const pos = bucket.indexOf(entry)
        if (pos !== -1) {
          const last = bucket.pop()!
          if (pos < bucket.length) bucket[pos] = last
          if (bucket.length === 0) this.buckets[idx] = null
        }
      }
    }
  }
}

/** World-space 2D hash grid indexing non-mound flatteners for O(k) mound neighbor queries. */
class MoundFlattenerGrid {
  private readonly cells = new Map<number, MoundFlattenerEntry[]>()
  private readonly entriesById = new Map<string, MoundFlattenerEntry>()
  private queryStamp = 0

  private static cellKey(cx: number, cy: number): number {
    return (cx + MOUND_GRID_CELL_OFFSET) * MOUND_GRID_CELL_STRIDE + (cy + MOUND_GRID_CELL_OFFSET)
  }

  clear(): void {
    this.cells.clear()
    this.entriesById.clear()
  }

  remove(internalId: string): GrassFlattenObb | null {
    const entry = this.entriesById.get(internalId)
    if (!entry) return null
    this.entriesById.delete(internalId)
    this.unlinkFromCells(entry)
    return entry.obb
  }

  upsert(obb: GrassFlattenObb): GrassFlattenObb | null {
    const minCx = Math.floor(obb.aabbMinX / MOUND_GRID_CELL_CM)
    const maxCx = Math.floor(obb.aabbMaxX / MOUND_GRID_CELL_CM)
    const minCy = Math.floor(obb.aabbMinY / MOUND_GRID_CELL_CM)
    const maxCy = Math.floor(obb.aabbMaxY / MOUND_GRID_CELL_CM)

    const existing = this.entriesById.get(obb.internalId)
    if (existing) {
      const prevObb = existing.obb
      if (
        existing.minCx === minCx &&
        existing.maxCx === maxCx &&
        existing.minCy === minCy &&
        existing.maxCy === maxCy
      ) {
        existing.obb = obb
      } else {
        this.unlinkFromCells(existing)
        existing.obb = obb
        existing.minCx = minCx
        existing.maxCx = maxCx
        existing.minCy = minCy
        existing.maxCy = maxCy
        this.linkIntoCells(existing)
      }
      return prevObb
    }

    const entry: MoundFlattenerEntry = {
      obb,
      minCx,
      maxCx,
      minCy,
      maxCy,
      stamp: 0,
    }
    this.entriesById.set(obb.internalId, entry)
    this.linkIntoCells(entry)
    return null
  }

  queryExpanded(
    moundObb: GrassFlattenObb,
    slack: number,
    excludeId: string,
    out: GrassFlattenObb[]
  ): void {
    out.length = 0
    if (this.entriesById.size === 0) return

    const minCx = Math.floor((moundObb.aabbMinX - slack) / MOUND_GRID_CELL_CM)
    const maxCx = Math.floor((moundObb.aabbMaxX + slack) / MOUND_GRID_CELL_CM)
    const minCy = Math.floor((moundObb.aabbMinY - slack) / MOUND_GRID_CELL_CM)
    const maxCy = Math.floor((moundObb.aabbMaxY + slack) / MOUND_GRID_CELL_CM)
    const stamp = ++this.queryStamp

    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const bucket = this.cells.get(MoundFlattenerGrid.cellKey(cx, cy))
        if (!bucket) continue
        for (let i = 0; i < bucket.length; i++) {
          const entry = bucket[i]!
          if (entry.stamp === stamp) continue
          entry.stamp = stamp
          const f = entry.obb
          if (f.internalId === excludeId) continue
          if (obb3dOverlapsWithSlack(f, moundObb, slack)) {
            out.push(f)
          }
        }
      }
    }
  }

  getAll(excludeId: string, out: GrassFlattenObb[]): void {
    out.length = 0
    for (const entry of this.entriesById.values()) {
      if (entry.obb.internalId !== excludeId) out.push(entry.obb)
    }
  }

  private linkIntoCells(entry: MoundFlattenerEntry): void {
    for (let cx = entry.minCx; cx <= entry.maxCx; cx++) {
      for (let cy = entry.minCy; cy <= entry.maxCy; cy++) {
        const key = MoundFlattenerGrid.cellKey(cx, cy)
        let bucket = this.cells.get(key)
        if (!bucket) {
          bucket = []
          this.cells.set(key, bucket)
        }
        bucket.push(entry)
      }
    }
  }

  private unlinkFromCells(entry: MoundFlattenerEntry): void {
    for (let cx = entry.minCx; cx <= entry.maxCx; cx++) {
      for (let cy = entry.minCy; cy <= entry.maxCy; cy++) {
        const key = MoundFlattenerGrid.cellKey(cx, cy)
        const bucket = this.cells.get(key)
        if (!bucket) continue
        const pos = bucket.indexOf(entry)
        if (pos !== -1) {
          const last = bucket.pop()!
          if (pos < bucket.length) bucket[pos] = last
          if (bucket.length === 0) this.cells.delete(key)
        }
      }
    }
  }
}
const GRASS_MOUND_LOD_RANGES: readonly (readonly [number, number])[] = [
  [0, 4200],
  [4200, 9500],
  [9500, 15000],
]
const GRASS_MOUND_FINAL_FADE_BAND_CM = 2000
const DEFAULT_COMPENSATION_SIZES: ScaleCompensationSizes = { sizeX: 100, sizeY: 100 }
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

function toUint8Array(raw: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (raw instanceof Uint8Array) return raw
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw)
  return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
}

function toFloat32Array(raw: ArrayBuffer | ArrayBufferView, floatCount: number): Float32Array {
  const targetLen = Math.max(0, floatCount)
  const out = new Float32Array(targetLen)
  const bytes = toUint8Array(raw)
  const copyBytes = Math.min(bytes.byteLength, targetLen * 4)
  if (copyBytes <= 0) return out
  const aligned = new ArrayBuffer(copyBytes)
  new Uint8Array(aligned).set(bytes.subarray(0, copyBytes))
  out.set(new Float32Array(aligned, 0, Math.floor(copyBytes / 4)))
  return out
}

/** Decompresses a raw DEFLATE stream (RFC 1951) using the Web Streams API. */
export async function inflateDeflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream("deflate-raw") is not available')
  }
  const stream = new DecompressionStream('deflate-raw')
  const writer = stream.writable.getWriter()
  const writePromise = writer.write(bytes as BufferSource).then(() => writer.close())

  const chunks: Uint8Array[] = []
  let totalLength = 0
  const reader = stream.readable.getReader()
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (value) {
        chunks.push(value)
        totalLength += value.byteLength
      }
    }
    await writePromise
  } finally {
    reader.releaseLock()
  }

  const out = new Uint8Array(totalLength)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

/** Extracts tightly packed RGBA8 pixel bytes from any image/canvas/typed-pixel source (including NPOT). */
export function extractImageRgbaBytes(
  source: unknown
): { width: number; height: number; data: Uint8Array } | null {
  if (!source || typeof source !== 'object') return null

  const typed = source as { width?: unknown; height?: unknown; data?: unknown }
  if (typed.data && ArrayBuffer.isView(typed.data)) {
    const width = Number(typed.width) || 0
    const height = Number(typed.height) || 0
    const expected = width * height * 4
    if (width <= 0 || height <= 0 || typed.data.byteLength < expected) return null
    const view = toUint8Array(typed.data)
    const copy = new Uint8Array(expected)
    copy.set(view.subarray(0, expected))
    return { width, height, data: copy }
  }

  const canvasSource = source as CanvasImageSource & {
    naturalWidth?: unknown
    naturalHeight?: unknown
    width?: unknown
    height?: unknown
  }
  let width = 0
  let height = 0
  if (typeof canvasSource.naturalWidth === 'number') {
    width = canvasSource.naturalWidth || Number(canvasSource.width) || 0
    height = Number(canvasSource.naturalHeight) || Number(canvasSource.height) || 0
  } else {
    width = Number(canvasSource.width) || 0
    height = Number(canvasSource.height) || 0
  }
  if (width <= 0 || height <= 0) return null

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
  ctx.drawImage(canvasSource, 0, 0, width, height)
  const imageData = ctx.getImageData(0, 0, width, height)
  const expected = width * height * 4
  const data = new Uint8Array(imageData.data.buffer, imageData.data.byteOffset, expected)
  return { width, height, data }
}

/** 1-pass 4-neighbor RGB dilation into alpha=0 texels so 2D canvas premultiplication never
 * introduces black cutout fringes on alpha-tested 2D array slices. */
function dilateTransparentRgbOnce(rgba: Uint8Array, width: number, height: number): void {
  const copy = new Uint8Array(rgba)
  for (let y = 0; y < height; y++) {
    const rowOff = y * width
    for (let x = 0; x < width; x++) {
      const dst = (rowOff + x) * 4
      if (copy[dst + 3]! > 0) continue

      let nCount = 0
      let nr = 0
      let ng = 0
      let nb = 0
      if (x > 0 && copy[dst - 1]! > 0) {
        nr += copy[dst - 4]!
        ng += copy[dst - 3]!
        nb += copy[dst - 2]!
        nCount++
      }
      if (x + 1 < width && copy[dst + 7]! > 0) {
        nr += copy[dst + 4]!
        ng += copy[dst + 5]!
        nb += copy[dst + 6]!
        nCount++
      }
      if (y > 0) {
        const up = dst - width * 4
        if (copy[up + 3]! > 0) {
          nr += copy[up]!
          ng += copy[up + 1]!
          nb += copy[up + 2]!
          nCount++
        }
      }
      if (y + 1 < height) {
        const dn = dst + width * 4
        if (copy[dn + 3]! > 0) {
          nr += copy[dn]!
          ng += copy[dn + 1]!
          nb += copy[dn + 2]!
          nCount++
        }
      }
      if (nCount > 0) {
        rgba[dst] = Math.round(nr / nCount)
        rgba[dst + 1] = Math.round(ng / nCount)
        rgba[dst + 2] = Math.round(nb / nCount)
      }
    }
  }
}

async function decodeImageBytesToRgba(
  bytes: Uint8Array,
  mimeType: string
): Promise<{ width: number; height: number; data: Uint8Array } | null> {
  if (!mimeType || mimeType === 'image/webp') {
    try {
      const lossless = decodeVp8lRgba(bytes)
      if (lossless) return lossless
    } catch {
      // Fall back to browser decoder if a container uses non-VP8L chunks.
    }
  }
  if (typeof Blob === 'undefined') return null
  const blob = new Blob([bytes as BlobPart], { type: mimeType || 'image/webp' })

  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob, {
      colorSpaceConversion: 'none',
      premultiplyAlpha: 'none',
    })
    try {
      return extractImageRgbaBytes(bitmap)
    } finally {
      if (typeof bitmap.close === 'function') bitmap.close()
    }
  }

  if (
    typeof Image !== 'undefined' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function'
  ) {
    const objectUrl = URL.createObjectURL(blob)
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image()
        el.onload = () => resolve(el)
        el.onerror = () => reject(new Error('Failed to decode terrain field image'))
        el.src = objectUrl
      })
      return extractImageRgbaBytes(img)
    } finally {
      URL.revokeObjectURL(objectUrl)
    }
  }

  return null
}

/** Packs equal-sized RGBA8 slice buffers into a Three.js DataArrayTexture for WebGPU 2D-array slots. */
export function buildDataArrayTextureFromSlices(
  slices: readonly { width: number; height: number; data: Uint8Array }[],
  options: {
    name: string
    srgb: boolean
    wrapU: boolean
    wrapV: boolean
    nearest?: boolean
    noMipmaps?: boolean
    dilateTransparentEdges?: boolean
  }
): DataArrayTexture | null {
  if (slices.length === 0) return null
  const first = slices[0]!
  const { width, height } = first
  if (width <= 0 || height <= 0) return null

  const sliceBytes = width * height * 4
  const depth = slices.length
  const packed = new Uint8Array(sliceBytes * depth)

  for (let z = 0; z < depth; z++) {
    const slice = slices[z]!
    if (slice.width !== width || slice.height !== height || slice.data.byteLength < sliceBytes) {
      return null
    }
    const dst = packed.subarray(z * sliceBytes, (z + 1) * sliceBytes)
    dst.set(slice.data.subarray(0, sliceBytes))
    if (options.dilateTransparentEdges) {
      dilateTransparentRgbOnce(dst, width, height)
    }
  }

  const tex = new DataArrayTexture(packed, width, height, depth)
  tex.name = options.name
  tex.flipY = false
  tex.colorSpace = options.srgb ? SRGBColorSpace : NoColorSpace
  tex.wrapS = options.wrapU ? RepeatWrapping : ClampToEdgeWrapping
  tex.wrapT = options.wrapV ? RepeatWrapping : ClampToEdgeWrapping
  tex.magFilter = options.nearest ? NearestFilter : LinearFilter
  tex.minFilter = options.nearest
    ? NearestFilter
    : options.noMipmaps
      ? LinearFilter
      : LinearMipmapLinearFilter
  tex.generateMipmaps = !options.noMipmaps
  tex.needsUpdate = true
  return tex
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

/** Writes M_inst = (W * S) * T_tuft_three in row-major 3x4 order (12 floats per instance)
 * matching HomeGrassMoundBatchInput.instances: [e0,e4,e8,e12, e1,e5,e9,e13, e2,e6,e10,e14]. */
export function buildMoundInstanceMatrix3x4(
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
  out[offset + 1] = m00 * r01 + m01 * r11 + m02 * r21
  out[offset + 2] = m00 * r02 + m01 * r12 + m02 * r22
  out[offset + 3] = m00 * x + m01 * y + m02 * z + m03

  out[offset + 4] = m10 * r00 + m11 * r10 + m12 * r20
  out[offset + 5] = m10 * r01 + m11 * r11 + m12 * r21
  out[offset + 6] = m10 * r02 + m11 * r12 + m12 * r22
  out[offset + 7] = m10 * x + m11 * y + m12 * z + m13

  out[offset + 8] = m20 * r00 + m21 * r10 + m22 * r20
  out[offset + 9] = m20 * r01 + m21 * r11 + m22 * r21
  out[offset + 10] = m20 * r02 + m21 * r12 + m22 * r22
  out[offset + 11] = m20 * x + m21 * y + m22 * z + m23
}

const scratchGrassWorldMatrix = new Matrix4()
const scratchGrassObbMatrix = new Matrix4()

/** Zero-allocation variant writing a compensated world-space item matrix into `out`. */
export function buildGrassItemWorldMatrixInto(
  item: AppItem,
  out: Matrix4,
  hasModelConfig: boolean,
  info?: GrassFlattenItemInfo | null
): Matrix4 {
  const size = info?.size
  matrixTransform.buildWorldMatrixFromItemInto(item, out, hasModelConfig, size)
  const sizes =
    info?.compensationSizes ??
    (size ? { sizeX: size[0], sizeY: size[1] } : DEFAULT_COMPENSATION_SIZES)
  applyScaleRenderCompensationToWorldMatrixInPlace(out, item, sizes)
  return out
}

/** Builds a world-space item matrix matching useModelMode's ScaleRenderCompensation behavior. */
export function buildGrassItemWorldMatrix(
  item: AppItem,
  hasModelConfig: boolean,
  info?: GrassFlattenItemInfo | null
): Matrix4 {
  return buildGrassItemWorldMatrixInto(item, new Matrix4(), hasModelConfig, info)
}

/** Projects an item's compensated box into an oriented 2D OBB + vertical interval
 * in either world space (ySign = 1) or flipped source terrainField space (ySign = -1). */
export function buildGrassFlattenObb(
  item: AppItem,
  info: GrassFlattenItemInfo,
  ySign: 1 | -1
): GrassFlattenObb | null {
  const sizeX = info.size[0]
  const sizeY = info.size[1]
  const sizeZ = info.size[2]
  if (sizeX <= 0 || sizeY <= 0 || sizeZ <= 0) return null

  const scaleZ = resolvePositiveScaleAxis(item.extra?.Scale?.Z)
  const isTallTree =
    info.categoryId !== undefined &&
    GRASS_FLATTEN_TREE_CATEGORIES.has(info.categoryId) &&
    sizeZ * scaleZ > GRASS_FLATTEN_TREE_MIN_HEIGHT_CM

  const worldMatrix = buildGrassItemWorldMatrixInto(item, scratchGrassObbMatrix, false, info)
  const e = worldMatrix.elements

  // Local box is [-0.5, +0.5] x [-0.5, +0.5] x [0, +1.0]; center is P0 + 0.5 * Ez.
  const cz = e[14]! + 0.5 * e[10]!
  const hz = 0.5 * (Math.abs(e[2]!) + Math.abs(e[6]!) + Math.abs(e[10]!))
  const minZ = cz - hz
  const maxZ = cz + hz

  const e0x = e[0]!
  const e0y = ySign * e[1]!
  const e1x = e[4]!
  const e1y = ySign * e[5]!
  const e2x = e[8]!
  const e2y = ySign * e[9]!

  const len0 = Math.hypot(e0x, e0y)
  const len1 = Math.hypot(e1x, e1y)
  const len2 = Math.hypot(e2x, e2y)

  let ux = 1
  let uy = 0
  if (len0 >= len1 && len0 >= len2 && len0 > 1e-4) {
    ux = e0x / len0
    uy = e0y / len0
  } else if (len1 >= len2 && len1 > 1e-4) {
    ux = e1x / len1
    uy = e1y / len1
  } else if (len2 > 1e-4) {
    ux = e2x / len2
    uy = e2y / len2
  }
  const vx = -uy
  const vy = ux

  let hx =
    0.5 *
    (Math.abs(e0x * ux + e0y * uy) + Math.abs(e1x * ux + e1y * uy) + Math.abs(e2x * ux + e2y * uy))
  let hy =
    0.5 *
    (Math.abs(e0x * vx + e0y * vy) + Math.abs(e1x * vx + e1y * vy) + Math.abs(e2x * vx + e2y * vy))

  if (isTallTree) {
    hx = Math.min(hx, GRASS_FLATTEN_TREE_MAX_HALF_EXTENT_CM)
    hy = Math.min(hy, GRASS_FLATTEN_TREE_MAX_HALF_EXTENT_CM)
  }
  if (hx <= 0 && hy <= 0) return null

  const cx = e[12]! + 0.5 * e[8]!
  const cy = ySign * (e[13]! + 0.5 * e[9]!)
  const aabbHalfX = Math.abs(ux) * hx + Math.abs(vx) * hy
  const aabbHalfY = Math.abs(uy) * hx + Math.abs(vy) * hy

  return {
    internalId: item.internalId,
    gameId: item.gameId,
    cx,
    cy,
    ux,
    uy,
    vx,
    vy,
    hx,
    hy,
    aabbMinX: cx - aabbHalfX,
    aabbMaxX: cx + aabbHalfX,
    aabbMinY: cy - aabbHalfY,
    aabbMaxY: cy + aabbHalfY,
    minZ,
    maxZ,
  }
}

/** Evaluates smooth 2D OBB flatten factor in [0, 1] over signed distance [-20 cm .. +65 cm]. */
function evaluateObbFlattenFactor(obb: GrassFlattenObb, px: number, py: number): number {
  const relX = px - obb.cx
  const relY = py - obb.cy
  const localX = relX * obb.ux + relY * obb.uy
  const localY = relX * obb.vx + relY * obb.vy

  const dx = Math.abs(localX) - obb.hx
  const dy = Math.abs(localY) - obb.hy
  const outside = Math.hypot(dx > 0 ? dx : 0, dy > 0 ? dy : 0)
  const inside = Math.min(dx < 0 ? -dx : 0, dy < 0 ? -dy : 0)
  const signedDist = outside > 0 ? outside : -inside
  if (signedDist >= GRASS_FLATTEN_OUTER_CM) return 1

  const t = clamp01((signedDist - GRASS_FLATTEN_INNER_CM) / GRASS_FLATTEN_SPAN_CM)
  return t * t * (3 - 2 * t)
}

/** Evaluates minimum OBB flatten factor across overlapping neighbor flatteners at tuft world (wx, wy, wz). */
function evaluateMoundTuftFlatten(
  flatteners: readonly GrassFlattenObb[],
  wx: number,
  wy: number,
  wz: number
): number {
  let minFactor = 1
  for (let i = 0; i < flatteners.length; i++) {
    const f = flatteners[i]!
    if (
      f.minZ > wz + GRASS_FLATTEN_ABOVE_TERRAIN_CM ||
      f.maxZ < wz - GRASS_FLATTEN_MOUND_BELOW_CM
    ) {
      continue
    }
    if (
      wx < f.aabbMinX - GRASS_FLATTEN_OUTER_CM ||
      wx > f.aabbMaxX + GRASS_FLATTEN_OUTER_CM ||
      wy < f.aabbMinY - GRASS_FLATTEN_OUTER_CM ||
      wy > f.aabbMaxY + GRASS_FLATTEN_OUTER_CM
    ) {
      continue
    }
    const factor = evaluateObbFlattenFactor(f, wx, wy)
    if (factor < minFactor) {
      minFactor = factor
      if (minFactor < GRASS_FLATTEN_MOUND_CULL_THRESHOLD) return minFactor
    }
  }
  return minFactor
}

/** Applies neighbor OBB flattening to a written 3x4 tuft matrix; returns false if culled. */
function applyMoundTuftFlatten(
  overlapping: readonly GrassFlattenObb[],
  buf: Float32Array,
  offset: number
): boolean {
  const flatten = evaluateMoundTuftFlatten(
    overlapping,
    buf[offset + 3]!,
    buf[offset + 7]!,
    buf[offset + 11]!
  )
  if (flatten < GRASS_FLATTEN_MOUND_CULL_THRESHOLD) return false
  if (flatten < 1) {
    const ft = clamp01(
      (flatten - GRASS_FLATTEN_MOUND_CULL_THRESHOLD) / (1 - GRASS_FLATTEN_MOUND_CULL_THRESHOLD)
    )
    const zScale = 0.25 + 0.75 * (ft * ft * (3 - 2 * ft))
    buf[offset + 2] = buf[offset + 2]! * zScale
    buf[offset + 6] = buf[offset + 6]! * zScale
    buf[offset + 10] = buf[offset + 10]! * zScale
  }
  return true
}

/** Evaluates flattened terrain alpha (0..254) for one heightfield cell, or 255 if unaffected. */
function evaluateTerrainCellFlattenAlpha(
  obb: GrassFlattenObb,
  baseData: Uint8Array,
  pxOff: number,
  cellSrcX: number,
  cellSrcY: number,
  heightOffset: number,
  cachedPosZ: number
): number {
  const hU16 = (baseData[pxOff]! << 8) | baseData[pxOff + 1]!
  if (hU16 === 0) return 255

  const terrainZ = hU16 - heightOffset + cachedPosZ
  if (
    obb.minZ > terrainZ + GRASS_FLATTEN_ABOVE_TERRAIN_CM ||
    obb.maxZ < terrainZ - GRASS_FLATTEN_BELOW_TERRAIN_CM
  ) {
    return 255
  }

  const smooth = evaluateObbFlattenFactor(obb, cellSrcX, cellSrcY)
  if (smooth >= 1) return 255
  const alphaByte = Math.round(smooth * 255)
  return alphaByte >= 255 ? 255 : alphaByte
}

/** Rasterizes oriented 2D furniture OBB footprints into the terrainField RGBA8 alpha channel
 * (255 = full grass, 0 = culled under furniture interior, 1..254 = smooth perimeter press-down).
 * Returns `baseData` directly (zero copy) when no ground-contacting item modifies any cell. */
export function rasterizeTerrainFlattenMask(
  field: Pick<
    HomeGrassTerrainFieldInput,
    'width' | 'height' | 'origin' | 'extent' | 'heightOffset' | 'cachedPosZ' | 'flipY'
  >,
  baseData: Uint8Array,
  items: readonly AppItem[],
  getItemInfo: (gameId: number) => GrassFlattenItemInfo | null
): Uint8Array {
  const { width, height, origin, extent } = field
  if (width < 2 || height < 2 || items.length === 0) return baseData

  const extX = extent[0]
  const extY = extent[1]
  if (extX <= 0 || extY <= 0) return baseData

  const minSrcX = origin[0] - extX
  const minSrcY = origin[1] - extY
  const stepX = (2 * extX) / width
  const stepY = (2 * extY) / height
  const invStepX = 1 / stepX
  const invStepY = 1 / stepY
  const heightOffset = field.heightOffset ?? 32768
  const cachedPosZ = field.cachedPosZ ?? 0
  const ySign: 1 | -1 = field.flipY === false ? 1 : -1

  let out: Uint8Array | null = null

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    const info = getItemInfo(item.gameId)
    if (!info) continue

    const obb = buildGrassFlattenObb(item, info, ySign)
    if (!obb) continue

    const ixMin = Math.max(
      0,
      Math.floor((obb.aabbMinX - GRASS_FLATTEN_MARGIN_CM - minSrcX) * invStepX)
    )
    const ixMax = Math.min(
      width - 1,
      Math.floor((obb.aabbMaxX + GRASS_FLATTEN_MARGIN_CM - minSrcX) * invStepX)
    )
    const iyMin = Math.max(
      0,
      Math.floor((obb.aabbMinY - GRASS_FLATTEN_MARGIN_CM - minSrcY) * invStepY)
    )
    const iyMax = Math.min(
      height - 1,
      Math.floor((obb.aabbMaxY + GRASS_FLATTEN_MARGIN_CM - minSrcY) * invStepY)
    )
    if (ixMin > ixMax || iyMin > iyMax) continue

    for (let iy = iyMin; iy <= iyMax; iy++) {
      const cellSrcY = minSrcY + (iy + 0.5) * stepY
      const rowOffset = iy * width

      for (let ix = ixMin; ix <= ixMax; ix++) {
        const pxOff = (rowOffset + ix) * 4
        const alphaByte = evaluateTerrainCellFlattenAlpha(
          obb,
          baseData,
          pxOff,
          minSrcX + (ix + 0.5) * stepX,
          cellSrcY,
          heightOffset,
          cachedPosZ
        )
        if (alphaByte >= 255) continue

        if (!out) out = new Uint8Array(baseData)
        if (alphaByte < out[pxOff + 3]!) {
          out[pxOff + 3] = alphaByte
        }
      }
    }
  }

  return out ?? baseData
}

function computeTerrainFieldZRange(field: HomeGrassTerrainFieldInput | null): {
  minZ: number
  maxZ: number
} {
  if (!field) return { minZ: Infinity, maxZ: -Infinity }
  const data = field.data
  const heightOffset = field.heightOffset ?? 32768
  const cachedPosZ = field.cachedPosZ ?? 0
  let minZ = Infinity
  let maxZ = -Infinity
  for (let pxOff = 0; pxOff < data.length; pxOff += 4) {
    const hU16 = (data[pxOff]! << 8) | data[pxOff + 1]!
    if (hU16 === 0) continue
    const z = hU16 - heightOffset + cachedPosZ
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
  }
  return { minZ, maxZ }
}

/** Projects an item into terrain-field space and clamps its padded footprint to valid pixel bounds. */
function projectItemToTerrainRect(
  native: LoadedNativeGrassState,
  item: AppItem,
  getItemInfo: (gameId: number) => GrassFlattenItemInfo | null
): {
  obb: GrassFlattenObb
  ixMin: number
  ixMax: number
  iyMin: number
  iyMax: number
} | null {
  const field = native.terrainField
  if (!field || field.width < 2 || field.height < 2) return null
  if (field.extent[0] <= 0 || field.extent[1] <= 0) return null
  if (native.terrainMinZ > native.terrainMaxZ) return null

  const info = getItemInfo(item.gameId)
  if (!info) return null

  const ySign: 1 | -1 = field.flipY === false ? 1 : -1
  const obb = buildGrassFlattenObb(item, info, ySign)
  if (!obb) return null

  if (
    obb.minZ > native.terrainMaxZ + GRASS_FLATTEN_ABOVE_TERRAIN_CM ||
    obb.maxZ < native.terrainMinZ - GRASS_FLATTEN_BELOW_TERRAIN_CM
  ) {
    return null
  }

  const minSrcX = field.origin[0] - field.extent[0]
  const minSrcY = field.origin[1] - field.extent[1]
  const stepX = (2 * field.extent[0]) / field.width
  const stepY = (2 * field.extent[1]) / field.height
  const ixMin = Math.max(0, Math.floor((obb.aabbMinX - GRASS_FLATTEN_MARGIN_CM - minSrcX) / stepX))
  const ixMax = Math.min(
    field.width - 1,
    Math.floor((obb.aabbMaxX + GRASS_FLATTEN_MARGIN_CM - minSrcX) / stepX)
  )
  const iyMin = Math.max(0, Math.floor((obb.aabbMinY - GRASS_FLATTEN_MARGIN_CM - minSrcY) / stepY))
  const iyMax = Math.min(
    field.height - 1,
    Math.floor((obb.aabbMaxY + GRASS_FLATTEN_MARGIN_CM - minSrcY) / stepY)
  )
  if (ixMin > ixMax || iyMin > iyMax) return null

  return { obb, ixMin, ixMax, iyMin, iyMax }
}

function extractFirstGeometry(
  dep: Object3D | undefined,
  ownedGeometries: Set<BufferGeometry>
): BufferGeometry | null {
  if (!dep) return null
  let found: BufferGeometry | null = null
  dep.traverse((node) => {
    if (found || !(node instanceof Mesh)) return
    const geometry = node.geometry
    found = geometry
    ownedGeometries.add(geometry)
    if (!geometry.boundingBox) geometry.computeBoundingBox()
  })
  return found
}

function collectMeshPrimitives(dep: Object3D): PrototypePrimitive[] {
  const primitives: PrototypePrimitive[] = []
  dep.traverse((node) => {
    if (!(node instanceof Mesh)) return
    const geometry = node.geometry
    if (!geometry.boundingBox) geometry.computeBoundingBox()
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
  // FlowerBlue_58 / FlowerWhite_12 store Pivot Painter bytes in COLOR_0 for native shaders;
  // disable vertexColors on WebGL2 MeshStandardMaterial so GLTFLoader's auto-flag never tints albedo.
  material.vertexColors = false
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

function disposeTexturesAndGeometries(
  textures: Iterable<Texture>,
  geometries: Iterable<BufferGeometry>,
  materials: Iterable<Material> = []
) {
  const images = new Set<unknown>()
  for (const texture of textures) {
    if (texture.source?.data) images.add(texture.source.data)
    if (texture.image) images.add(texture.image)
    texture.dispose()
  }
  for (const image of images) {
    if (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) image.close()
  }
  for (const material of materials) material.dispose()
  for (const geometry of geometries) geometry.dispose()
}

function disposeCollectedResources(
  ownedTextures: ReadonlySet<Texture>,
  ownedGeometries: ReadonlySet<BufferGeometry>,
  gltf: GLTF | null,
  extraRoots: readonly Object3D[] = []
) {
  const textures = new Set<Texture>(ownedTextures)
  const materials = new Set<Material>()
  const geometries = new Set<BufferGeometry>(ownedGeometries)

  const collectRoot = (root: Object3D) => {
    collectObjectTextures(root, textures, materials)
    root.traverse((node) => {
      if (node instanceof Mesh) geometries.add(node.geometry)
    })
  }

  if (gltf) collectRoot(gltf.scene)
  for (const dep of extraRoots) collectRoot(dep)

  disposeTexturesAndGeometries(textures, geometries, materials)
}

function disposeSharedHomeGrassAsset(asset: InternalSharedHomeGrassAsset) {
  disposeCollectedResources(asset.ownedTextures, asset.ownedGeometries, asset.gltf, [
    ...asset.prototypeMeshes,
    ...asset.grassProtoMeshes,
  ])
}

function disposeRuntime(runtime: LoadedMoundRuntime) {
  for (const slots of runtime.moundSlots) {
    for (const slot of slots) slot.mesh?.dispose()
  }

  // Runtime-owned textures are cloned wrappers sharing source ImageBitmaps with sharedAsset.
  for (const texture of runtime.ownedTextures) texture.dispose()
  for (const material of runtime.ownedMaterials) material.dispose()

  releaseForegroundSharedHomeGrassAsset(runtime.sharedAsset)
}

async function decodeTerrainField(
  gltf: GLTF,
  spec: HomeGrassTerrainFieldSpec
): Promise<HomeGrassTerrainFieldInput | null> {
  const images = (
    gltf.parser?.json as { images?: Array<{ bufferView?: number; mimeType?: string }> }
  )?.images
  const imageDef = images?.[spec.imageIndex]
  if (!imageDef || typeof imageDef.bufferView !== 'number') return null

  const raw = (await gltf.parser.getDependency('bufferView', imageDef.bufferView)) as
    ArrayBuffer | ArrayBufferView
  const bytes = toUint8Array(raw)
  const decoded = await decodeImageBytesToRgba(bytes, imageDef.mimeType || 'image/webp')
  if (
    !decoded ||
    decoded.width !== spec.width ||
    decoded.height !== spec.height ||
    decoded.data.byteLength < spec.width * spec.height * 4
  ) {
    return null
  }

  return {
    data: decoded.data,
    width: spec.width,
    height: spec.height,
    origin: [spec.originUE[0], spec.originUE[1], spec.originUE[2]] as const,
    extent: [spec.extentUE[0], spec.extentUE[1], spec.extentUE[2]] as const,
    heightOffset: spec.heightOffset ?? 32768,
    cachedPosZ: spec.cachedPosZ ?? 0,
    cellStepCm: spec.cellStepCm,
    placementJitter: spec.placementJitter ?? 1,
    startCullCm: spec.startCullCm,
    endCullCm: spec.endCullCm,
    scaleMin: spec.scaleMin,
    scaleMax: spec.scaleMax,
    scaleZMin: spec.scaleZMin,
    scaleZMax: spec.scaleZMax,
    alignToSurface: spec.alignToSurface ?? true,
    randomRotation: spec.randomRotation ?? true,
    flipY: true,
  }
}

async function buildNativeKernels(
  gltf: GLTF,
  nativeSpec: HomeGrassNativeKernelsExtras,
  ownedTextures: Set<Texture>
): Promise<Record<string, HomeGrassKernelInput>> {
  const rawSources = (await gltf.parser.getDependency(
    'bufferView',
    nativeSpec.shaderSourcesBufferView
  )) as ArrayBuffer | ArrayBufferView
  const sourceBytes = toUint8Array(rawSources)
  const uncompressed =
    nativeSpec.shaderSourcesEncoding === 'deflate-raw-json'
      ? await inflateDeflateRaw(sourceBytes)
      : sourceBytes
  const shaderSources = JSON.parse(new TextDecoder().decode(uncompressed)) as Record<
    string,
    NativeShaderSourceBlob
  >

  const kernelSpecs = Object.values(nativeSpec.kernels ?? {})
  const uniqueTexIndices = new Set<number>()
  for (const spec of kernelSpecs) {
    for (const slot of spec.slots) {
      if (typeof slot.textureIndex === 'number' && slot.textureIndex >= 0) {
        uniqueTexIndices.add(slot.textureIndex)
      }
      if (Array.isArray(slot.arrayTextureIndices)) {
        for (const idx of slot.arrayTextureIndices) {
          if (typeof idx === 'number' && idx >= 0) uniqueTexIndices.add(idx)
        }
      }
    }
  }

  const [loadedTexEntries, paramEntries] = await Promise.all([
    Promise.all(
      Array.from(uniqueTexIndices).map(async (idx) => {
        const tex = (await gltf.parser.getDependency('texture', idx)) as Texture | null
        if (tex) ownedTextures.add(tex)
        return [idx, tex] as const
      })
    ),
    Promise.all(
      kernelSpecs.map(async (spec) => {
        const raw = (await gltf.parser.getDependency('bufferView', spec.paramsBufferView)) as
          ArrayBuffer | ArrayBufferView
        const floatCount = Math.max(spec.paramsFloatCount, spec.uVec4Count * 4)
        return [spec.key, toFloat32Array(raw, floatCount)] as const
      })
    ),
  ])

  const loadedTextures = new Map<number, Texture | null>(loadedTexEntries)
  const paramBuffers = new Map<string, Float32Array>(paramEntries)
  const extractedSliceCache = new Map<
    number,
    { width: number; height: number; data: Uint8Array; fromCanvas: boolean } | null
  >()

  const getSlicePixels = (texIdx: number) => {
    if (extractedSliceCache.has(texIdx)) return extractedSliceCache.get(texIdx) ?? null
    const baseTex = loadedTextures.get(texIdx)
    const img = baseTex?.image as unknown
    const isTyped = Boolean(
      img &&
      typeof img === 'object' &&
      'data' in img &&
      ArrayBuffer.isView((img as { data?: unknown }).data)
    )
    const extracted = img ? extractImageRgbaBytes(img) : null
    const entry = extracted ? { ...extracted, fromCanvas: !isTyped } : null
    extractedSliceCache.set(texIdx, entry)
    return entry
  }

  const kernels: Record<string, HomeGrassKernelInput> = {}
  for (const spec of kernelSpecs) {
    const src = shaderSources[spec.key]
    if (!src?.wgsl) continue

    const orderedSlots = [...spec.slots].sort((a, b) => a.slot - b.slot)
    const compiledSlots: HomeGrassCompiledSlotDesc[] = []
    const kernelSlots: HomeGrassKernelSlotInput[] = []

    for (const slot of orderedSlots) {
      const wrapU = Boolean(slot.samplerFlags & SLOT_SAMPLER_WRAP_U)
      const wrapV = Boolean(slot.samplerFlags & SLOT_SAMPLER_WRAP_V)
      const srgb = Boolean(slot.samplerFlags & SLOT_SAMPLER_SRGB)
      const fallbackKind = (slot.fallbackKind ?? 0) as HomeGrassKernelSlotInput['fallbackKind']
      const fixup = ((slot.fixupCode ?? 0) & 3) as 0 | 1 | 2 | 3

      compiledSlots.push({
        texKind: slot.texKind,
        samplerFlags:
          (wrapU ? SLOT_SAMPLER_WRAP_U : 0) |
          (wrapV ? SLOT_SAMPLER_WRAP_V : 0) |
          (srgb ? SLOT_SAMPLER_SRGB : 0),
        fallbackKind,
      })

      let slotTexture: Texture | DataArrayTexture | null = null
      if (slot.texKind === 1) {
        const indices = slot.arrayTextureIndices?.length
          ? slot.arrayTextureIndices
          : [slot.textureIndex]
        const slices: Array<{ width: number; height: number; data: Uint8Array }> = []
        let anyFromCanvas = false
        for (const idx of indices) {
          const pixels = getSlicePixels(idx)
          if (!pixels) {
            slices.length = 0
            break
          }
          if (pixels.fromCanvas) anyFromCanvas = true
          slices.push(pixels)
        }
        const arrayTex = buildDataArrayTextureFromSlices(slices, {
          name: `${spec.key}-slot${slot.slot}-array`,
          srgb,
          wrapU,
          wrapV,
          nearest: slot.nearest,
          noMipmaps: slot.noMipmaps,
          dilateTransparentEdges: srgb && anyFromCanvas,
        })
        if (arrayTex) {
          ownedTextures.add(arrayTex)
          slotTexture = arrayTex
        }
      } else {
        const baseTex = loadedTextures.get(slot.textureIndex) ?? null
        if (baseTex) {
          const cloned = baseTex.clone()
          cloned.flipY = false
          cloned.mipmaps = []
          cloned.colorSpace = srgb ? SRGBColorSpace : NoColorSpace
          cloned.wrapS = wrapU ? RepeatWrapping : ClampToEdgeWrapping
          cloned.wrapT = wrapV ? RepeatWrapping : ClampToEdgeWrapping
          cloned.magFilter = slot.nearest ? NearestFilter : LinearFilter
          cloned.minFilter = slot.nearest
            ? NearestFilter
            : slot.noMipmaps
              ? LinearFilter
              : LinearMipmapLinearFilter
          cloned.generateMipmaps = !slot.noMipmaps
          cloned.needsUpdate = true
          ownedTextures.add(cloned)
          slotTexture = cloned
        }
      }

      kernelSlots.push({
        texture: slotTexture,
        srgb,
        wrapU,
        wrapV,
        texKind: slot.texKind,
        fixup,
        fallbackKind,
      })
    }

    const compiledKernel: HomeGrassCompiledKernelSpec = {
      key: `home-grass:${spec.key}`,
      kind: spec.kind,
      shadingMode: spec.shadingMode,
      uVec4Count: spec.uVec4Count,
      slots: compiledSlots,
      featureFlags: spec.featureFlags,
      wgsl: src.wgsl,
      ...(src.clipWgsl ? { clipWgsl: src.clipWgsl } : {}),
      ...(src.vsWgsl ? { vsWgsl: src.vsWgsl } : {}),
    }

    kernels[spec.key] = {
      kernel: compiledKernel,
      paramFloats: paramBuffers.get(spec.key) ?? new Float32Array(Math.max(1, spec.uVec4Count) * 4),
      slots: kernelSlots,
      fixupMask: spec.slotFixupMask,
      alphaCutoff: spec.alphaCutoff,
      twoSided: spec.twoSided,
      blendMode: spec.blendMode,
      castsShadow: spec.castsShadow,
      ...(spec.arrayLayer !== undefined ? { arrayLayer: spec.arrayLayer } : {}),
    }
  }

  return kernels
}

function createNativeGrassStateFromShared(
  asset: InternalSharedHomeGrassAsset
): LoadedNativeGrassState | null {
  if (Object.keys(asset.kernels).length === 0) return null

  const flowerBatchSlots: Array<NativeMoundBufferSlot | null> = asset.flowerSlotTemplates.map(
    (tpl) =>
      tpl
        ? {
            id: tpl.id,
            geometry: tpl.geometry,
            kernelKey: tpl.kernelKey,
            minDistCm: 0,
            fadeStartCm: tpl.fadeStartCm,
            fadeEndCm: tpl.fadeEndCm,
            instances: new Float32Array(0),
            capacity: 0,
            instanceCount: 0,
            version: 0,
          }
        : null
  )

  return {
    kernels: asset.kernels,
    terrainField: asset.terrainField,
    terrainMinZ: asset.terrainMinZ,
    terrainMaxZ: asset.terrainMaxZ,
    terrainFieldVersion: 0,
    activeTerrainData: asset.terrainField?.data ?? null,
    terrainWorkingData: null,
    terrainModifiedAlphaCount: 0,
    terrainScratchAlpha: null,
    terrainGrid: asset.terrainField
      ? new TerrainFlattenGrid(asset.terrainField.width, asset.terrainField.height)
      : null,
    terrainGridInitialized: false,
    terrainFullRebuildNeeded: true,
    pendingTerrainDirtyRects: [],
    grassLods: asset.grassLods,
    flowerBatchSlots,
    grassMoundInstances: new Float32Array(0),
    grassMoundCapacity: 0,
    grassMoundCount: 0,
    grassMoundVersion: 0,
    grassMoundBatchSpecs: asset.grassMoundBatchSpecs,
    moundFlattenerGrid: new MoundFlattenerGrid(),
    moundFlattenerGridPopulated: false,
    flowerMoundsInitialized: false,
    grassMoundsInitialized: false,
    flowerFullRebuildNeeded: true,
    grassFullRebuildNeeded: true,
    flowerMounds: new Map(),
    grassMounds: new Map(),
    dirtyFlowerMoundIds: new Set(),
    dirtyFlowerMoundItems: new Map(),
    dirtyGrassMoundIds: new Set(),
    dirtyGrassMoundItems: new Map(),
    emittedOnce: false,
    lastTerrainEnabled: false,
    lastGrassDistance: 'far',
    lastFlowerSuspended: false,
    lastGrassSuspended: false,
  }
}

interface SharedHomeGrassSlot {
  readonly profile: MaterialAssetProfile
  asset: InternalSharedHomeGrassAsset | null
  loadPromise: Promise<InternalSharedHomeGrassAsset> | null
  loadController: AbortController | null
  waiters: number
  foregroundRefs: number
  externalAcquired: boolean
}

const sharedHomeGrassSlots = new Map<MaterialAssetProfile, SharedHomeGrassSlot>()

function resolveDefaultMaterialProfile(): MaterialAssetProfile {
  const pinia = getActivePinia()
  if (!pinia) return 'full'
  return useSettingsStore(pinia).settings.materialAssetProfile
}

function getOrCreateSharedSlot(profile: MaterialAssetProfile): SharedHomeGrassSlot {
  let slot = sharedHomeGrassSlots.get(profile)
  if (!slot) {
    slot = {
      profile,
      asset: null,
      loadPromise: null,
      loadController: null,
      waiters: 0,
      foregroundRefs: 0,
      externalAcquired: false,
    }
    sharedHomeGrassSlots.set(profile, slot)
  }
  return slot
}

function maybeDisposeSharedHomeGrassAsset(asset: InternalSharedHomeGrassAsset | null) {
  if (!asset) return
  const slot = sharedHomeGrassSlots.get(asset.profile)
  if (slot && (slot.foregroundRefs > 0 || slot.externalAcquired)) return
  if (slot && slot.asset === asset) {
    slot.asset = null
    if (!slot.loadPromise && slot.waiters === 0) {
      sharedHomeGrassSlots.delete(slot.profile)
    }
  }
  disposeSharedHomeGrassAsset(asset)
}

function retainForegroundSharedHomeGrassAsset(asset: InternalSharedHomeGrassAsset) {
  const slot = getOrCreateSharedSlot(asset.profile)
  slot.foregroundRefs++
}

function releaseForegroundSharedHomeGrassAsset(asset: InternalSharedHomeGrassAsset) {
  const slot = sharedHomeGrassSlots.get(asset.profile)
  if (slot && slot.foregroundRefs > 0) slot.foregroundRefs--
  maybeDisposeSharedHomeGrassAsset(asset)
}

/** Releases the external (offscreen AI capture) lease on the shared HomeGrass GLB asset.
 * Disposes GPU/CPU resources only when no foreground `useHomeGrass` instance still uses it. */
export function releaseSharedHomeGrassAsset(profile?: MaterialAssetProfile): void {
  if (profile !== undefined) {
    const slot = sharedHomeGrassSlots.get(profile)
    if (!slot) return
    slot.externalAcquired = false
    maybeDisposeSharedHomeGrassAsset(slot.asset)
    return
  }
  for (const slot of [...sharedHomeGrassSlots.values()]) {
    slot.externalAcquired = false
    maybeDisposeSharedHomeGrassAsset(slot.asset)
  }
}

function createAbortError(): DOMException {
  return new DOMException('Aborted', 'AbortError')
}

async function fetchAndParseSharedHomeGrassAsset(
  slot: SharedHomeGrassSlot,
  signal: AbortSignal
): Promise<InternalSharedHomeGrassAsset> {
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder)
  let parsedGltf: GLTF | null = null
  let extraRoots: Object3D[] = []
  const ownedGeometries = new Set<BufferGeometry>()
  const ownedTextures = new Set<Texture>()
  try {
    const { bytes } = await fetchTerrainTierArrayBuffer(
      'home-grass',
      slot.profile,
      HOME_GRASS_QUERY,
      'Home grass GLB',
      signal
    )
    if (signal.aborted) throw createAbortError()

    const gltf = await loader.parseAsync(bytes, '')
    parsedGltf = gltf
    if (signal.aborted) throw createAbortError()

    const extras = (gltf.parser?.json as { extras?: { homeGrass?: HomeGrassExtras } })?.extras
      ?.homeGrass
    if (!extras || extras.version !== 2 || !Array.isArray(extras.prototypes)) {
      throw new Error('Home grass GLB missing extras.homeGrass v2 metadata')
    }

    const grassPrototypes = extras.grassPrototypes ?? []
    const rawMoundEntries = Object.entries(extras.moundPatches ?? {})
    const rawGrassMoundEntries = Object.entries(extras.grassMoundPatches ?? {})
    const depPromises: Promise<unknown>[] = []
    for (const proto of extras.prototypes) {
      depPromises.push(gltf.parser.getDependency('mesh', proto.meshIndex))
    }
    for (const proto of grassPrototypes) {
      depPromises.push(gltf.parser.getDependency('mesh', proto.meshIndex))
    }
    for (const [, patch] of rawMoundEntries) {
      depPromises.push(gltf.parser.getDependency('bufferView', patch.bufferView))
    }
    for (const [, patch] of rawGrassMoundEntries) {
      depPromises.push(gltf.parser.getDependency('bufferView', patch.bufferView))
    }

    const deps = await Promise.all(depPromises)
    let depOffset = 0
    const prototypeMeshes = deps.slice(
      depOffset,
      (depOffset += extras.prototypes.length)
    ) as Object3D[]
    const grassProtoMeshes = deps.slice(
      depOffset,
      (depOffset += grassPrototypes.length)
    ) as Object3D[]
    extraRoots = [...prototypeMeshes, ...grassProtoMeshes]
    const patchEntries = rawMoundEntries.map(([itemId, patch], idx) => {
      const raw = deps[depOffset + idx] as ArrayBuffer | ArrayBufferView
      return [itemId, decodeMoundPatchBuffer(raw, patch.count)] as const
    })
    depOffset += rawMoundEntries.length
    const grassPatchEntries = rawGrassMoundEntries.map(([itemId, patch], idx) => {
      const raw = deps[depOffset + idx] as ArrayBuffer | ArrayBufferView
      return [itemId, decodeMoundPatchBuffer(raw, patch.count)] as const
    })

    if (signal.aborted) throw createAbortError()

    // Build native kernels BEFORE any WebGL2 material clone mutates material.map mipmaps.
    let kernels: Record<string, HomeGrassKernelInput> = {}
    let terrainField: HomeGrassTerrainFieldInput | null = null
    if (extras.nativeKernels) {
      const [loadedKernels, loadedField] = await Promise.all([
        buildNativeKernels(gltf, extras.nativeKernels, ownedTextures),
        extras.terrainField ? decodeTerrainField(gltf, extras.terrainField) : Promise.resolve(null),
      ])
      kernels = loadedKernels
      terrainField = loadedField
    }

    if (signal.aborted) throw createAbortError()

    const hasKernels = Object.keys(kernels).length > 0
    const grassLods: HomeGrassLodMeshInput[] = []
    if (hasKernels) {
      const indexedGrassLods = (extras.grassPrototypes ?? [])
        .map((spec, idx) => ({ spec, dep: grassProtoMeshes[idx] }))
        .sort((a, b) => a.spec.lod - b.spec.lod)
      for (const { spec, dep } of indexedGrassLods) {
        if (!kernels[spec.kernelKey]) continue
        const geometry = extractFirstGeometry(dep, ownedGeometries)
        if (!geometry) continue
        grassLods.push({
          geometry,
          kernelKey: spec.kernelKey,
          minDistCm: spec.minDistCm,
          maxDistCm: spec.maxDistCm,
        })
      }
    }

    const flowerSlotTemplates: Array<HomeGrassFlowerSlotTemplate | null> = hasKernels
      ? extras.prototypes.map((proto, k) => {
          const kernelKey = proto.kernelKey ?? proto.kind
          if (!kernels[kernelKey]) return null
          const geometry = extractFirstGeometry(prototypeMeshes[k], ownedGeometries)
          if (!geometry) return null
          return {
            id: `flower-mound-${k}`,
            geometry,
            kernelKey,
            fadeStartCm: proto.fadeStartCm,
            fadeEndCm: proto.fadeEndCm,
          }
        })
      : []

    const grassMoundBatchSpecs: NativeGrassMoundLodSpec[] = grassLods.map((lod, idx) => {
      const isLast = idx === grassLods.length - 1
      const range = GRASS_MOUND_LOD_RANGES[idx]
      const minDistCm = range ? range[0] : lod.minDistCm
      const fadeEndCm = range ? range[1] : lod.maxDistCm
      const fadeStartCm = isLast
        ? Math.max(minDistCm, fadeEndCm - GRASS_MOUND_FINAL_FADE_BAND_CM)
        : Math.max(minDistCm, fadeEndCm - 1)
      return {
        id: `grass-mound-lod-${idx}`,
        geometry: lod.geometry,
        kernelKey: lod.kernelKey,
        minDistCm,
        fadeStartCm,
        fadeEndCm,
      }
    })

    const { minZ: terrainMinZ, maxZ: terrainMaxZ } = computeTerrainFieldZRange(terrainField)
    const moundPatches = new Map<string, DecodedMoundPatch>(patchEntries)
    const grassMoundPatches = new Map<string, DecodedMoundPatch>(grassPatchEntries)

    if (slot.waiters === 0 || signal.aborted) {
      throw createAbortError()
    }

    const asset: InternalSharedHomeGrassAsset = {
      profile: slot.profile,
      kernels,
      hasMoundPatches: moundPatches.size > 0 || grassMoundPatches.size > 0,
      gltf,
      extras,
      prototypeMeshes,
      grassProtoMeshes,
      moundPatches,
      grassMoundPatches,
      terrainField,
      terrainMinZ,
      terrainMaxZ,
      grassLods,
      flowerSlotTemplates,
      grassMoundBatchSpecs,
      ownedGeometries,
      ownedTextures,
    }
    parsedGltf = null
    slot.asset = asset
    return asset
  } catch (error) {
    disposeCollectedResources(ownedTextures, ownedGeometries, parsedGltf, extraRoots)
    throw error
  } finally {
    if (slot.loadController?.signal === signal) {
      slot.loadController = null
      slot.loadPromise = null
    }
  }
}

function loadSharedHomeGrassAssetInternal(
  profile: MaterialAssetProfile,
  signal?: AbortSignal
): Promise<InternalSharedHomeGrassAsset> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'))
  }
  const slot = getOrCreateSharedSlot(profile)
  if (slot.asset) {
    return Promise.resolve(slot.asset)
  }

  slot.waiters++
  if (!slot.loadPromise) {
    const controller = new AbortController()
    slot.loadController = controller
    slot.loadPromise = fetchAndParseSharedHomeGrassAsset(slot, controller.signal)
  }
  const activeLoad = slot.loadPromise

  return new Promise<InternalSharedHomeGrassAsset>((resolve, reject) => {
    let settled = false
    const releaseWaiter = () => {
      slot.waiters--
      if (slot.waiters === 0 && slot.loadController) {
        slot.loadController.abort()
        slot.loadController = null
        slot.loadPromise = null
      }
      if (
        !slot.asset &&
        !slot.loadPromise &&
        slot.waiters === 0 &&
        slot.foregroundRefs === 0 &&
        !slot.externalAcquired
      ) {
        sharedHomeGrassSlots.delete(slot.profile)
      }
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      releaseWaiter()
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    activeLoad.then(
      (asset) => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', onAbort)
        releaseWaiter()
        resolve(asset)
      },
      (error) => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', onAbort)
        releaseWaiter()
        reject(error)
      }
    )
  })
}

/** Acquires the singleton shared `home-grass.glb` asset for a material profile.
 * Shares parsed geometries, textures, kernels, and mound patches with zero duplicate fetches. */
export async function acquireSharedHomeGrassAsset(
  signal?: AbortSignal,
  profile?: MaterialAssetProfile
): Promise<SharedHomeGrassAsset | null> {
  if (signal?.aborted) return null
  const targetProfile = profile ?? resolveDefaultMaterialProfile()
  try {
    const asset = await loadSharedHomeGrassAssetInternal(targetProfile, signal)
    if (signal?.aborted) {
      maybeDisposeSharedHomeGrassAsset(asset)
      return null
    }
    for (const other of [...sharedHomeGrassSlots.values()]) {
      if (other.profile !== targetProfile && other.externalAcquired) {
        other.externalAcquired = false
        maybeDisposeSharedHomeGrassAsset(other.asset)
      }
    }
    getOrCreateSharedSlot(targetProfile).externalAcquired = true
    return asset
  } catch (error) {
    if (!signal?.aborted) {
      console.warn('[HomeGrass] Failed to acquire shared asset:', error)
    }
    return null
  }
}

function populateMoundFlattenerGridFromItems(
  grid: MoundFlattenerGrid,
  items: readonly AppItem[],
  moundPatches: ReadonlyMap<string, DecodedMoundPatch>,
  grassMoundPatches: ReadonlyMap<string, DecodedMoundPatch>,
  getItemInfo: (gameId: number) => GrassFlattenItemInfo | null
) {
  grid.clear()
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    const gid = String(item.gameId)
    // Do not flatten adjacent terrain hills/flower mounds against each other's 50-100m bounding boxes.
    if (moundPatches.has(gid) || grassMoundPatches.has(gid)) continue
    const info = getItemInfo(item.gameId)
    if (!info) continue
    const obb = buildGrassFlattenObb(item, info, 1)
    if (obb) grid.upsert(obb)
  }
}

function queryMoundFlattenersFromGrid(
  grid: MoundFlattenerGrid,
  moundItem: AppItem,
  moundObb: GrassFlattenObb | null,
  out: GrassFlattenObb[]
) {
  if (moundObb) {
    grid.queryExpanded(
      moundObb,
      GRASS_FLATTEN_MARGIN_CM + GRASS_FLATTEN_MOUND_OVERLAP_SLACK_CM,
      moundItem.internalId,
      out
    )
  } else {
    grid.getAll(moundItem.internalId, out)
  }
}

function writeFlowerMoundTufts(
  worldMatrix: Matrix4,
  patch: DecodedMoundPatch,
  overlapping: readonly GrassFlattenObb[],
  buffers: readonly (Float32Array | null)[],
  writeCounts: Uint32Array
) {
  const slotCount = buffers.length
  const hasOverlap = overlapping.length > 0
  const { count, positions, quaternions, scaleXY, scaleZ, kindIndex } = patch

  for (let j = 0; j < count; j++) {
    const k = kindIndex[j]!
    const buf = k < slotCount ? buffers[k] : null
    if (!buf) continue

    const instIdx = writeCounts[k]!
    const offset = instIdx * MOUND_ROW_MAJOR_FLOATS
    const posOffset = j * 3
    const quatOffset = j * 4

    buildMoundInstanceMatrix3x4(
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
      buf,
      offset
    )

    if (hasOverlap && !applyMoundTuftFlatten(overlapping, buf, offset)) {
      continue
    }

    writeCounts[k] = instIdx + 1
  }
}

function writeGrassMoundTufts(
  worldMatrix: Matrix4,
  patch: DecodedMoundPatch,
  overlapping: readonly GrassFlattenObb[],
  dst: Float32Array,
  startWriteIdx: number
): number {
  const hasOverlap = overlapping.length > 0
  const { count, positions, quaternions, scaleXY, scaleZ } = patch
  let writeIdx = startWriteIdx

  for (let j = 0; j < count; j++) {
    const offset = writeIdx * MOUND_ROW_MAJOR_FLOATS
    const posOffset = j * 3
    const quatOffset = j * 4

    buildMoundInstanceMatrix3x4(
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
      dst,
      offset
    )

    if (hasOverlap && !applyMoundTuftFlatten(overlapping, dst, offset)) {
      continue
    }

    writeIdx++
  }

  return writeIdx
}

function terrainGrassInputs(
  native: Pick<InternalSharedHomeGrassAsset, 'terrainField' | 'grassLods'>,
  tier: HomeGrassDistancePreference,
  data?: Uint8Array | null,
  version?: number
) {
  const tierConfig = tier === 'off' ? null : HOME_GRASS_DISTANCE_CONFIGS[tier]

  const terrainField: HomeGrassTerrainFieldInput | null = native.terrainField
    ? {
        ...native.terrainField,
        data: data ?? native.terrainField.data,
        version,
        ...(tierConfig
          ? { startCullCm: tierConfig.startCullCm, endCullCm: tierConfig.endCullCm }
          : {}),
      }
    : null

  const grassLods: readonly HomeGrassLodMeshInput[] = tierConfig
    ? native.grassLods.map((lod, idx) => {
        const range = tierConfig.lodRanges[idx]
        if (!range) return lod
        return {
          geometry: lod.geometry,
          kernelKey: lod.kernelKey,
          minDistCm: range[0],
          maxDistCm: range[1],
        }
      })
    : native.grassLods

  return { terrainField, grassLods }
}

export function buildOffscreenGrassPayload(
  asset: SharedHomeGrassAsset,
  items: readonly AppItem[],
  getItemInfo: ((gameId: number) => GrassFlattenItemInfo | null) | undefined,
  distance: HomeGrassDistancePreference
): HomeGrassPayload {
  const mounds = buildOffscreenSchemeMoundPayload(asset, items, getItemInfo)
  const native = asset as InternalSharedHomeGrassAsset
  const field = native.terrainField
  if (!field || distance === 'off') return mounds
  // Never borrow the active viewport's flatten mask, drag exclusions or camera culling.
  const data = getItemInfo
    ? rasterizeTerrainFlattenMask(field, field.data, items, getItemInfo)
    : field.data
  return { ...mounds, terrainEnabled: true, ...terrainGrassInputs(native, distance, data) }
}

/** Builds a standalone WebGPU mound-only payload for offscreen scheme captures using shared asset
 * geometries and kernels, applying neighbor item flattening via `MoundFlattenerGrid`. */
export function buildOffscreenSchemeMoundPayload(
  asset: SharedHomeGrassAsset,
  items: readonly AppItem[],
  getItemInfo?: (gameId: number) => GrassFlattenItemInfo | null
): HomeGrassPayload {
  const internal = asset as Partial<InternalSharedHomeGrassAsset>
  const moundPatches = internal.moundPatches
  const grassMoundPatches = internal.grassMoundPatches
  const flowerSlotTemplates = internal.flowerSlotTemplates ?? []
  const grassMoundBatchSpecs = internal.grassMoundBatchSpecs ?? []

  if (!asset.hasMoundPatches || items.length === 0 || !moundPatches || !grassMoundPatches) {
    return markRaw({
      terrainEnabled: false,
      terrainField: null,
      grassLods: [],
      moundBatches: [],
      kernels: asset.kernels,
    })
  }

  const flowerItems: Array<{ item: AppItem; patch: DecodedMoundPatch }> = []
  const grassItems: Array<{ item: AppItem; patch: DecodedMoundPatch }> = []
  const slotCount = flowerSlotTemplates.length
  const flowerMaxCounts = new Uint32Array(slotCount)
  let grassMaxCount = 0

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    const gid = String(item.gameId)
    const flowerPatch = moundPatches.get(gid)
    if (flowerPatch && flowerPatch.count > 0 && slotCount > 0) {
      flowerItems.push({ item, patch: flowerPatch })
      const kinds = flowerPatch.kindIndex
      for (let j = 0; j < flowerPatch.count; j++) {
        const k = kinds[j]!
        if (k < slotCount && flowerSlotTemplates[k]) {
          flowerMaxCounts[k] = flowerMaxCounts[k]! + 1
        }
      }
    }
    const grassPatch = grassMoundPatches.get(gid)
    if (grassPatch && grassPatch.count > 0 && grassMoundBatchSpecs.length > 0) {
      grassItems.push({ item, patch: grassPatch })
      grassMaxCount += grassPatch.count
    }
  }

  if (flowerItems.length === 0 && grassItems.length === 0) {
    return markRaw({
      terrainEnabled: false,
      terrainField: null,
      grassLods: [],
      moundBatches: [],
      kernels: asset.kernels,
    })
  }

  let flattenerGrid: MoundFlattenerGrid | null = null
  if (getItemInfo) {
    flattenerGrid = new MoundFlattenerGrid()
    populateMoundFlattenerGridFromItems(
      flattenerGrid,
      items,
      moundPatches,
      grassMoundPatches,
      getItemInfo
    )
  }

  const scratchOverlap: GrassFlattenObb[] = []
  const queryOverlap = (item: AppItem) => {
    scratchOverlap.length = 0
    if (!flattenerGrid || !getItemInfo) return
    const info = getItemInfo(item.gameId)
    const moundObb = info ? buildGrassFlattenObb(item, info, 1) : null
    queryMoundFlattenersFromGrid(flattenerGrid, item, moundObb, scratchOverlap)
  }

  const moundBatches: HomeGrassMoundBatchInput[] = []

  if (flowerItems.length > 0) {
    const buffers: Array<Float32Array | null> = new Array(slotCount).fill(null)
    const writeCounts = new Uint32Array(slotCount)
    for (let k = 0; k < slotCount; k++) {
      if (flowerMaxCounts[k]! > 0) {
        buffers[k] = new Float32Array(flowerMaxCounts[k]! * MOUND_ROW_MAJOR_FLOATS)
      }
    }

    for (let i = 0; i < flowerItems.length; i++) {
      const { item, patch } = flowerItems[i]!
      const worldMatrix = buildGrassItemWorldMatrixInto(
        item,
        scratchGrassWorldMatrix,
        true,
        getItemInfo?.(item.gameId)
      )
      queryOverlap(item)
      writeFlowerMoundTufts(worldMatrix, patch, scratchOverlap, buffers, writeCounts)
    }

    for (let k = 0; k < slotCount; k++) {
      const tpl = flowerSlotTemplates[k]
      const buf = buffers[k]
      const finalCount = writeCounts[k]!
      if (!tpl || !buf || finalCount === 0) continue
      moundBatches.push({
        id: tpl.id,
        geometry: tpl.geometry,
        kernelKey: tpl.kernelKey,
        instances: buf.subarray(0, finalCount * MOUND_ROW_MAJOR_FLOATS),
        instanceCount: finalCount,
        version: 1,
        minDistCm: 0,
        fadeStartCm: tpl.fadeStartCm,
        fadeEndCm: tpl.fadeEndCm,
        visible: true,
      })
    }
  }

  if (grassItems.length > 0 && grassMaxCount > 0) {
    const dst = new Float32Array(grassMaxCount * MOUND_ROW_MAJOR_FLOATS)
    let writeIdx = 0

    for (let i = 0; i < grassItems.length; i++) {
      const { item, patch } = grassItems[i]!
      const worldMatrix = buildGrassItemWorldMatrixInto(
        item,
        scratchGrassWorldMatrix,
        true,
        getItemInfo?.(item.gameId)
      )
      queryOverlap(item)
      writeIdx = writeGrassMoundTufts(worldMatrix, patch, scratchOverlap, dst, writeIdx)
    }

    if (writeIdx > 0) {
      const packed = dst.subarray(0, writeIdx * MOUND_ROW_MAJOR_FLOATS)
      for (const spec of grassMoundBatchSpecs) {
        moundBatches.push({
          id: spec.id,
          geometry: spec.geometry,
          kernelKey: spec.kernelKey,
          instances: packed,
          instanceCount: writeIdx,
          version: 1,
          minDistCm: spec.minDistCm,
          fadeStartCm: spec.fadeStartCm,
          fadeEndCm: spec.fadeEndCm,
          visible: true,
        })
      }
    }
  }

  return markRaw({
    terrainEnabled: false,
    terrainField: null,
    grassLods: [],
    moundBatches,
    kernels: asset.kernels,
  })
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

/** Lightweight GPU-instanced 3D lawn & foliage mound provider (WebGPU native pass + WebGL2 fallback). */
export function useHomeGrass(options: UseHomeGrassOptions) {
  const grassObject = shallowRef<Group | null>(null)
  const webgpuGrassPayload = shallowRef<HomeGrassPayload | null>(null)
  const error = shallowRef<string | null>(null)

  const active = options.enabled
  const effectiveTerrainEnabled = computed(
    () =>
      Boolean(options.terrainEnabled?.value) && (options.grassDistance?.value ?? 'far') !== 'off'
  )
  const shouldLoad = computed(
    () => active.value && (options.items.value.length > 0 || effectiveTerrainEnabled.value)
  )

  let runtime: LoadedMoundRuntime | null = null
  let controller: AbortController | null = null
  let generation = 0
  let moundPrepGeneration = 0
  let pendingPrep = false
  let disposed = false
  let legacyDirty = true
  let nativeFlowerDirty = true
  let nativeGrassDirty = true
  let terrainFlattenDirty = true
  let legacySyncedItems: readonly AppItem[] | null = null
  let nativeFlowerSyncedItems: readonly AppItem[] | null = null
  let nativeGrassSyncedItems: readonly AppItem[] | null = null
  let deferredFlattenHandle: number | null = null
  let deferredFlattenUsesRic = false

  function cancelDeferredTerrainFlatten() {
    if (deferredFlattenHandle === null) return
    if (deferredFlattenUsesRic && typeof cancelIdleCallback === 'function') {
      cancelIdleCallback(deferredFlattenHandle)
    } else {
      clearTimeout(deferredFlattenHandle)
    }
    deferredFlattenHandle = null
    deferredFlattenUsesRic = false
  }

  function scheduleDeferredTerrainFlatten(rt: LoadedMoundRuntime, delayMs = 0) {
    cancelDeferredTerrainFlatten()
    const run = () => {
      deferredFlattenHandle = null
      deferredFlattenUsesRic = false
      if (disposed || runtime !== rt || !active.value || !rt.native) return
      if (options.suspended?.value) return

      const native = rt.native
      const items = options.items.value
      const flowerSuspended = isFlowerSuspended(rt)
      const grassSuspended = isGrassMoundSuspended(rt)
      const needFlowerFull =
        !flowerSuspended &&
        (native.flowerFullRebuildNeeded ||
          (!native.flowerMoundsInitialized &&
            (nativeFlowerDirty || items !== nativeFlowerSyncedItems)))
      const needFlowerInc =
        !flowerSuspended && !needFlowerFull && native.dirtyFlowerMoundIds.size > 0
      const needGrassFull =
        !grassSuspended &&
        (native.grassFullRebuildNeeded ||
          (!native.grassMoundsInitialized &&
            (nativeGrassDirty || items !== nativeGrassSyncedItems)))
      const needGrassInc = !grassSuspended && !needGrassFull && native.dirtyGrassMoundIds.size > 0

      let changed =
        native.lastFlowerSuspended !== flowerSuspended ||
        native.lastGrassSuspended !== grassSuspended

      if (needFlowerFull) {
        if (rebuildNativeFlowerMoundsFull(rt, items)) changed = true
      } else if (needFlowerInc) {
        if (applyDirtyFlowerMounds(rt, items)) changed = true
      }

      if (needGrassFull) {
        if (rebuildNativeGrassMoundsFull(rt, items)) changed = true
      } else if (needGrassInc) {
        if (applyDirtyGrassMounds(rt, items)) changed = true
      }

      if (effectiveTerrainEnabled.value) {
        if (
          native.terrainFullRebuildNeeded ||
          (!native.terrainGridInitialized && terrainFlattenDirty)
        ) {
          if (rebuildTerrainFlattenFull(rt, items)) changed = true
        } else if (native.pendingTerrainDirtyRects.length > 0 || terrainFlattenDirty) {
          if (applyTerrainFlattenDirtyRects(rt)) changed = true
        }
      }

      if (changed) {
        native.lastFlowerSuspended = flowerSuspended
        native.lastGrassSuspended = grassSuspended
        webgpuGrassPayload.value = buildWebGpuPayload(rt, flowerSuspended, grassSuspended)
        if (options.webgpuActive?.value !== false) {
          options.invalidate()
        }
      }
    }
    if (delayMs > 0) {
      deferredFlattenUsesRic = false
      deferredFlattenHandle = setTimeout(run, delayMs) as unknown as number
    } else if (typeof requestIdleCallback === 'function') {
      deferredFlattenUsesRic = true
      deferredFlattenHandle = requestIdleCallback(run, { timeout: 120 })
    } else {
      deferredFlattenUsesRic = false
      deferredFlattenHandle = setTimeout(run, 16) as unknown as number
    }
  }

  function isLegacySuppressedByWebGpu(): boolean {
    return Boolean(options.webgpuActive?.value) && webgpuGrassPayload.value !== null
  }

  function isCategorySuspended(
    activeIds: ReadonlySet<string>,
    patchMap: ReadonlyMap<string, DecodedMoundPatch>,
    hasActive: boolean,
    isDirty: boolean,
    syncedRef: readonly AppItem[] | null
  ): boolean {
    if (!options.suspended?.value) return false

    const ids = options.suspendedItemIds?.value
    if (!ids) return true
    if (ids.size === 0) return false

    if (isDirty || options.items.value !== syncedRef) {
      const items = options.items.value
      for (let i = 0; i < items.length; i++) {
        const item = items[i]!
        if (ids.has(item.internalId) && patchMap.has(String(item.gameId))) {
          return true
        }
      }
      return false
    }

    if (!hasActive) return false

    if (ids.size <= activeIds.size) {
      for (const id of ids) {
        if (activeIds.has(id)) return true
      }
    } else {
      for (const id of activeIds) {
        if (ids.has(id)) return true
      }
    }

    return false
  }

  function isFlowerSuspended(rt: LoadedMoundRuntime): boolean {
    const syncedRef = rt.native ? nativeFlowerSyncedItems : legacySyncedItems
    const isDirty = rt.native ? nativeFlowerDirty : legacyDirty
    return isCategorySuspended(
      rt.activeFlowerItemIds,
      rt.moundPatches,
      rt.hasActiveFlowerMounds,
      isDirty,
      syncedRef
    )
  }

  function isGrassMoundSuspended(rt: LoadedMoundRuntime): boolean {
    return isCategorySuspended(
      rt.activeGrassMoundItemIds,
      rt.grassMoundPatches,
      rt.hasActiveGrassMounds,
      nativeGrassDirty,
      nativeGrassSyncedItems
    )
  }

  function ensureLegacyMoundSlots(rt: LoadedMoundRuntime) {
    if (rt.legacySlotsBuilt) return
    rt.legacySlotsBuilt = true

    const processedMipTextures = new Set<Texture>()
    const shadingQuality = options.shadingQuality.value
    const antialias = options.antialias.value
    const fadeScale = shadingQuality === 'performance' ? MOUND_PERF_FADE_SCALE : 1

    for (let k = 0; k < rt.extras.prototypes.length; k++) {
      const protoSpec = rt.extras.prototypes[k]!
      const dep = rt.prototypeMeshes[k]
      const primitives = dep ? collectMeshPrimitives(dep) : []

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
          rt.moundCamUniform,
          fadeUniform,
          rt.ownedMaterials,
          rt.ownedTextures,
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
      rt.moundSlots.push(slotsForKind)
    }
  }

  function syncFadeRanges(rt: LoadedMoundRuntime) {
    if (!rt.legacySlotsBuilt) return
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

  function rebuildLegacyMoundInstances(
    rt: LoadedMoundRuntime,
    items: readonly AppItem[]
  ): { hasActiveMounds: boolean; pending: PendingMoundMesh[] } {
    const protoCount = rt.moundSlots.length
    const counts = new Uint32Array(protoCount)

    // First pass: count instances per prototype kind so we resize each InstancedMesh at most once.
    rt.activeFlowerItemIds.clear()
    const matchedItems: Array<{ item: AppItem; patch: DecodedMoundPatch }> = []
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!
      const patch = rt.moundPatches.get(String(item.gameId))
      if (!patch || patch.count === 0) continue
      rt.activeFlowerItemIds.add(item.internalId)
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
      const worldMatrix = buildGrassItemWorldMatrixInto(
        item,
        scratchGrassWorldMatrix,
        true,
        options.getItemInfo?.(item.gameId)
      )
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

  const scratchMoundFlatteners: GrassFlattenObb[] = []
  const scratchTerrainEntries: TerrainFlattenEntry[] = []

  function populateMoundFlattenerGrid(rt: LoadedMoundRuntime, items: readonly AppItem[]) {
    const native = rt.native
    if (!native) return
    const getItemInfo = options.getItemInfo
    if (!getItemInfo) {
      native.moundFlattenerGrid.clear()
      native.moundFlattenerGridPopulated = false
      return
    }
    populateMoundFlattenerGridFromItems(
      native.moundFlattenerGrid,
      items,
      rt.moundPatches,
      rt.grassMoundPatches,
      getItemInfo
    )
    native.moundFlattenerGridPopulated = true
  }

  function queryMoundFlatteners(
    native: LoadedNativeGrassState,
    moundItem: AppItem,
    moundObb: GrassFlattenObb | null,
    out: GrassFlattenObb[]
  ) {
    if (!native.moundFlattenerGridPopulated) {
      out.length = 0
      return
    }
    queryMoundFlattenersFromGrid(native.moundFlattenerGrid, moundItem, moundObb, out)
  }

  function buildCachedFlowerMound(
    native: LoadedNativeGrassState,
    item: AppItem,
    patch: DecodedMoundPatch,
    moundObb: GrassFlattenObb | null,
    overlapping: readonly GrassFlattenObb[]
  ): CachedFlowerMound {
    const slotCount = native.flowerBatchSlots.length
    const maxPerKind = new Uint32Array(slotCount)
    const { count, kindIndex } = patch

    for (let j = 0; j < count; j++) {
      const k = kindIndex[j]!
      if (k < slotCount && native.flowerBatchSlots[k]) {
        maxPerKind[k] = maxPerKind[k]! + 1
      }
    }

    const tempBuffers: Array<Float32Array | null> = new Array(slotCount).fill(null)
    const kindCounts = new Uint32Array(slotCount)
    for (let k = 0; k < slotCount; k++) {
      if (maxPerKind[k]! > 0) {
        tempBuffers[k] = new Float32Array(maxPerKind[k]! * MOUND_ROW_MAJOR_FLOATS)
      }
    }

    const worldMatrix = buildGrassItemWorldMatrixInto(
      item,
      scratchGrassWorldMatrix,
      true,
      options.getItemInfo?.(item.gameId)
    )
    writeFlowerMoundTufts(worldMatrix, patch, overlapping, tempBuffers, kindCounts)

    const kindMatrices: Array<Float32Array | null> = new Array(slotCount).fill(null)
    for (let k = 0; k < slotCount; k++) {
      const finalCount = kindCounts[k]!
      if (finalCount === 0) continue
      const buf = tempBuffers[k]!
      const neededFloats = finalCount * MOUND_ROW_MAJOR_FLOATS
      kindMatrices[k] = buf.length === neededFloats ? buf : buf.slice(0, neededFloats)
    }

    return { item, patch, obb: moundObb, kindMatrices, kindCounts }
  }

  function buildCachedGrassMound(
    item: AppItem,
    patch: DecodedMoundPatch,
    moundObb: GrassFlattenObb | null,
    overlapping: readonly GrassFlattenObb[]
  ): CachedGrassMound {
    const dst = new Float32Array(patch.count * MOUND_ROW_MAJOR_FLOATS)
    const worldMatrix = buildGrassItemWorldMatrixInto(
      item,
      scratchGrassWorldMatrix,
      true,
      options.getItemInfo?.(item.gameId)
    )
    const writeIdx = writeGrassMoundTufts(worldMatrix, patch, overlapping, dst, 0)
    const neededFloats = writeIdx * MOUND_ROW_MAJOR_FLOATS
    const matrices = dst.length === neededFloats ? dst : dst.slice(0, neededFloats)
    return { item, patch, obb: moundObb, matrices, count: writeIdx }
  }

  function syncActiveFlowerMoundMeta(rt: LoadedMoundRuntime) {
    const native = rt.native
    if (!native) return
    rt.activeFlowerItemIds.clear()
    for (const id of native.flowerMounds.keys()) {
      rt.activeFlowerItemIds.add(id)
    }
  }

  function syncActiveGrassMoundMeta(rt: LoadedMoundRuntime) {
    const native = rt.native
    if (!native) return
    rt.activeGrassMoundItemIds.clear()
    for (const id of native.grassMounds.keys()) {
      rt.activeGrassMoundItemIds.add(id)
    }
  }

  function releaseFlattenerGridIfUnused(native: LoadedNativeGrassState) {
    if (
      native.moundFlattenerGridPopulated &&
      native.flowerMounds.size === 0 &&
      native.grassMounds.size === 0
    ) {
      native.moundFlattenerGrid.clear()
      native.moundFlattenerGridPopulated = false
    }
  }

  function repackFlowerBatchSlots(
    rt: LoadedMoundRuntime,
    touchedKinds: Uint8Array | null
  ): boolean {
    const native = rt.native
    if (!native) return false

    const slotCount = native.flowerBatchSlots.length
    let anyChanged = false
    let anyActive = false

    for (let k = 0; k < slotCount; k++) {
      const slot = native.flowerBatchSlots[k]
      if (!slot) continue

      if (touchedKinds && touchedKinds[k] === 0) {
        if (slot.instanceCount > 0) anyActive = true
        continue
      }

      let needed = 0
      for (const mound of native.flowerMounds.values()) {
        needed += mound.kindCounts[k]!
      }

      if (needed === 0) {
        if (slot.instanceCount !== 0) {
          slot.instanceCount = 0
          slot.version++
          anyChanged = true
        }
        continue
      }

      anyActive = true
      if (slot.capacity < needed) {
        const nextCap = Math.max(needed, Math.ceil(slot.capacity * 1.5), 256)
        slot.instances = new Float32Array(nextCap * MOUND_ROW_MAJOR_FLOATS)
        slot.capacity = nextCap
      }

      let cursor = 0
      for (const mound of native.flowerMounds.values()) {
        const mat = mound.kindMatrices[k]
        const count = mound.kindCounts[k]!
        if (!mat || count === 0) continue
        slot.instances.set(mat, cursor * MOUND_ROW_MAJOR_FLOATS)
        cursor += count
      }

      slot.instanceCount = needed
      slot.version++
      anyChanged = true
    }

    rt.hasActiveFlowerMounds = anyActive
    return anyChanged
  }

  function repackGrassMoundBuffer(rt: LoadedMoundRuntime): boolean {
    const native = rt.native
    if (!native) return false

    let totalCount = 0
    for (const mound of native.grassMounds.values()) {
      totalCount += mound.count
    }

    if (totalCount === 0) {
      rt.hasActiveGrassMounds = false
      if (native.grassMoundCount === 0) return false
      native.grassMoundCount = 0
      native.grassMoundVersion++
      return true
    }

    if (native.grassMoundCapacity < totalCount) {
      const nextCap = Math.max(totalCount, Math.ceil(native.grassMoundCapacity * 1.5), 512)
      native.grassMoundInstances = new Float32Array(nextCap * MOUND_ROW_MAJOR_FLOATS)
      native.grassMoundCapacity = nextCap
    }

    let cursor = 0
    const dst = native.grassMoundInstances
    for (const mound of native.grassMounds.values()) {
      if (mound.count === 0) continue
      dst.set(mound.matrices, cursor * MOUND_ROW_MAJOR_FLOATS)
      cursor += mound.count
    }

    native.grassMoundCount = totalCount
    rt.hasActiveGrassMounds = true
    native.grassMoundVersion++
    return true
  }

  function rebuildNativeFlowerMoundsFull(
    rt: LoadedMoundRuntime,
    items: readonly AppItem[]
  ): boolean {
    const native = rt.native
    if (!native) return false

    const matchedItems: Array<{ item: AppItem; patch: DecodedMoundPatch }> = []
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!
      const patch = rt.moundPatches.get(String(item.gameId))
      if (!patch || patch.count === 0) continue
      matchedItems.push({ item, patch })
    }

    native.flowerMounds.clear()
    native.dirtyFlowerMoundIds.clear()
    native.dirtyFlowerMoundItems.clear()
    native.flowerMoundsInitialized = true
    native.flowerFullRebuildNeeded = false
    nativeFlowerDirty = false
    nativeFlowerSyncedItems = items

    if (matchedItems.length > 0 && !native.moundFlattenerGridPopulated && options.getItemInfo) {
      populateMoundFlattenerGrid(rt, items)
    }

    for (let i = 0; i < matchedItems.length; i++) {
      const { item, patch } = matchedItems[i]!
      const info = options.getItemInfo?.(item.gameId)
      const moundObb = info ? buildGrassFlattenObb(item, info, 1) : null
      queryMoundFlatteners(native, item, moundObb, scratchMoundFlatteners)
      const cached = buildCachedFlowerMound(native, item, patch, moundObb, scratchMoundFlatteners)
      native.flowerMounds.set(item.internalId, cached)
    }

    syncActiveFlowerMoundMeta(rt)
    releaseFlattenerGridIfUnused(native)
    return repackFlowerBatchSlots(rt, null)
  }

  function applyDirtyFlowerMounds(rt: LoadedMoundRuntime, items: readonly AppItem[]): boolean {
    const native = rt.native
    if (!native) return false

    const slotCount = native.flowerBatchSlots.length
    const touchedKinds = new Uint8Array(slotCount)
    let anyKindTouched = false

    let hasNewMound = false
    for (const id of native.dirtyFlowerMoundIds) {
      const nextItem = native.dirtyFlowerMoundItems.has(id)
        ? native.dirtyFlowerMoundItems.get(id)!
        : (native.flowerMounds.get(id)?.item ?? null)
      if (nextItem && rt.moundPatches.has(String(nextItem.gameId))) {
        hasNewMound = true
        break
      }
    }
    if (hasNewMound && !native.moundFlattenerGridPopulated && options.getItemInfo) {
      populateMoundFlattenerGrid(rt, items)
    }

    for (const id of native.dirtyFlowerMoundIds) {
      const prevCached = native.flowerMounds.get(id)
      const nextItem = native.dirtyFlowerMoundItems.has(id)
        ? native.dirtyFlowerMoundItems.get(id)!
        : (prevCached?.item ?? null)
      const patch = nextItem ? rt.moundPatches.get(String(nextItem.gameId)) : undefined

      if (!nextItem || !patch || patch.count === 0) {
        if (prevCached) {
          for (let k = 0; k < slotCount; k++) {
            if (prevCached.kindCounts[k]! > 0) {
              touchedKinds[k] = 1
              anyKindTouched = true
            }
          }
          native.flowerMounds.delete(id)
        }
        continue
      }

      const info = options.getItemInfo?.(nextItem.gameId)
      const moundObb = info ? buildGrassFlattenObb(nextItem, info, 1) : null
      queryMoundFlatteners(native, nextItem, moundObb, scratchMoundFlatteners)
      const nextCached = buildCachedFlowerMound(
        native,
        nextItem,
        patch,
        moundObb,
        scratchMoundFlatteners
      )
      native.flowerMounds.set(id, nextCached)

      for (let k = 0; k < slotCount; k++) {
        const prevMat = prevCached?.kindMatrices[k] ?? null
        const nextMat = nextCached.kindMatrices[k] ?? null
        if (!sameFloat32Slice(prevMat, nextMat)) {
          touchedKinds[k] = 1
          anyKindTouched = true
        }
      }
    }

    native.dirtyFlowerMoundIds.clear()
    native.dirtyFlowerMoundItems.clear()
    nativeFlowerDirty = false
    nativeFlowerSyncedItems = items

    syncActiveFlowerMoundMeta(rt)
    releaseFlattenerGridIfUnused(native)

    if (!anyKindTouched) return false
    return repackFlowerBatchSlots(rt, touchedKinds)
  }

  function rebuildNativeGrassMoundsFull(
    rt: LoadedMoundRuntime,
    items: readonly AppItem[]
  ): boolean {
    const native = rt.native
    if (!native) return false

    const matchedItems: Array<{ item: AppItem; patch: DecodedMoundPatch }> = []
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!
      const patch = rt.grassMoundPatches.get(String(item.gameId))
      if (!patch || patch.count === 0) continue
      matchedItems.push({ item, patch })
    }

    native.grassMounds.clear()
    native.dirtyGrassMoundIds.clear()
    native.dirtyGrassMoundItems.clear()
    native.grassMoundsInitialized = true
    native.grassFullRebuildNeeded = false
    nativeGrassDirty = false
    nativeGrassSyncedItems = items

    if (matchedItems.length > 0 && !native.moundFlattenerGridPopulated && options.getItemInfo) {
      populateMoundFlattenerGrid(rt, items)
    }

    for (let i = 0; i < matchedItems.length; i++) {
      const { item, patch } = matchedItems[i]!
      const info = options.getItemInfo?.(item.gameId)
      const moundObb = info ? buildGrassFlattenObb(item, info, 1) : null
      queryMoundFlatteners(native, item, moundObb, scratchMoundFlatteners)
      const cached = buildCachedGrassMound(item, patch, moundObb, scratchMoundFlatteners)
      native.grassMounds.set(item.internalId, cached)
    }

    syncActiveGrassMoundMeta(rt)
    releaseFlattenerGridIfUnused(native)
    return repackGrassMoundBuffer(rt)
  }

  function applyDirtyGrassMounds(rt: LoadedMoundRuntime, items: readonly AppItem[]): boolean {
    const native = rt.native
    if (!native) return false

    let hasNewMound = false
    for (const id of native.dirtyGrassMoundIds) {
      const nextItem = native.dirtyGrassMoundItems.has(id)
        ? native.dirtyGrassMoundItems.get(id)!
        : (native.grassMounds.get(id)?.item ?? null)
      if (nextItem && rt.grassMoundPatches.has(String(nextItem.gameId))) {
        hasNewMound = true
        break
      }
    }
    if (hasNewMound && !native.moundFlattenerGridPopulated && options.getItemInfo) {
      populateMoundFlattenerGrid(rt, items)
    }

    let anyMoundChanged = false
    for (const id of native.dirtyGrassMoundIds) {
      const prevCached = native.grassMounds.get(id)
      const nextItem = native.dirtyGrassMoundItems.has(id)
        ? native.dirtyGrassMoundItems.get(id)!
        : (prevCached?.item ?? null)
      const patch = nextItem ? rt.grassMoundPatches.get(String(nextItem.gameId)) : undefined

      if (!nextItem || !patch || patch.count === 0) {
        if (prevCached) {
          if (prevCached.count > 0) anyMoundChanged = true
          native.grassMounds.delete(id)
        }
        continue
      }

      const info = options.getItemInfo?.(nextItem.gameId)
      const moundObb = info ? buildGrassFlattenObb(nextItem, info, 1) : null
      queryMoundFlatteners(native, nextItem, moundObb, scratchMoundFlatteners)
      const nextCached = buildCachedGrassMound(nextItem, patch, moundObb, scratchMoundFlatteners)
      native.grassMounds.set(id, nextCached)

      if (!prevCached || !sameFloat32Slice(prevCached.matrices, nextCached.matrices)) {
        anyMoundChanged = true
      }
    }

    native.dirtyGrassMoundIds.clear()
    native.dirtyGrassMoundItems.clear()
    nativeGrassDirty = false
    nativeGrassSyncedItems = items

    syncActiveGrassMoundMeta(rt)
    releaseFlattenerGridIfUnused(native)

    if (!anyMoundChanged) return false
    return repackGrassMoundBuffer(rt)
  }

  function rebuildTerrainFlattenFull(rt: LoadedMoundRuntime, items: readonly AppItem[]): boolean {
    const native = rt.native
    const baseField = native?.terrainField
    const grid = native?.terrainGrid
    if (!native || !baseField || !grid) {
      terrainFlattenDirty = false
      return false
    }

    native.pendingTerrainDirtyRects.length = 0
    native.terrainFullRebuildNeeded = false
    terrainFlattenDirty = false

    const baseData = baseField.data
    const prevActive = native.activeTerrainData ?? baseData
    const getItemInfo = options.getItemInfo

    grid.clear()
    native.terrainGridInitialized = true

    if (!getItemInfo) {
      native.terrainWorkingData = null
      native.terrainModifiedAlphaCount = 0
      const changed = prevActive !== baseData
      native.activeTerrainData = baseData
      if (changed) native.terrainFieldVersion++
      return changed
    }

    const { width, height, origin, extent } = baseField
    const extX = extent[0]
    const extY = extent[1]
    if (width < 2 || height < 2 || extX <= 0 || extY <= 0) {
      native.terrainWorkingData = null
      native.terrainModifiedAlphaCount = 0
      const changed = prevActive !== baseData
      native.activeTerrainData = baseData
      if (changed) native.terrainFieldVersion++
      return changed
    }

    const minSrcX = origin[0] - extX
    const minSrcY = origin[1] - extY
    const stepX = (2 * extX) / width
    const stepY = (2 * extY) / height
    const heightOffset = baseField.heightOffset ?? 32768
    const cachedPosZ = baseField.cachedPosZ ?? 0

    let nextWorking: Uint8Array | null = null
    let modifiedCount = 0

    for (let i = 0; i < items.length; i++) {
      const projected = projectItemToTerrainRect(native, items[i]!, getItemInfo)
      if (!projected) continue
      const { obb, ixMin, ixMax, iyMin, iyMax } = projected
      grid.upsert(obb, ixMin, ixMax, iyMin, iyMax)

      for (let iy = iyMin; iy <= iyMax; iy++) {
        const cellSrcY = minSrcY + (iy + 0.5) * stepY
        const rowOffset = iy * width

        for (let ix = ixMin; ix <= ixMax; ix++) {
          const pxOff = (rowOffset + ix) * 4
          const alphaByte = evaluateTerrainCellFlattenAlpha(
            obb,
            baseData,
            pxOff,
            minSrcX + (ix + 0.5) * stepX,
            cellSrcY,
            heightOffset,
            cachedPosZ
          )
          if (alphaByte >= 255) continue

          const alphaIdx = pxOff + 3
          if (!nextWorking) {
            if (alphaByte >= baseData[alphaIdx]!) continue
            nextWorking = new Uint8Array(baseData)
            nextWorking[alphaIdx] = alphaByte
            modifiedCount++
          } else {
            const cur = nextWorking[alphaIdx]!
            if (alphaByte < cur) {
              if (cur === baseData[alphaIdx]!) modifiedCount++
              nextWorking[alphaIdx] = alphaByte
            }
          }
        }
      }
    }

    if (modifiedCount === 0 || !nextWorking) {
      native.terrainWorkingData = null
      native.terrainModifiedAlphaCount = 0
      const changed = prevActive !== baseData
      native.activeTerrainData = baseData
      if (changed) native.terrainFieldVersion++
      return changed
    }

    let anyDiff = prevActive === baseData
    if (!anyDiff) {
      for (let pxOff = 3; pxOff < nextWorking.length; pxOff += 4) {
        if (nextWorking[pxOff] !== prevActive[pxOff]) {
          anyDiff = true
          break
        }
      }
    }

    native.terrainWorkingData = nextWorking
    native.terrainModifiedAlphaCount = modifiedCount
    if (anyDiff) {
      native.activeTerrainData = new Uint8Array(
        nextWorking.buffer,
        nextWorking.byteOffset,
        nextWorking.byteLength
      )
      native.terrainFieldVersion++
      return true
    }
    return false
  }

  function applyTerrainFlattenDirtyRects(rt: LoadedMoundRuntime): boolean {
    const native = rt.native
    const baseField = native?.terrainField
    const grid = native?.terrainGrid
    if (!native || !baseField || !grid) {
      terrainFlattenDirty = false
      return false
    }

    terrainFlattenDirty = false
    const dirtyRects = native.pendingTerrainDirtyRects
    if (dirtyRects.length === 0) return false

    const baseData = baseField.data
    const { width, height, origin, extent } = baseField
    if (width < 2 || height < 2 || extent[0] <= 0 || extent[1] <= 0) {
      dirtyRects.length = 0
      return false
    }

    const minSrcX = origin[0] - extent[0]
    const minSrcY = origin[1] - extent[1]
    const stepX = (2 * extent[0]) / width
    const stepY = (2 * extent[1]) / height
    const heightOffset = baseField.heightOffset ?? 32768
    const cachedPosZ = baseField.cachedPosZ ?? 0

    let anyPixelChanged = false
    let working = native.terrainWorkingData

    for (let r = 0; r < dirtyRects.length; r++) {
      const rect = dirtyRects[r]!
      grid.queryRect(rect, scratchTerrainEntries)
      if (scratchTerrainEntries.length === 0 && !working) continue

      const rw = rect.ixMax - rect.ixMin + 1
      const rh = rect.iyMax - rect.iyMin + 1
      const pixelCount = rw * rh
      let scratch = native.terrainScratchAlpha
      if (!scratch || scratch.length < pixelCount) {
        scratch = new Uint8Array(Math.max(pixelCount, 256))
        native.terrainScratchAlpha = scratch
      }

      for (let iy = rect.iyMin; iy <= rect.iyMax; iy++) {
        const rowOff = iy * width
        const localRow = (iy - rect.iyMin) * rw
        for (let ix = rect.ixMin; ix <= rect.ixMax; ix++) {
          scratch[localRow + (ix - rect.ixMin)] = baseData[(rowOff + ix) * 4 + 3]!
        }
      }

      for (let e = 0; e < scratchTerrainEntries.length; e++) {
        const entry = scratchTerrainEntries[e]!
        const obb = entry.obb
        const cxMin = entry.ixMin > rect.ixMin ? entry.ixMin : rect.ixMin
        const cxMax = entry.ixMax < rect.ixMax ? entry.ixMax : rect.ixMax
        const cyMin = entry.iyMin > rect.iyMin ? entry.iyMin : rect.iyMin
        const cyMax = entry.iyMax < rect.iyMax ? entry.iyMax : rect.iyMax

        for (let iy = cyMin; iy <= cyMax; iy++) {
          const cellSrcY = minSrcY + (iy + 0.5) * stepY
          const rowOff = iy * width
          const localRow = (iy - rect.iyMin) * rw

          for (let ix = cxMin; ix <= cxMax; ix++) {
            const pxOff = (rowOff + ix) * 4
            const alphaByte = evaluateTerrainCellFlattenAlpha(
              obb,
              baseData,
              pxOff,
              minSrcX + (ix + 0.5) * stepX,
              cellSrcY,
              heightOffset,
              cachedPosZ
            )
            if (alphaByte >= 255) continue

            const localIdx = localRow + (ix - rect.ixMin)
            if (alphaByte < scratch[localIdx]!) {
              scratch[localIdx] = alphaByte
            }
          }
        }
      }

      for (let iy = rect.iyMin; iy <= rect.iyMax; iy++) {
        const rowOff = iy * width
        const localRow = (iy - rect.iyMin) * rw
        for (let ix = rect.ixMin; ix <= rect.ixMax; ix++) {
          const alphaIdx = (rowOff + ix) * 4 + 3
          const newA = scratch[localRow + (ix - rect.ixMin)]!
          const baseA = baseData[alphaIdx]!
          const oldA = working ? working[alphaIdx]! : baseA
          if (newA === oldA) continue

          if (!working) {
            working = new Uint8Array(baseData)
            native.terrainWorkingData = working
          }
          if (oldA !== baseA && newA === baseA) {
            native.terrainModifiedAlphaCount--
          } else if (oldA === baseA && newA !== baseA) {
            native.terrainModifiedAlphaCount++
          }
          working[alphaIdx] = newA
          anyPixelChanged = true
        }
      }
    }

    dirtyRects.length = 0

    if (native.terrainModifiedAlphaCount <= 0) {
      native.terrainModifiedAlphaCount = 0
      native.terrainWorkingData = null
      const changed = native.activeTerrainData !== baseData
      native.activeTerrainData = baseData
      if (changed) native.terrainFieldVersion++
      return changed
    }

    if (anyPixelChanged && working) {
      native.activeTerrainData = new Uint8Array(
        working.buffer,
        working.byteOffset,
        working.byteLength
      )
      native.terrainFieldVersion++
      return true
    }

    return false
  }

  function markNativeFullRebuild(native: LoadedNativeGrassState) {
    native.flowerFullRebuildNeeded = true
    native.grassFullRebuildNeeded = true
    native.terrainFullRebuildNeeded = true
    native.moundFlattenerGridPopulated = false
    native.moundFlattenerGrid.clear()
    native.pendingTerrainDirtyRects.length = 0
    native.dirtyFlowerMoundIds.clear()
    native.dirtyFlowerMoundItems.clear()
    native.dirtyGrassMoundIds.clear()
    native.dirtyGrassMoundItems.clear()
  }

  function buildWebGpuPayload(
    rt: LoadedMoundRuntime,
    flowerSuspended: boolean,
    grassSuspended: boolean
  ): HomeGrassPayload | null {
    const native = rt.native
    if (!native) return null

    const tier: HomeGrassDistancePreference = options.grassDistance?.value ?? 'far'
    const terrainOn = effectiveTerrainEnabled.value
    const { terrainField, grassLods } = terrainGrassInputs(
      native,
      tier,
      native.activeTerrainData,
      native.terrainFieldVersion
    )

    const moundBatches: HomeGrassMoundBatchInput[] = []
    for (const slot of native.flowerBatchSlots) {
      if (!slot || slot.instanceCount === 0) continue
      moundBatches.push({
        id: slot.id,
        geometry: slot.geometry,
        kernelKey: slot.kernelKey,
        instances: slot.instances,
        instanceCount: slot.instanceCount,
        version: slot.version,
        minDistCm: slot.minDistCm,
        fadeStartCm: slot.fadeStartCm,
        fadeEndCm: slot.fadeEndCm,
        visible: !flowerSuspended,
      })
    }

    if (native.grassMoundCount > 0) {
      for (const spec of native.grassMoundBatchSpecs) {
        moundBatches.push({
          id: spec.id,
          geometry: spec.geometry,
          kernelKey: spec.kernelKey,
          instances: native.grassMoundInstances,
          instanceCount: native.grassMoundCount,
          version: native.grassMoundVersion,
          minDistCm: spec.minDistCm,
          fadeStartCm: spec.fadeStartCm,
          fadeEndCm: spec.fadeEndCm,
          visible: !grassSuspended,
        })
      }
    }

    return markRaw({
      terrainEnabled: terrainOn,
      terrainField,
      grassLods,
      moundBatches,
      kernels: native.kernels,
    })
  }

  function syncLegacyItems(rt: LoadedMoundRuntime): PendingMoundMesh[] {
    ensureLegacyMoundSlots(rt)
    const items = options.items.value
    const result = rebuildLegacyMoundInstances(rt, items)
    rt.hasActiveFlowerMounds = result.hasActiveMounds
    legacyDirty = false
    legacySyncedItems = items
    return result.pending
  }

  function syncRuntimeState(rt: LoadedMoundRuntime) {
    const items = options.items.value
    const flowerSuspended = isFlowerSuspended(rt)
    const grassSuspended = isGrassMoundSuspended(rt)
    const anyDragSuspended = Boolean(options.suspended?.value)

    let nativeChanged = false
    if (rt.native) {
      const native = rt.native
      let dataRebuilt = false
      const terrainOn = effectiveTerrainEnabled.value
      const tier: HomeGrassDistancePreference = options.grassDistance?.value ?? 'far'

      const needFlowerFull =
        !flowerSuspended &&
        (native.flowerFullRebuildNeeded ||
          (!native.flowerMoundsInitialized &&
            (nativeFlowerDirty || items !== nativeFlowerSyncedItems)))
      const needFlowerInc =
        !flowerSuspended && !needFlowerFull && native.dirtyFlowerMoundIds.size > 0
      const needGrassFull =
        !grassSuspended &&
        (native.grassFullRebuildNeeded ||
          (!native.grassMoundsInitialized &&
            (nativeGrassDirty || items !== nativeGrassSyncedItems)))
      const needGrassInc = !grassSuspended && !needGrassFull && native.dirtyGrassMoundIds.size > 0
      const needTerrainFull =
        !anyDragSuspended &&
        terrainOn &&
        (native.terrainFullRebuildNeeded || (!native.terrainGridInitialized && terrainFlattenDirty))
      const needTerrainInc =
        !anyDragSuspended &&
        terrainOn &&
        !needTerrainFull &&
        (native.pendingTerrainDirtyRects.length > 0 || terrainFlattenDirty)

      // Only defer large FULL rebuilds (bulk loads / >256-item edits / itemInfoRevision).
      // Keep previously built mound buffers visible until the deferred rebuild swaps them atomically.
      const deferLargeBulkRebuild =
        native.emittedOnce &&
        !anyDragSuspended &&
        items.length > DEFERRED_TERRAIN_FLATTEN_ITEM_THRESHOLD &&
        (needFlowerFull || needGrassFull || needTerrainFull)

      if (deferLargeBulkRebuild) {
        scheduleDeferredTerrainFlatten(rt)
      } else {
        if (needFlowerFull) {
          if (rebuildNativeFlowerMoundsFull(rt, items)) dataRebuilt = true
        } else if (needFlowerInc) {
          if (applyDirtyFlowerMounds(rt, items)) dataRebuilt = true
        }

        if (needGrassFull) {
          if (rebuildNativeGrassMoundsFull(rt, items)) dataRebuilt = true
        } else if (needGrassInc) {
          if (applyDirtyGrassMounds(rt, items)) dataRebuilt = true
        }

        if (anyDragSuspended || !terrainOn) {
          cancelDeferredTerrainFlatten()
        } else if (needTerrainFull) {
          cancelDeferredTerrainFlatten()
          if (rebuildTerrainFlattenFull(rt, items)) dataRebuilt = true
        } else if (needTerrainInc) {
          cancelDeferredTerrainFlatten()
          if (applyTerrainFlattenDirtyRects(rt)) dataRebuilt = true
        }
      }

      const stateChanged =
        !native.emittedOnce ||
        native.lastTerrainEnabled !== terrainOn ||
        native.lastGrassDistance !== tier ||
        native.lastFlowerSuspended !== flowerSuspended ||
        native.lastGrassSuspended !== grassSuspended ||
        webgpuGrassPayload.value === null

      if (dataRebuilt || stateChanged) {
        native.emittedOnce = true
        native.lastTerrainEnabled = terrainOn
        native.lastGrassDistance = tier
        native.lastFlowerSuspended = flowerSuspended
        native.lastGrassSuspended = grassSuspended
        webgpuGrassPayload.value = buildWebGpuPayload(rt, flowerSuspended, grassSuspended)
        nativeChanged = true
      }
    } else if (webgpuGrassPayload.value !== null) {
      webgpuGrassPayload.value = null
    }

    const suppressedByWebGpu = isLegacySuppressedByWebGpu()
    const hadVisible = rt.root.visible
    let legacyChanged = false

    if (suppressedByWebGpu || flowerSuspended) {
      rt.root.visible = false
      if (hadVisible) legacyChanged = true
    } else {
      let rebuilt = false
      if (legacyDirty || items !== legacySyncedItems) {
        const pending = syncLegacyItems(rt)
        rebuilt = true
        if (pending.length > 0) preparePendingMounds(rt, pending)
      }
      const nextVisible = rt.hasActiveFlowerMounds
      rt.root.visible = nextVisible
      if (hadVisible !== nextVisible || (rebuilt && nextVisible)) {
        legacyChanged = true
      }
    }

    const notifyNative = nativeChanged && options.webgpuActive?.value !== false
    if (notifyNative || (!suppressedByWebGpu && legacyChanged)) {
      options.invalidate()
    }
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
        const nextVisible =
          !isLegacySuppressedByWebGpu() && rt.hasActiveFlowerMounds && !isFlowerSuspended(rt)
        rt.root.visible = nextVisible
        if (nextVisible) options.invalidate()
      })
      .catch((cause) => {
        if (stale()) return
        legacyDirty = true
        console.warn('[HomeGrass]', cause)
      })
      .finally(() => {
        if (prep === moundPrepGeneration) pendingPrep = false
      })
  }

  function buildRuntime(
    sharedAsset: InternalSharedHomeGrassAsset,
    native: LoadedNativeGrassState | null,
    skipLegacySlots: boolean
  ): LoadedMoundRuntime {
    const root = new Group()
    root.name = 'home-grass-root'

    const rt: LoadedMoundRuntime = {
      sharedAsset,
      extras: sharedAsset.extras,
      prototypeMeshes: sharedAsset.prototypeMeshes,
      moundPatches: sharedAsset.moundPatches,
      grassMoundPatches: sharedAsset.grassMoundPatches,
      root,
      moundCamUniform: { value: new Vector3() },
      moundSlots: [],
      legacySlotsBuilt: false,
      preparedKinds: new Set<number>(),
      activeFlowerItemIds: new Set<string>(),
      activeGrassMoundItemIds: new Set<string>(),
      hasActiveFlowerMounds: false,
      hasActiveGrassMounds: false,
      native,
      ownedMaterials: new Set<Material>(),
      ownedTextures: new Set<Texture>(),
      sourceScene: sharedAsset.gltf.scene,
    }

    if (!skipLegacySlots) {
      ensureLegacyMoundSlots(rt)
    }

    return rt
  }

  const resolvedMaterialProfile = computed<MaterialAssetProfile>(
    () => options.materialProfile?.value ?? resolveDefaultMaterialProfile()
  )

  function startLoad() {
    if (disposed || runtime || controller) return

    const request = ++generation
    const targetProfile = resolvedMaterialProfile.value
    const activeController = new AbortController()
    controller = activeController
    const { signal } = activeController
    error.value = null

    void (async () => {
      let pendingRuntime: LoadedMoundRuntime | null = null
      let acquiredShared: InternalSharedHomeGrassAsset | null = null
      try {
        const sharedAsset = await loadSharedHomeGrassAssetInternal(targetProfile, signal)
        if (disposed || request !== generation || signal.aborted) {
          maybeDisposeSharedHomeGrassAsset(sharedAsset)
          return
        }

        retainForegroundSharedHomeGrassAsset(sharedAsset)
        acquiredShared = sharedAsset

        const nativeState = createNativeGrassStateFromShared(sharedAsset)
        const useNativeWebGpuPath = Boolean(options.webgpuActive?.value) && nativeState !== null
        const nextRuntime = buildRuntime(sharedAsset, nativeState, useNativeWebGpuPath)
        pendingRuntime = nextRuntime
        acquiredShared = null

        syncFadeRanges(nextRuntime)

        if (!useNativeWebGpuPath) {
          const initialPending = syncLegacyItems(nextRuntime)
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
        }

        runtime = nextRuntime
        pendingRuntime = null

        if (active.value) {
          syncFadeRanges(nextRuntime)
          // Start hidden so syncRuntimeState observes initial visibility transition and invalidates once.
          nextRuntime.root.visible = false
          syncRuntimeState(nextRuntime)
          grassObject.value = markRaw(nextRuntime.root)
        } else {
          nextRuntime.root.visible = false
          grassObject.value = null
          webgpuGrassPayload.value = null
        }
      } catch (cause) {
        if (pendingRuntime) {
          disposeRuntime(pendingRuntime)
        } else if (acquiredShared) {
          releaseForegroundSharedHomeGrassAsset(acquiredShared)
        }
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
          legacyDirty = true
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
        let invalidated = false
        if (webgpuGrassPayload.value !== null) {
          webgpuGrassPayload.value = null
          invalidated = true
        }
        if (grassObject.value !== null) {
          grassObject.value = null
          invalidated = true
        }
        if (invalidated) options.invalidate()
        return
      }

      if (runtime) {
        syncFadeRanges(runtime)
        if (grassObject.value !== runtime.root) {
          grassObject.value = markRaw(runtime.root)
        }
        syncRuntimeState(runtime)
        return
      }

      if (shouldLoad.value) startLoad()
    },
    { immediate: true }
  )

  watch(shouldLoad, (needLoad) => {
    if (!disposed && needLoad && !runtime) startLoad()
  })

  watch(resolvedMaterialProfile, (nextProfile, prevProfile) => {
    if (disposed || nextProfile === prevProfile) return
    moundPrepGeneration++
    pendingPrep = false
    cancelDeferredTerrainFlatten()
    if (controller) {
      generation++
      controller.abort()
      controller = null
    }
    if (runtime) {
      disposeRuntime(runtime)
      runtime = null
    }
    legacyDirty = true
    nativeFlowerDirty = true
    nativeGrassDirty = true
    terrainFlattenDirty = true
    legacySyncedItems = null
    nativeFlowerSyncedItems = null
    nativeGrassSyncedItems = null
    grassObject.value = null
    webgpuGrassPayload.value = null
    error.value = null
    options.invalidate()
    if (shouldLoad.value) startLoad()
  })

  watch(options.shadingQuality, () => {
    if (disposed || !runtime || !active.value) return
    syncFadeRanges(runtime)
    if (runtime.root.visible) options.invalidate()
  })

  function markOverlappingMoundsDirty(
    native: LoadedNativeGrassState,
    obb: GrassFlattenObb | null,
    excludeId: string
  ): { flower: boolean; grass: boolean } {
    if (!obb) return { flower: false, grass: false }
    const slack = GRASS_FLATTEN_MARGIN_CM + GRASS_FLATTEN_MOUND_OVERLAP_SLACK_CM
    let flower = false
    let grass = false

    if (native.flowerMoundsInitialized && !native.flowerFullRebuildNeeded) {
      for (const [moundId, mound] of native.flowerMounds) {
        if (moundId === excludeId) continue
        if (!mound.obb || obb3dOverlapsWithSlack(obb, mound.obb, slack)) {
          native.dirtyFlowerMoundIds.add(moundId)
          flower = true
        }
      }
    }

    if (native.grassMoundsInitialized && !native.grassFullRebuildNeeded) {
      for (const [moundId, mound] of native.grassMounds) {
        if (moundId === excludeId) continue
        if (!mound.obb || obb3dOverlapsWithSlack(obb, mound.obb, slack)) {
          native.dirtyGrassMoundIds.add(moundId)
          grass = true
        }
      }
    }

    return { flower, grass }
  }

  // Coalesce items + gizmo-drag suspension updates into a single post-flush sync so mouseUp
  // (which commits items and clears suspended simultaneously) runs syncRuntimeState at most once.
  watch(
    [
      options.items,
      () => options.suspended?.value ?? false,
      () => (options.suspended?.value ? (options.suspendedItemIds?.value ?? null) : null),
    ],
    (
      [nextItems, nextSuspended, nextSuspendedIds],
      [prevItems, prevSuspended, prevSuspendedIds]
    ) => {
      if (disposed) return
      const itemsChanged = nextItems !== prevItems
      const suspendChanged =
        nextSuspended !== prevSuspended || nextSuspendedIds !== prevSuspendedIds
      let geometryChanged = false

      if (itemsChanged) {
        const changes = prevItems
          ? diffItemsIncremental(prevItems, nextItems, FAST_ITEM_DIFF_MAX_CHANGES)
          : null

        if (changes !== null && changes.length === 0) {
          // Non-geometry edit (e.g. lamp state / ColorMap): keep clean caches synced without rebuilding.
          if (!legacyDirty && legacySyncedItems !== null) legacySyncedItems = nextItems
          if (!nativeFlowerDirty && nativeFlowerSyncedItems !== null) {
            nativeFlowerSyncedItems = nextItems
          }
          if (!nativeGrassDirty && nativeGrassSyncedItems !== null) {
            nativeGrassSyncedItems = nextItems
          }
        } else if (changes !== null && runtime && active.value) {
          const rt = runtime
          const native = rt.native
          const getItemInfo = options.getItemInfo
          let affectsLegacy = false
          let affectsFlower = false
          let affectsGrass = false
          let affectsTerrain = false

          for (let i = 0; i < changes.length; i++) {
            const { id, prev, next } = changes[i]!
            const prevIsFlower = prev ? rt.moundPatches.has(String(prev.gameId)) : false
            const nextIsFlower = next ? rt.moundPatches.has(String(next.gameId)) : false
            const prevIsGrass = prev ? rt.grassMoundPatches.has(String(prev.gameId)) : false
            const nextIsGrass = next ? rt.grassMoundPatches.has(String(next.gameId)) : false

            if (prevIsFlower || nextIsFlower) {
              affectsLegacy = true
              affectsFlower = true
              if (native) {
                if (native.flowerMoundsInitialized && !native.flowerFullRebuildNeeded) {
                  native.dirtyFlowerMoundIds.add(id)
                  native.dirtyFlowerMoundItems.set(id, nextIsFlower ? next : null)
                } else {
                  native.flowerFullRebuildNeeded = true
                }
              }
            }

            if (prevIsGrass || nextIsGrass) {
              affectsGrass = true
              if (native) {
                if (native.grassMoundsInitialized && !native.grassFullRebuildNeeded) {
                  native.dirtyGrassMoundIds.add(id)
                  native.dirtyGrassMoundItems.set(id, nextIsGrass ? next : null)
                } else {
                  native.grassFullRebuildNeeded = true
                }
              }
            }

            if (native && getItemInfo) {
              // Maintain 2D mound flattener grid & mark ONLY overlapping mounds dirty.
              if (native.moundFlattenerGridPopulated) {
                const nextIsNonMound = Boolean(next && !nextIsFlower && !nextIsGrass)
                let oldObb: GrassFlattenObb | null = null
                let newObb: GrassFlattenObb | null = null

                if (nextIsNonMound && next) {
                  const info = getItemInfo(next.gameId)
                  newObb = info ? buildGrassFlattenObb(next, info, 1) : null
                  if (newObb) {
                    oldObb = native.moundFlattenerGrid.upsert(newObb)
                  } else {
                    oldObb = native.moundFlattenerGrid.remove(id)
                  }
                } else {
                  oldObb = native.moundFlattenerGrid.remove(id)
                }

                const oldHit = markOverlappingMoundsDirty(native, oldObb, id)
                const newHit = markOverlappingMoundsDirty(native, newObb, id)
                if (oldHit.flower || newHit.flower) affectsFlower = true
                if (oldHit.grass || newHit.grass) affectsGrass = true
              }

              // Maintain 2D terrain flatten grid & queue ONLY dirty pixel rects.
              if (
                native.terrainGrid &&
                native.terrainGridInitialized &&
                !native.terrainFullRebuildNeeded
              ) {
                const projected = next ? projectItemToTerrainRect(native, next, getItemInfo) : null
                let oldRect: DirtyPixelRect | null = null
                let newRect: DirtyPixelRect | null = null

                if (projected) {
                  oldRect = native.terrainGrid.upsert(
                    projected.obb,
                    projected.ixMin,
                    projected.ixMax,
                    projected.iyMin,
                    projected.iyMax
                  )
                  newRect = {
                    ixMin: projected.ixMin,
                    ixMax: projected.ixMax,
                    iyMin: projected.iyMin,
                    iyMax: projected.iyMax,
                  }
                } else {
                  oldRect = native.terrainGrid.remove(id)
                }

                if (oldRect) {
                  native.pendingTerrainDirtyRects.push(oldRect)
                  affectsTerrain = true
                }
                if (newRect) {
                  native.pendingTerrainDirtyRects.push(newRect)
                  affectsTerrain = true
                }
                if (native.pendingTerrainDirtyRects.length > 512) {
                  native.pendingTerrainDirtyRects.length = 0
                  native.terrainFullRebuildNeeded = true
                }
              } else if (native.terrainField && !native.terrainGridInitialized) {
                affectsTerrain = true
                native.terrainFullRebuildNeeded = true
              }
            }
          }

          if (affectsLegacy) {
            legacyDirty = true
          } else if (!legacyDirty && legacySyncedItems !== null) {
            legacySyncedItems = nextItems
          }

          if (affectsFlower) {
            nativeFlowerDirty = true
          } else if (!nativeFlowerDirty && nativeFlowerSyncedItems !== null) {
            nativeFlowerSyncedItems = nextItems
          }

          if (affectsGrass) {
            nativeGrassDirty = true
          } else if (!nativeGrassDirty && nativeGrassSyncedItems !== null) {
            nativeGrassSyncedItems = nextItems
          }

          if (affectsTerrain) {
            terrainFlattenDirty = true
          }

          geometryChanged = affectsLegacy || affectsFlower || affectsGrass || affectsTerrain
        } else {
          // Bulk load / >256 changed items / runtime not yet active: mark full rebuild.
          geometryChanged = true
          legacyDirty = true
          nativeFlowerDirty = true
          nativeGrassDirty = true
          terrainFlattenDirty = true
          if (runtime?.native) {
            markNativeFullRebuild(runtime.native)
          }
        }
      }

      if (!geometryChanged && !suspendChanged) return
      if (!runtime || !active.value) return
      syncRuntimeState(runtime)
    },
    { flush: 'post' }
  )

  if (options.terrainEnabled) {
    watch(options.terrainEnabled, () => {
      if (disposed || !runtime || !active.value) return
      syncRuntimeState(runtime)
    })
  }

  if (options.grassDistance) {
    watch(options.grassDistance, () => {
      if (disposed || !runtime || !active.value) return
      syncRuntimeState(runtime)
    })
  }

  if (options.itemInfoRevision) {
    watch(options.itemInfoRevision, () => {
      if (disposed) return
      legacyDirty = true
      nativeFlowerDirty = true
      nativeGrassDirty = true
      terrainFlattenDirty = true
      if (runtime?.native) {
        markNativeFullRebuild(runtime.native)
      }
      if (!runtime || !active.value) return
      // Coalesce rapid progressive model-loading bursts on large schemes so already-visible
      // mounds never blink or thrash full 33k-tuft rebuilds per streaming chunk.
      if (
        runtime.native &&
        runtime.native.emittedOnce &&
        !options.suspended?.value &&
        options.items.value.length > DEFERRED_TERRAIN_FLATTEN_ITEM_THRESHOLD
      ) {
        scheduleDeferredTerrainFlatten(runtime, ITEM_INFO_REVISION_COALESCE_MS)
        return
      }
      syncRuntimeState(runtime)
    })
  }

  if (options.webgpuActive) {
    watch(options.webgpuActive, () => {
      if (disposed || !runtime || !active.value) return
      syncRuntimeState(runtime)
    })
  }

  onScopeDispose(() => {
    disposed = true
    generation++
    moundPrepGeneration++
    pendingPrep = false
    cancelDeferredTerrainFlatten()
    legacySyncedItems = null
    nativeFlowerSyncedItems = null
    nativeGrassSyncedItems = null
    controller?.abort()
    controller = null
    if (runtime) {
      disposeRuntime(runtime)
      runtime = null
    }
    grassObject.value = null
    webgpuGrassPayload.value = null
    error.value = null
  })

  // WebGL2 supports flower mounds only. Build instances for this panel, never the live drag set.
  async function acquireCaptureMounds(items: readonly AppItem[], signal: AbortSignal) {
    const asset = await loadSharedHomeGrassAssetInternal(resolvedMaterialProfile.value, signal)
    if (
      disposed ||
      signal.aborted ||
      !items.some((item) => asset.moundPatches.has(String(item.gameId)))
    ) {
      maybeDisposeSharedHomeGrassAsset(asset)
      return null
    }
    retainForegroundSharedHomeGrassAsset(asset)
    const rt = buildRuntime(asset, null, true)
    try {
      ensureLegacyMoundSlots(rt)
      const { pending } = rebuildLegacyMoundInstances(rt, items)
      if (pending.length && hasActiveRenderContext())
        await prepareSceneObject(rt.root, () => disposed || signal.aborted, { shadows: false })
      return { root: rt.root, release: () => disposeRuntime(rt) }
    } catch (cause) {
      disposeRuntime(rt)
      throw cause
    }
  }

  return {
    acquireCaptureMounds,
    grassObject,
    webgpuGrassPayload,
    error,
  }
}
