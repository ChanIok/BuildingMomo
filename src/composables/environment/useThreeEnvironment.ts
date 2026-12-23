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
  HOME_PAPER_CHAR_INDIRECT_SCALE,
  buildAlignedHomeSkySH,
  computeHomeBounceEnvironment,
  homeEnvironmentAsset,
} from '@/lib/environment/homeEnvironmentData'
import { sampleHomeTod, type HomeTodSample } from '@/lib/environment/homeTod'
import {
  setEnvironmentDiffuseWeight,
  setEnvironmentReflection,
  type ShadingQuality,
} from '@nuan5-pro/render'
import { createHomeSky } from './homeSky'
import {
  createHomeOutputUniforms,
  fillHomeOutput,
  homeOutputUniforms,
  resetHomeDistanceTint,
  updateHomeOutput,
} from './homeOutput'
import { createHomeTodCurveUniforms } from './homeTodCurve'
import { SceneAnalysisError } from '@/lib/sceneAnalysis/types'
import {
  waitForCaptureReady,
  assertImageTask,
  type AnalysisImageTask,
} from '@/lib/sceneAnalysis/images'
import { preparePmrem } from './preparePmrem'
import type { MaterialAssetProfile } from '@/stores/settingsStore'

interface EnvironmentEntry {
  target: WebGLRenderTarget | null
  texture: Texture
  hasPmrem: boolean
}

const WHITE = [1, 1, 1] as const
const STUDIO_HEMI_SKY_COLOR = 0xdcebff
const STUDIO_HEMI_GROUND_COLOR = 0xa8a49c
const STUDIO_HEMI_INTENSITY = 3.0
const STUDIO_SUN_COLOR = 0xfff5e8
const STUDIO_SUN_INTENSITY = 3.0
const STUDIO_ENV_SKY_TINT = [0.55, 0.74, 0.98] as const
const STUDIO_ENV_GROUND_TINT = [0.24, 0.23, 0.21] as const

export interface SceneEnvironmentOptions {
  onEnvironmentReady?: () => void
  prepareObject?: (root: Object3D, stale: () => boolean) => Promise<boolean>
  /** When true, WebGPU owns shadow frustum fitting so Three's WebGL2 shadow-bounds traversal is skipped. */
  isWebGpuActive?: () => boolean
  /** When true (active or pending WebGPU backend), skip allocating WebGL2 PMREM cubemaps and supply raw HDR directly. */
  isWebGpuPreferred?: () => boolean
  /** Initial material texture tier for home sky & mountain assets. */
  materialProfile?: MaterialAssetProfile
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
  let captureSky: ReturnType<typeof createHomeSky> | undefined
  let captureProfile: MaterialAssetProfile | undefined
  const curve = createHomeTodCurveUniforms()
  const output = createHomeOutputUniforms()
  const homeSky = createHomeSky(renderer, Boolean(options?.prepareObject), options?.materialProfile)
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

  function positionLight(sunLight = sun, bounds = shadowBounds) {
    // One world-space shadow volume covers all casters and receivers. Camera
    // navigation must not move its edges or consume another shadow pass.
    if (bounds.isEmpty()) center.set(0, 0, 0)
    else bounds.getCenter(center)
    const radius = bounds.isEmpty() ? 1 : bounds.getSize(direction).length() / 2
    const padding = Math.max(100, radius * 0.01)
    sunLight.target.position.copy(center)
    if (mode === 'home' && sample) direction.fromArray(sample.sunDirectionWorld)
    else direction.set(1500, 2000, 3000)
    sunLight.position
      .copy(direction.normalize())
      .multiplyScalar(radius + padding + 1)
      .add(center)
    sunLight.target.updateMatrixWorld()
    sunLight.updateMatrixWorld()
    sunLight.shadow.updateMatrices(sunLight)

    const camera = sunLight.shadow.camera
    if (bounds.isEmpty()) meshBounds.setFromCenterAndSize(center, new Vector3(2, 2, 2))
    else meshBounds.copy(bounds)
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
    sunLight.shadow.normalBias = Math.min(42, Math.max(3, texelSize * 1.1))
    sunLight.shadow.bias = -Math.min(
      0.0008,
      Math.max(0.00008, Math.max(10, texelSize * 1.25) / depthSpan)
    )
    camera.updateProjectionMatrix()
    sunLight.shadow.updateMatrices(sunLight)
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
    applyLighting(entry?.texture ?? null)
    positionLight()
    invalidate()
  }

