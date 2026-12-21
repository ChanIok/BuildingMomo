import {
  Box3,
  DirectionalLight,
  HemisphereLight,
  LightProbe,
  PMREMGenerator,
  Texture,
  Vector3,
  type InstancedMesh,
  type Material,
  type Mesh,
  type Object3D,
  type Scene,
  type WebGLRenderer,
  type WebGLRenderTarget,
} from 'three'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js'
import {
  HOME_LIGHT_UNIT_SCALE,
  HOME_PAPER_CHAR_INDIRECT_SCALE,
  buildAlignedHomeSkySH,
  computeHomePaperCharFillScale,
  computeHomePaperCharSunScale,
  homeEnvironmentAsset,
  homeLumenSkyBoost,
  homeSkyVisibility,
  homeTerrainReflectionAlbedo,
} from '@/lib/environment/homeEnvironmentData'
import { sampleHomeTod, type HomeTodSample } from '@/lib/environment/homeTod'
import {
  setEnvironmentDiffuseWeight,
  setEnvironmentReflection,
  type ShadingQuality,
} from '@nuan5-pro/render'
import { createHomeSky } from './homeSky'
import { homeOutputUniforms, resetHomeDistanceTint, updateHomeOutput } from './homeOutput'
import { preparePmrem } from './preparePmrem'

interface EnvironmentEntry {
  target: WebGLRenderTarget | null
  texture: Texture
  hasPmrem: boolean
}

const WHITE = [1, 1, 1] as const
const FILL_INTENSITY = 2
// UE5 LumenSurfaceCache.ush: pow(albedo, 1 / LumenDiffuseColorBoost) with LumenDiffuseColorBoost = 1.5.
const LUMEN_DIFFUSE_BOOST_EXP = 1 / 1.5
const LUMEN_SUN_INDIRECT_INTENSITY = 1.5
const LUMEN_TERRAIN_BOUNCE_ALBEDO = homeTerrainReflectionAlbedo.map(
  (channel) => channel ** LUMEN_DIFFUSE_BOOST_EXP
) as [number, number, number]
// Open-courtyard surround reflectance (sunlit meadow + nearby stone/foliage props).
const LUMEN_SURROUND_ALBEDO = LUMEN_TERRAIN_BOUNCE_ALBEDO.map(
  (channel) => 0.5 * channel + 0.5 * 0.18
) as [number, number, number]
// Exact Three.js SH9 irradiance-projection constants (see SphericalHarmonics3.getIrradianceAt):
// blending lower-hemisphere (1 - z)/2 with cosine-squared ground lobe (1 - z)^2/4 keeps +Z
// strictly invariant (0) and -Z exact (1) while matching UE5 Lumen's horizontal-to-downward profile.
const SH0_HEMI = Math.PI / (2 * 0.886227)
const SH2_HEMI = Math.PI / (2 * 1.023328)
const SH0_COS2 = Math.PI / (3 * 0.886227)
const SH6_COS2 = Math.PI / (6 * 0.495417)
const GROUND_LOBE_COS2_WEIGHT = 0.4

export interface SceneEnvironmentOptions {
  onEnvironmentReady?: () => void
  prepareObject?: (root: Object3D, stale: () => boolean) => Promise<boolean>
  /** When true, WebGPU owns shadow frustum fitting so Three's WebGL2 shadow-bounds traversal is skipped. */
  isWebGpuActive?: () => boolean
  /** When true (active or pending WebGPU backend), skip allocating WebGL2 PMREM cubemaps and supply raw HDR directly. */
  isWebGpuPreferred?: () => boolean
}

/** One canvas owns its lights and environment targets. Source HDRI is loaded once;
 * WebGL2 builds PMREM lazily on demand while WebGPU consumes the raw HDR directly. */