  function applyLighting(texture: Texture | null) {
    scene.environment = texture
    scene.background = sample ? null : previous.background
    if (sample) {
      // CUE4Parse HDR direction -> UE=(Z,-X,Y) -> world=(Z,X,Y).
      // WebGLMaterials negates environment Euler angles before sampling; these
      // produce world->HDR=(Y,Z,X). Verified against the source SH coefficients,
      // not chosen by where the panorama's brightest pixel happens to sit.
      const bounce = computeHomeBounceEnvironment(sample)
      const outputUniforms = homeOutputUniforms(renderer)
      outputUniforms.editorPaperCharSunScale.value = bounce.paperCharSunScale
      outputUniforms.editorPaperCharIndirectScale.value = HOME_PAPER_CHAR_INDIRECT_SCALE
      outputUniforms.editorPaperCharFillScale.value = bounce.paperCharFillScale
      scene.environmentRotation.set(Math.PI / 2, 0, Math.PI / 2, 'XYZ')
      scene.environmentIntensity = bounce.envIntensity
      scene.userData.homeDayWeight = bounce.dayWeight
      sun.color.setRGB(...sample.directSunColor)
      // Environment pixels (GBufferB.a bit7 == 0) receive unclamped CLFS_BaseLightMuti inline;
      // PaperCharacter pixels (bit7 == 1) scale down via editorPaperCharSunScale.
      sun.intensity = bounce.sunIntensity

      // PC SM5 TOD_SkyLight is never tinted by HemisphereSkyLightDiffuseTint;
      // align horizontal sky SH azimuth to sunDirectionWorld.xy while keeping +Z invariant.
      hemisphere.intensity = 0
      probe.intensity = bounce.probeIntensity
      if (bounce.probeIntensity > 0) {
        const invSky = 1 / bounce.probeIntensity
        const sh = bounce.shCoefficients
        for (let i = 0; i < 9; i++) {
          probe.sh.coefficients[i]!.set(
            sh[i * 3]! * invSky,
            sh[i * 3 + 1]! * invSky,
            sh[i * 3 + 2]! * invSky
          )
        }
      } else {
        const alignedSkySH = buildAlignedHomeSkySH(sample.skyColor, sample.sunDirectionWorld)
        alignedSkySH.forEach((coefficient, index) => {
          probe.sh.coefficients[index]!.set(coefficient[0], coefficient[1], coefficient[2])
        })
      }

      setEnvironmentDiffuseWeight(renderer, 0)
      setEnvironmentReflection(
        renderer,
        sample.generalReflectionTint,
        sample.waterReflectionTint,
        sample.skyColor,
        bounce.groundColor
      )
    } else {
      // Lightweight studio daylight: Z-up sky hemisphere fill + zero-texture procedural sky backdrop.
      const outputUniforms = homeOutputUniforms(renderer)
      outputUniforms.editorPaperCharSunScale.value = 1
      outputUniforms.editorPaperCharIndirectScale.value = 1
      outputUniforms.editorPaperCharFillScale.value = 0
      scene.environmentRotation.set(Math.PI / 2, 0, 0, 'XYZ')
      scene.backgroundRotation.copy(previous.backgroundRotation)
      scene.environmentIntensity = 0.65
      scene.userData.homeDayWeight = 1
      sun.color.set(STUDIO_SUN_COLOR)
      sun.intensity = STUDIO_SUN_INTENSITY
      hemisphere.color.set(STUDIO_HEMI_SKY_COLOR)
      hemisphere.groundColor.set(STUDIO_HEMI_GROUND_COLOR)
      hemisphere.intensity = STUDIO_HEMI_INTENSITY
      probe.intensity = 0
      hemisphere.position.set(0, 0, 1)
      setEnvironmentDiffuseWeight(renderer, 0)
      setEnvironmentReflection(renderer, WHITE, WHITE, STUDIO_ENV_SKY_TINT, STUDIO_ENV_GROUND_TINT)
    }
  }

  // Captures are serialized. Keep the async sky work private, including the map's
  // cloud curve. Only WebGL's synchronous draw needs the renderer-bound uniforms.
  async function prepareCapture(
    minute: number,
    profile: MaterialAssetProfile,
    task: AnalysisImageTask
  ) {
    if (disposed || homeFailed)
      throw new SceneAnalysisError('unavailable', 'Home lighting unavailable')
    const next = sampleHomeTod(minute)
    if (!captureSky || captureProfile !== profile) {
      captureSky?.dispose()
      captureSky = createHomeSky(renderer, false, profile, curve, output)
      captureProfile = profile
    }
    const sky = captureSky
    const version = generation
    fillHomeOutput(output, next)
    let ready = false
    const prepare = async () => {
      await Promise.all([ensureHomePmrem(), sky.load(), sky.update(next)])
      ready = true
    }
    await waitForCaptureReady(
      task.signal,
      () => {
        task.assertCurrent()
        return ready
      },
      'Timed out preparing home lighting',
      task.waitBudget,
      prepare
    )
    assertImageTask(task)
    const entry = cache.get('home')
    if (disposed || version !== generation || !entry || !sky.isCaptureReady())
      throw new SceneAnalysisError('unavailable', 'Home lighting unavailable')

    const homeTexture = entry.texture
    function drawWebGl(draw: () => Uint8Array) {
      const previousSample = sample
      const previousMode = mode
      const texture = scene.environment
      const background = scene.background
      const tone = renderer.toneMapping
      const exposure = renderer.toneMappingExposure
      const uniforms = homeOutputUniforms(renderer)
      // Shader bindings keep the uniform objects. Swap their values so the live
      // vectors and matrices are never overwritten by the capture grading.
      const bindings = Object.keys(uniforms).map((key) => {
        const name = key as keyof typeof uniforms
        const uniform = uniforms[name]
        return { uniform, saved: uniform.value, value: output[name].value }
      })
      try {
        for (const { uniform, value } of bindings) uniform.value = value
        mode = 'home'
        sample = next
        updateHomeOutput(renderer, next)
        applyLighting(homeTexture)
        return draw()
      } finally {
        mode = previousMode
        sample = previousSample
        applyLighting(texture)
        renderer.toneMapping = tone
        renderer.toneMappingExposure = exposure
        scene.background = background
        for (const { uniform, saved } of bindings) uniform.value = saved
      }
    }
    return { sample: next, texture: homeTexture, sky: sky.root, curve, output, drawWebGl }
  }

  return {
    prepareCapture,
    currentLighting: () => ({ lightingMode: mode, todMinute: sample?.minute ?? null }),
    update,
    prepare,
    skyRoot: homeSky.root,
    isSkyReady: () => mode === 'studio' || homeSky.isCaptureReady(),
    setMaterialProfile(profile: MaterialAssetProfile): Promise<void> {
      if (disposed) return Promise.resolve()
      if (captureSky && captureProfile !== profile) {
        captureSky.dispose()
        captureSky = undefined
      }
      const reload = homeSky.setMaterialProfile(profile)
      const version = generation
      invalidate()
      return reload
        .then(async () => {
          if (disposed || version !== generation || homeFailed || mode !== 'home') return
          if (options?.prepareObject) {
            const stale = () => disposed || version !== generation || homeFailed || mode !== 'home'
            await options.prepareObject(homeSky.root, stale)
            if (stale()) return
          }
          homeSky.reveal?.()
          invalidate()
        })
        .catch((error) => {
          if (!disposed && version === generation) {
            console.warn('[Home environment] Failed to reload home sky tier:', error)
          }
        })
    },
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
      captureSky?.dispose()
      captureSky = undefined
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
      const direction = sample
        ? new Vector3().fromArray(sample.sunDirectionWorld).normalize()
        : sun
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
    beforeRender(captureSun?: DirectionalLight) {
      if (options?.isWebGpuActive?.()) return
      if (!captureSun && (!renderer.shadowMap.enabled || !renderer.shadowMap.needsUpdate)) return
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
      if (captureSun) return positionLight(captureSun, sceneBounds)
      if (sceneBounds.equals(shadowBounds)) return
      shadowBounds.copy(sceneBounds)
      positionLight()
    },
    dispose() {
      disposed = true
      scene.remove(sun, sun.target, hemisphere, probe)
      captureSky?.dispose()
      captureSky = undefined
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