export function createSceneEnvironment(
  renderer: WebGLRenderer,
  scene: Scene,
  invalidate: () => void,
  _shadingQuality: ShadingQuality = 'original',
  options?: SceneEnvironmentOptions
) {
  let generator: PMREMGenerator | null = null
  const cache = new Map<string, EnvironmentEntry>()

  function ensureGenerator(): PMREMGenerator {
    return (generator ??= new PMREMGenerator(renderer))
  }

  function isWebGpuPreferred(): boolean {
    return Boolean(options?.isWebGpuPreferred?.() ?? options?.isWebGpuActive?.())
  }

  function releaseCpuTextureData(texture: Texture) {
    const img = texture.image as { data?: unknown } | null | undefined
    if (img && typeof img === 'object' && 'data' in img) {
      img.data = null
    }
  }
  const sun = new DirectionalLight()
  const hemisphere = new HemisphereLight()
  const probe = new LightProbe()
  probe.intensity = 0
  probe.name = 'editor-home-source-irradiance'
  const homeSky = createHomeSky(renderer, Boolean(options?.prepareObject))
  homeSky.root.visible = false
  sun.castShadow = true
  const shadowSize = Math.min(4096, renderer.capabilities.maxTextureSize)
  sun.shadow.mapSize.set(shadowSize, shadowSize)
  sun.shadow.bias = -0.0005
  sun.shadow.normalBias = 3
  sun.name = 'editor-environment-sun'
  hemisphere.name = 'editor-environment-fill'
  scene.add(sun, sun.target, hemisphere, probe, homeSky.root)
  scene.userData.homeDayWeight = 1
  const fillIrradiance = new Vector3()
  const groundReflection = new Vector3()
  const surroundBounce = new Vector3()
  const upward = new Vector3(0, 0, 1)

  const previous = {
    environment: scene.environment,
    background: scene.background,
    intensity: scene.environmentIntensity,
    environmentRotation: scene.environmentRotation.clone(),
    backgroundRotation: scene.backgroundRotation.clone(),
    toneMapping: renderer.toneMapping,
    exposure: renderer.toneMappingExposure,
  }
  const shadowBounds = new Box3()
  const sceneBounds = new Box3()
  const meshBounds = new Box3()
  const center = new Vector3()
  const direction = new Vector3()
  let mode: 'studio' | 'home' = 'studio'
  let sample: HomeTodSample | null = null
  let selectedKey = ''
  let disposed = false
  let homeLoading: Promise<void> | undefined
  let homeSyncStarted = false
  let generation = 0
  // Home lighting is a private asset, so a rejected request means the session
  // lost access to it. Degrade to the studio rig once instead of leaving an
  // empty environment behind or retrying on every TOD change.
  let homeFailed = false

  function fallBackToStudio(error: unknown) {
    homeFailed = true
    selectedKey = ''
    console.warn('[Home environment] Home lighting unavailable, using studio lighting:', error)
  }

  function ensureHomePmrem(): Promise<void> {
    if (homeFailed) return Promise.resolve()
    const wantPmrem = !isWebGpuPreferred()
    const existing = cache.get('home')
    if (existing) {
      if (existing.hasPmrem === wantPmrem) return Promise.resolve()
      disposeEntry(existing)
      cache.delete('home')
      homeLoading = undefined
      homeSyncStarted = false
    }
    if (!homeLoading) {
      const version = generation
      homeLoading = new HDRLoader()
        .loadAsync(homeEnvironmentAsset)
        .then(async (texture) => {
          if (disposed || version !== generation) {
            texture.dispose()
            releaseCpuTextureData(texture)
            return
          }

          if (!wantPmrem) {
            texture.generateMipmaps = true
            cache.set('home', { target: null, texture, hasPmrem: false })
            return
          }

          try {
            const owner = ensureGenerator()
            const target = await preparePmrem(
              renderer,
              owner,
              texture,
              () => disposed || version !== generation
            )
            if (target) {
              if (disposed || version !== generation) {
                target.dispose()
              } else {
                cache.set('home', { target, texture: target.texture, hasPmrem: true })
              }
            }
          } finally {
            texture.dispose()
            releaseCpuTextureData(texture)
          }
        })
        .catch((error) => {
          if (version === generation) homeLoading = undefined
          throw error
        })
    }
    return homeLoading
  }

  function prepare(nextMode: 'studio' | 'home', minute: number) {
    if (nextMode !== 'home' || homeFailed) return Promise.resolve()
    return Promise.all([ensureHomePmrem(), homeSky.load(), homeSky.update(sampleHomeTod(minute))])
      .then(() => {
        if (!disposed) homeSky.reveal?.()
      })
      .catch((error) => {
        if (!disposed) fallBackToStudio(error)
      })
  }

  function disposeEntry(entry: EnvironmentEntry) {
    if (entry.target) {
      entry.target.dispose()
    } else {
      entry.texture.dispose()
      releaseCpuTextureData(entry.texture)
    }
  }

  function positionLight() {
    // One world-space shadow volume covers all casters and receivers. Camera
    // navigation must not move its edges or consume another shadow pass.
    if (shadowBounds.isEmpty()) center.set(0, 0, 0)
    else shadowBounds.getCenter(center)
    const radius = shadowBounds.isEmpty() ? 1 : shadowBounds.getSize(direction).length() / 2
    const padding = Math.max(100, radius * 0.01)
    sun.target.position.copy(center)
    if (mode === 'home' && sample) direction.fromArray(sample.sunDirectionWorld)
    else direction.set(1500, 2000, 3000)
    sun.position
      .copy(direction.normalize())
      .multiplyScalar(radius + padding + 1)
      .add(center)
    sun.target.updateMatrixWorld()
    sun.updateMatrixWorld()
    sun.shadow.updateMatrices(sun)

    const camera = sun.shadow.camera
    if (shadowBounds.isEmpty()) meshBounds.setFromCenterAndSize(center, new Vector3(2, 2, 2))
    else meshBounds.copy(shadowBounds)
    meshBounds.applyMatrix4(camera.matrixWorldInverse)
    camera.left = meshBounds.min.x - padding
    camera.right = meshBounds.max.x + padding
    camera.bottom = meshBounds.min.y - padding
    camera.top = meshBounds.max.y + padding
    camera.near = Math.max(1, -meshBounds.max.z - padding)
    camera.far = Math.max(camera.near + 1, -meshBounds.min.z + padding)
    const depthSpan = Math.max(1000, camera.far - camera.near)
    const texelSize =
      Math.hypot(camera.right - camera.left, camera.top - camera.bottom) / (Math.SQRT2 * shadowSize)
    sun.shadow.normalBias = Math.min(42, Math.max(3, texelSize * 1.1))
    sun.shadow.bias = -Math.min(
      0.0008,
      Math.max(0.00008, Math.max(10, texelSize * 1.25) / depthSpan)
    )
    camera.updateProjectionMatrix()
    sun.shadow.updateMatrices(sun)
    renderer.shadowMap.needsUpdate = true
  }

  function update(nextMode: 'studio' | 'home', minute: number) {
    mode = nextMode === 'home' && homeFailed ? 'studio' : nextMode
    sample = mode === 'home' ? sampleHomeTod(minute) : null
    const wantPmrem = !isWebGpuPreferred()
    const pmremTag = wantPmrem ? 'pmrem' : 'raw'
    const selection = sample ? `home:${sample.minute}:${pmremTag}` : `studio:${pmremTag}`
    if (selection === selectedKey) return
    const key = sample ? 'home' : 'studio'
    homeSky.root.visible = sample !== null
    let skyUpdate: Promise<void> | undefined
    if (sample) {
      updateHomeOutput(renderer, sample)
      skyUpdate = Promise.resolve(homeSky.update(sample))
      void skyUpdate.then(
        () => {
          if (!disposed) invalidate()
        },
        () => {}
      )
    } else {
      resetHomeDistanceTint(renderer)
      renderer.toneMapping = previous.toneMapping
      renderer.toneMappingExposure = previous.exposure
    }
    let entry = cache.get(key)
    if (entry && entry.hasPmrem !== wantPmrem) {
      disposeEntry(entry)
      cache.delete(key)
      entry = undefined
      if (key === 'home') {
        homeLoading = undefined
        homeSyncStarted = false
      }
    }
    if (!entry) {
      if (sample && !homeSyncStarted) {
        homeSyncStarted = true
        const version = generation
        // Apply the environment as soon as it finishes so GPU preparation
        // for furniture, terrain, grass, and sky compiles once with the final env.
        const pmremReady = ensureHomePmrem()
          .catch((error) => {
            if (!disposed && version === generation) fallBackToStudio(error)
          })
          .then(() => {
            if (disposed || version !== generation) return
            if (mode === 'home') {
              selectedKey = ''
              update(mode, sample?.minute ?? 720)
              options?.onEnvironmentReady?.()
            }
          })
        void Promise.all([pmremReady, homeSky.load(), skyUpdate])
          .then(async () => {
            if (disposed || version !== generation || homeFailed || mode !== 'home') return
            if (options?.prepareObject) {
              const stale = () =>
                disposed || version !== generation || homeFailed || mode !== 'home'
              await options.prepareObject(homeSky.root, stale)
              if (stale()) return
            }
            homeSky.reveal?.()
            invalidate()
          })
          .catch((error) => {
            if (!disposed && version === generation && !homeFailed) {
              fallBackToStudio(error)
              if (mode === 'home') {
                selectedKey = ''
                update(mode, sample?.minute ?? 720)
                options?.onEnvironmentReady?.()
              }
            }
          })
      } else if (!sample) {
        if (!wantPmrem) {
          // WebGPU synthesizes its own studio cubemap when scene.environment has no equirect image.
          entry = { target: null, texture: new Texture(), hasPmrem: false }
        } else {
          const room = new RoomEnvironment()
          try {
            const target = ensureGenerator().fromScene(room)
            entry = { target, texture: target.texture, hasPmrem: true }
          } finally {
            room.dispose()
          }
        }
      }
    }
    if (entry) cache.set(key, entry)
    selectedKey = selection
    scene.environment = entry?.texture ?? null
    scene.background = sample ? null : previous.background
    if (sample) {
      // CUE4Parse HDR direction -> UE=(Z,-X,Y) -> world=(Z,X,Y).
      // WebGLMaterials negates environment Euler angles before sampling; these
      // produce world->HDR=(Y,Z,X). Verified against the source SH coefficients,
      // not chosen by where the panorama's brightest pixel happens to sit.
      const dayWeight = Math.max(0, Math.min(1, 0.5 + 0.5 * sample.swapLightFactor))
      const skyVisibility = homeSkyVisibility(dayWeight)
      const lumenSkyBoost = homeLumenSkyBoost(dayWeight)
      const paperCharSunScale = computeHomePaperCharSunScale(sample.sunIntensityMultiply)
      const outputUniforms = homeOutputUniforms(renderer)
      outputUniforms.editorPaperCharSunScale.value = paperCharSunScale
      outputUniforms.editorPaperCharIndirectScale.value = HOME_PAPER_CHAR_INDIRECT_SCALE
      outputUniforms.editorPaperCharFillScale.value = computeHomePaperCharFillScale(dayWeight)
      scene.environmentRotation.set(Math.PI / 2, 0, Math.PI / 2, 'XYZ')
      scene.environmentIntensity =
        (sample.skyIntensity * (0.9 + 0.08 * (1 - dayWeight))) / HOME_LIGHT_UNIT_SCALE
      scene.userData.homeDayWeight = dayWeight
      sun.color.setRGB(...sample.directSunColor)
      // Environment pixels (GBufferB.a bit7 == 0) receive unclamped CLFS_BaseLightMuti inline;
      // PaperCharacter pixels (bit7 == 1) scale down via editorPaperCharSunScale.
      sun.intensity =
        (sample.sunIntensity * Math.max(sample.sunIntensityMultiply, 0)) / HOME_LIGHT_UNIT_SCALE

      // PC SM5 TOD_SkyLight is never tinted by HemisphereSkyLightDiffuseTint;
      // align horizontal sky SH azimuth to sunDirectionWorld.xy while keeping +Z invariant.
      hemisphere.intensity = 0
      probe.intensity =
        (sample.skyIntensity * lumenSkyBoost * skyVisibility) / HOME_LIGHT_UNIT_SCALE
      const alignedSkySH = buildAlignedHomeSkySH(sample.skyColor, sample.sunDirectionWorld)
      alignedSkySH.forEach((coefficient, index) => {
        probe.sh.coefficients[index]!.set(coefficient[0], coefficient[1], coefficient[2])
      })

      // Reconstruct lower-hemisphere Lumen bounce from sunlit environment terrain (bit7 == 0
      // unclamped sun) plus UE5 LumenSkylightLeaking proportional to upper sky irradiance,
      // while keeping +Z surroundBounce locked to pre-CLFS sun so upward sky/lawn irradiance holds.
      probe.sh.getIrradianceAt(upward, fillIrradiance).multiplyScalar(probe.intensity)
      const skyUpR = Math.max(0, fillIrradiance.x)
      const skyUpG = Math.max(0, fillIrradiance.y)
      const skyUpB = Math.max(0, fillIrradiance.z)
      const sunCos = Math.max(0, sample.sunDirectionWorld[2])
      const directEnvR = sun.color.r * sun.intensity * sunCos
      const directEnvG = sun.color.g * sun.intensity * sunCos
      const directEnvB = sun.color.b * sun.intensity * sunCos
      const surfaceCacheSunIntensity = sun.intensity * paperCharSunScale
      const directSurroundR = sun.color.r * surfaceCacheSunIntensity * sunCos
      const directSurroundG = sun.color.g * surfaceCacheSunIntensity * sunCos
      const directSurroundB = sun.color.b * surfaceCacheSunIntensity * sunCos
      const groundBounceScale = 0.28 / Math.PI
      const groundLeakScale = (1.54 * sample.lumenSkylightLeaking) / Math.PI
      groundReflection.set(
        (skyUpR + directEnvR * LUMEN_SUN_INDIRECT_INTENSITY) *
          LUMEN_TERRAIN_BOUNCE_ALBEDO[0] *
          groundBounceScale +
          skyUpR * groundLeakScale,
        (skyUpG + directEnvG * LUMEN_SUN_INDIRECT_INTENSITY) *
          LUMEN_TERRAIN_BOUNCE_ALBEDO[1] *
          groundBounceScale +
          skyUpG * groundLeakScale,
        (skyUpB + directEnvB * LUMEN_SUN_INDIRECT_INTENSITY) *
          LUMEN_TERRAIN_BOUNCE_ALBEDO[2] *
          groundBounceScale +
          skyUpB * groundLeakScale
      )
      // Trim daytime +Z surroundBounce by 0.45 so warm meadow bounce preserves cool sky-blue cast shadows.
      const surroundScale = (0.42 * (0.45 * dayWeight + (1 - dayWeight))) / Math.PI
      surroundBounce.set(
        directSurroundR * LUMEN_SUN_INDIRECT_INTENSITY * LUMEN_SURROUND_ALBEDO[0] * surroundScale,
        directSurroundG * LUMEN_SUN_INDIRECT_INTENSITY * LUMEN_SURROUND_ALBEDO[1] * surroundScale,
        directSurroundB * LUMEN_SUN_INDIRECT_INTENSITY * LUMEN_SURROUND_ALBEDO[2] * surroundScale
      )
      if (probe.intensity > 0) {
        const invSky = 1 / probe.intensity
        const sh0Hemi = SH0_HEMI * invSky
        const sh2Hemi = SH2_HEMI * invSky
        const sh0Ground =
          ((1 - GROUND_LOBE_COS2_WEIGHT) * SH0_HEMI + GROUND_LOBE_COS2_WEIGHT * SH0_COS2) * invSky
        const sh6Ground = GROUND_LOBE_COS2_WEIGHT * SH6_COS2 * invSky
        probe.sh.coefficients[0]!.x += groundReflection.x * sh0Ground + surroundBounce.x * sh0Hemi
        probe.sh.coefficients[0]!.y += groundReflection.y * sh0Ground + surroundBounce.y * sh0Hemi
        probe.sh.coefficients[0]!.z += groundReflection.z * sh0Ground + surroundBounce.z * sh0Hemi
        probe.sh.coefficients[2]!.x += (surroundBounce.x - groundReflection.x) * sh2Hemi
        probe.sh.coefficients[2]!.y += (surroundBounce.y - groundReflection.y) * sh2Hemi
        probe.sh.coefficients[2]!.z += (surroundBounce.z - groundReflection.z) * sh2Hemi
        probe.sh.coefficients[6]!.x += groundReflection.x * sh6Ground
        probe.sh.coefficients[6]!.y += groundReflection.y * sh6Ground
        probe.sh.coefficients[6]!.z += groundReflection.z * sh6Ground
      }
      setEnvironmentDiffuseWeight(renderer, 0)
      setEnvironmentReflection(
        renderer,
        sample.generalReflectionTint,
        sample.waterReflectionTint,
        sample.skyColor,
        [groundReflection.x, groundReflection.y, groundReflection.z]
      )
    } else {
      // Align Y-up RoomEnvironment to the Z-up editor world and let HemisphereLight supply diffuse fill.
      const outputUniforms = homeOutputUniforms(renderer)
      outputUniforms.editorPaperCharSunScale.value = 1
      outputUniforms.editorPaperCharIndirectScale.value = 1
      outputUniforms.editorPaperCharFillScale.value = 0
      scene.environmentRotation.set(Math.PI / 2, 0, 0, 'XYZ')
      scene.backgroundRotation.copy(previous.backgroundRotation)
      scene.environmentIntensity = 0.3
      scene.userData.homeDayWeight = 1
      sun.color.set(0xfff4e6)
      sun.intensity = 2
      hemisphere.color.set(0xffffff)
      hemisphere.groundColor.set(0x888888)
      hemisphere.intensity = FILL_INTENSITY
      probe.intensity = 0
      hemisphere.position.set(0, 0, 1)
      setEnvironmentDiffuseWeight(renderer, 0)
      setEnvironmentReflection(renderer, WHITE, WHITE)
    }
    positionLight()
    invalidate()
  }

  return {
    update,
    prepare,
    isEnvironmentReady() {
      if (disposed) return true
      const wantPmrem = !isWebGpuPreferred()
      const homeEntry = cache.get('home')
      return (
        mode === 'studio' ||
        homeFailed ||
        (Boolean(homeEntry && homeEntry.hasPmrem === wantPmrem) && scene.environment !== null)
      )
    },
    reset() {
      generation++
      selectedKey = ''
      homeLoading = undefined
      homeSyncStarted = false
      homeFailed = false
      for (const entry of cache.values()) disposeEntry(entry)
      cache.clear()
      generator?.dispose()
      generator = null
    },
    setShadowsEnabled(enabled: boolean) {
      if (renderer.shadowMap.enabled === enabled) return
      renderer.shadowMap.enabled = enabled
      renderer.shadowMap.needsUpdate = true
      // Shadow sampling is a shader variant, not just a shadow-pass switch.
      const materials = new Set<Material>()
      scene.traverse((object) => {
        const mesh = object as Mesh
        if (!mesh.isMesh) return
        for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material])
          materials.add(material)
      })
      for (const material of materials) material.needsUpdate = true
      invalidate()
    },
    materialLighting() {
      const direction = sun
        .getWorldPosition(new Vector3())
        .sub(sun.target.getWorldPosition(new Vector3()))
        .normalize()
      return {
        primaryDirection: direction.toArray() as [number, number, number],
        primaryColor: [
          sun.color.r * sun.intensity,
          sun.color.g * sun.intensity,
          sun.color.b * sun.intensity,
        ] as [number, number, number],
        tod: sample ?? sampleHomeTod(720),
      }
    },
    beforeRender() {
      if (options?.isWebGpuActive?.()) return
      if (!renderer.shadowMap.enabled || !renderer.shadowMap.needsUpdate) return
      scene.updateMatrixWorld()
      sceneBounds.makeEmpty()
      scene.traverseVisible((object) => {
        const mesh = object as Mesh | InstancedMesh
        if (!mesh.isMesh || (!mesh.castShadow && !mesh.receiveShadow)) return

        // Instanced furniture already maintains an aggregate local bounding box;
        // the prototype geometry alone would miss instances across the island.
        if ('isInstancedMesh' in mesh) {
          if (!mesh.boundingBox) mesh.computeBoundingBox()
          meshBounds.copy(mesh.boundingBox!)
        } else {
          if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox()
          meshBounds.copy(mesh.geometry.boundingBox!)
        }
        meshBounds.applyMatrix4(mesh.matrixWorld)
        // Deep under-island cliff stones sit strictly below the walkable surface and must not dilute shadow texel density.
        if (meshBounds.max.z < -250) return
        // Clamp deep submerged terrain skirts (e.g. Home8000001 down to -18,691 cm) so they do not bloat vertical shadow texels.
        if (meshBounds.min.z < -4000) meshBounds.min.z = -4000
        sceneBounds.union(meshBounds)
      })
      if (sceneBounds.equals(shadowBounds)) return
      shadowBounds.copy(sceneBounds)
      positionLight()
    },
    dispose() {
      disposed = true
      scene.remove(sun, sun.target, hemisphere, probe)
      homeSky.dispose()
      sun.shadow.dispose()
      scene.environment = previous.environment
      scene.background = previous.background
      scene.environmentIntensity = previous.intensity
      scene.environmentRotation.copy(previous.environmentRotation)
      scene.backgroundRotation.copy(previous.backgroundRotation)
      scene.userData.homeDayWeight = 1
      renderer.toneMapping = previous.toneMapping
      renderer.toneMappingExposure = previous.exposure
      const outputUniforms = homeOutputUniforms(renderer)
      outputUniforms.editorPaperCharSunScale.value = 1
      outputUniforms.editorPaperCharIndirectScale.value = 1
      outputUniforms.editorPaperCharFillScale.value = 0
      resetHomeDistanceTint(renderer)
      setEnvironmentReflection(renderer, WHITE, WHITE)
      setEnvironmentDiffuseWeight(renderer, 1)
      for (const entry of cache.values()) disposeEntry(entry)
      cache.clear()
      generator?.dispose()
      generator = null
    },
  }
}
