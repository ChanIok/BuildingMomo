import {
  BufferGeometry,
  DoubleSide,
  Euler,
  Group,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  Quaternion,
  ShaderMaterial,
  PlaneGeometry,
  SRGBColorSpace,
  NoColorSpace,
  DataTexture,
  FloatType,
  RGBAFormat,
  LinearFilter,
  Texture,
  Vector3,
  type WebGLRenderer,
} from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js'
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import { HOME_SKY_ASSET_QUERY, homeCloudPlacements } from '@/lib/environment/homeSkyData'
import type { HomeTodSample } from '@/lib/environment/homeTod'
import { fetchTerrainTierArrayBuffer } from '@/lib/environment/terrainAssetUrl'
import { matrixTransform } from '@/lib/transform/matrixTransform'
import type { MaterialAssetProfile } from '@/stores/settingsStore'
import { homeOutputUniforms } from './homeOutput'
import { sampleAtmosphere } from '@/lib/environment/homeAtmosphere'
import { createHomeMountains } from './homeMountains'
import { homeTodCurveShader, homeTodCurveUniforms } from './homeTodCurve'

const skyVertex = /* glsl */ `
uniform mat4 skyProjectionInverse;
uniform mat4 skyCameraWorld;
varying vec3 skyDirection;
void main() {
  vec4 nearPoint = skyProjectionInverse * vec4(position.xy, -1., 1.);
  vec4 farPoint = skyProjectionInverse * vec4(position.xy, 1., 1.);
  skyDirection = mat3(skyCameraWorld) * (farPoint.xyz / farPoint.w - nearPoint.xyz / nearPoint.w);
  gl_Position = vec4(position.xy, 1., 1.);
}
`

const skyFragment = /* glsl */ `
uniform sampler2D atmosphere;
uniform vec3 sunDirection;
uniform vec3 sunColor;
uniform float sunVisible;
varying vec3 skyDirection;
void main() {
  vec3 direction = normalize(skyDirection);
  vec2 horizontal = direction.xy;
  vec2 solar = sunDirection.xy;
  float cosine = dot(horizontal, solar) / max(length(horizontal) * length(solar), 1e-6);
  float azimuth = acos(clamp(cosine, -1., 1.)) / 3.14159265;
  float elevation = asin(clamp(direction.z, 0., 1.)) / 1.57079633;
  vec3 sky = texture2D(atmosphere, vec2(azimuth, elevation)).rgb;
  float disk = smoothstep(cos(.014), cos(.011), dot(direction, sunDirection));
  sky += sunColor * disk * sunVisible * 6.;
  gl_FragColor = vec4(sky, 1.);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`

const cloudVertex = /* glsl */ `
varying vec2 cloudUv;
void main() {
  cloudUv = uv;
  gl_Position = projectionMatrix * vec4(mat3(viewMatrix) * position, 1.);
  gl_Position.z = gl_Position.w;
}
`

const cloudFragment = /* glsl */ `
${homeTodCurveShader}
uniform sampler2D cloudAtlas;
uniform vec3 cloudShade;
uniform vec3 cloudMid;
uniform vec3 cloudLight;
uniform float maskThreshold;
varying vec2 cloudUv;
void main() {
  vec4 packed = texture2D(cloudAtlas, cloudUv);
  if (packed.a < maskThreshold) discard;
  // M_StaticClouds / MI_StaticClouds_01: the SRGB view decodes RGB, never alpha.
  // The source shader blends shade -> mid/white with R, then -> bloom with G;
  // A is opacity. B is not a blue albedo channel.
  vec3 color = mix(cloudShade, cloudMid, packed.r);
  color = mix(color, cloudLight, packed.g);
  color *= homeCloudTODColor();
  gl_FragColor = vec4(color, packed.a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`

function disposePackedAssets(root: Group, curve: Texture | null) {
  const textures = new Set<Texture>()
  if (curve) textures.add(curve)
  root.traverse((object) => {
    if (!(object instanceof Mesh)) return
    object.geometry.dispose()
    for (const material of Array.isArray(object.material) ? object.material : [object.material]) {
      for (const value of Object.values(material)) if (value instanceof Texture) textures.add(value)
      material.dispose()
    }
  })
  const images = new Set<unknown>()
  for (const texture of textures) {
    if (texture.source?.data) images.add(texture.source.data)
    if (texture.image) images.add(texture.image)
    texture.dispose()
  }
  for (const image of images) {
    if (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) image.close()
  }
}

/** Source cloud meshes and masks, without volumetric raymarch/OIT or animation.
 * Background directions are camera-relative; editor objects keep real coordinates. */
export function createHomeSky(
  renderer: WebGLRenderer,
  deferReveal = false,
  initialProfile: MaterialAssetProfile = 'full',
  todCurve = homeTodCurveUniforms(renderer),
  output = homeOutputUniforms(renderer)
) {
  const root = new Group()
  root.name = 'home-sky'
  const mountains = createHomeMountains()
  root.add(mountains.root)
  const width = 96,
    height = 64
  const radiance = new Float32Array(width * height * 4)
  const atmosphere = new DataTexture(radiance, width, height, RGBAFormat, FloatType)
  atmosphere.minFilter = atmosphere.magFilter = LinearFilter
  let atmosphereMinute = -1
  let atmosphereRevision = 0
  let atmospherePending: { minute: number; promise: Promise<void> } | undefined
  const sky = new ShaderMaterial({
    vertexShader: skyVertex,
    fragmentShader: skyFragment,
    side: DoubleSide,
    depthWrite: false,
    fog: false,
    uniforms: {
      ...output,
      atmosphere: { value: atmosphere },
      skyProjectionInverse: { value: new Matrix4() },
      skyCameraWorld: { value: new Matrix4() },
      sunDirection: { value: new Vector3() },
      sunColor: { value: new Vector3() },
      sunVisible: { value: 0 },
    },
  })
  const dome = new Mesh(new PlaneGeometry(2, 2), sky)
  dome.name = 'home-sky-dome'
  dome.frustumCulled = false
  dome.renderOrder = -10000
  dome.raycast = () => {}
  dome.visible = false
  dome.onBeforeRender = (_renderer, _scene, camera) => {
    sky.uniforms.skyProjectionInverse!.value.copy(camera.projectionMatrixInverse)
    sky.uniforms.skyCameraWorld!.value.copy(camera.matrixWorld)
  }
  root.add(dome)

  const cloudUniforms = {
    ...output,
    ...todCurve,
    cloudAtlas: { value: null as Texture | null },
    cloudShade: { value: new Vector3(1, 1, 1) },
    cloudMid: { value: new Vector3(1, 1, 1) },
    cloudLight: { value: new Vector3(1, 1, 1) },
  }
  const materials = [0.001, 0.3333].map(
    (maskThreshold) =>
      new ShaderMaterial({
        vertexShader: cloudVertex,
        fragmentShader: cloudFragment,
        uniforms: { ...cloudUniforms, maskThreshold: { value: maskThreshold } },
        transparent: true,
        side: DoubleSide,
        depthWrite: false,
        fog: false,
      })
  )
  let disposed = false
  let revealed = !deferReveal
  let assetsLoaded = false
  let loadRequested = false
  let materialProfile: MaterialAssetProfile = initialProfile
  let loadedProfile: MaterialAssetProfile | null = null
  let loadGeneration = 0
  let loadController: AbortController | null = null
  let pending: Promise<void> | null = null
  let packedScene: Group | null = null
  let packedCurve: Texture | null = null
  const cloudGeometries: BufferGeometry[] = []
  const cloudMeshes: Mesh[] = []

  function syncVisibility() {
    const show = revealed && atmosphereMinute >= 0
    dome.visible = show
    mountains.root.visible = show && assetsLoaded
    cloudMeshes.forEach((mesh) => (mesh.visible = show))
  }

  function clearLoadedAssets() {
    for (const mesh of cloudMeshes) mesh.removeFromParent()
    cloudMeshes.length = 0
    for (const geometry of cloudGeometries) geometry.dispose()
    cloudGeometries.length = 0
    mountains.clear()
    cloudUniforms.cloudAtlas.value = null
    todCurve.editorCloudTODCurve.value = null
    todCurve.editorCloudTODReady.value = false
    if (packedScene) {
      disposePackedAssets(packedScene, packedCurve)
      packedScene = null
      packedCurve = null
    }
    assetsLoaded = false
    loadedProfile = null
  }

  function load() {
    if (disposed) return Promise.resolve()
    loadRequested = true
    if (pending) return pending
    if (assetsLoaded && loadedProfile === materialProfile) return Promise.resolve()

    const targetProfile = materialProfile
    const request = ++loadGeneration
    const activeController = new AbortController()
    loadController = activeController
    const { signal } = activeController

    const task = (async () => {
      const draco = new DRACOLoader().setDecoderPath(import.meta.env.BASE_URL + 'draco/')
      const loader = new GLTFLoader().setDRACOLoader(draco).setMeshoptDecoder(MeshoptDecoder)
      const meshIds = [...new Set(homeCloudPlacements.map((value) => value.mesh))]
      let model: Awaited<ReturnType<GLTFLoader['parseAsync']>>
      try {
        const { bytes } = await fetchTerrainTierArrayBuffer(
          'home-sky',
          targetProfile,
          HOME_SKY_ASSET_QUERY,
          'Home sky GLB',
          signal
        )
        if (disposed || request !== loadGeneration || signal.aborted) return
        model = await loader.parseAsync(bytes, '')
      } catch (error) {
        if (disposed || request !== loadGeneration || signal.aborted) return
        throw error
      } finally {
        draco.dispose()
      }

      let curve: Texture | null = null
      const sources = new Map<string, Mesh>()
      model.scene.traverse((object) => {
        if (object instanceof Mesh) sources.set(object.name, object)
      })
      try {
        const metadata = model.parser.json.extras?.homeSky
        if (metadata?.version !== 1 || !Number.isInteger(metadata.cloudTodTexture))
          throw new Error('Invalid home sky package')
        curve = await model.parser.getDependency('texture', metadata.cloudTodTexture)
        if (!curve || meshIds.some((id) => !sources.has(`S_StaticClouds_0${id}`)))
          throw new Error('Missing home sky assets')
      } catch (error) {
        disposePackedAssets(model.scene, curve)
        throw error
      }
      if (disposed || request !== loadGeneration || signal.aborted) {
        disposePackedAssets(model.scene, curve)
        return
      }
      if (packedScene || cloudMeshes.length > 0) {
        clearLoadedAssets()
      }
      packedScene = model.scene
      packedCurve = curve
      const cloudSource = sources.get('S_StaticClouds_01')!
      if (!(cloudSource.material instanceof MeshBasicMaterial)) {
        clearLoadedAssets()
        throw new Error('Invalid home cloud material')
      }
      const atlas = cloudSource.material.map
      if (!atlas) {
        clearLoadedAssets()
        throw new Error('Missing home cloud atlas')
      }
      atlas.colorSpace = SRGBColorSpace
      atlas.flipY = false
      cloudUniforms.cloudAtlas.value = atlas
      // The original GPU atlas is linear float data. Its exported PNG stores
      // quantized/clamped numeric values, not sRGB colour. No row-mixing mipmaps.
      curve.colorSpace = NoColorSpace
      curve.flipY = false
      curve.generateMipmaps = false
      curve.minFilter = curve.magFilter = LinearFilter
      todCurve.editorCloudTODCurve.value = curve
      todCurve.editorCloudTODReady.value = true
      const buckets: BufferGeometry[][] = [[], []]
      const gltfToUE = new Matrix4().makeRotationX(Math.PI / 2).scale(new Vector3(100, 100, 100))
      for (const item of homeCloudPlacements) {
        const geometry = sources.get(`S_StaticClouds_0${item.mesh}`)!.geometry.clone()
        for (const name of Object.keys(geometry.attributes)) {
          if (name !== 'position' && name !== 'uv') geometry.deleteAttribute(name)
        }
        const [roll, pitch, yaw] = item.rotation.map((value) => (value * Math.PI) / 180)
        const rotation = new Quaternion().setFromEuler(new Euler(-roll!, -pitch!, yaw!, 'ZYX'))
        const transform = new Matrix4().compose(
          new Vector3(...item.position),
          rotation,
          new Vector3(...item.scale)
        )
        matrixTransform.applyParentFlipInPlace(transform)
        geometry.applyMatrix4(transform.multiply(gltfToUE))
        buckets[item.masked ? 1 : 0]!.push(geometry)
      }
      buckets.forEach((geometries, index) => {
        const merged = mergeGeometries(geometries)
        geometries.forEach((geometry) => geometry.dispose())
        if (!merged) return
        cloudGeometries.push(merged)
        const mesh = new Mesh(merged, materials[index]!)
        mesh.name = `home-static-clouds-${index}`
        mesh.frustumCulled = false
        mesh.renderOrder = -9999 + index
        mesh.raycast = () => {}
        mesh.visible = false
        cloudMeshes.push(mesh)
        root.add(mesh)
      })
      mountains.setAssets(sources)
      assetsLoaded = true
      loadedProfile = targetProfile
      syncVisibility()
    })().finally(() => {
      if (request === loadGeneration) {
        pending = null
        loadController = null
      }
    })
    pending = task
    return task
  }

  function setMaterialProfile(nextProfile: MaterialAssetProfile): Promise<void> {
    if (disposed || nextProfile === materialProfile) return Promise.resolve()
    materialProfile = nextProfile
    if (!loadRequested && !assetsLoaded && !pending) return Promise.resolve()

    loadGeneration++
    loadController?.abort()
    loadController = null
    pending = null
    clearLoadedAssets()
    syncVisibility()
    return load()
  }

  function prepareAtmosphere(sample: HomeTodSample) {
    if (atmosphereMinute === sample.minute) {
      if (atmospherePending) {
        atmosphereRevision++
        atmospherePending = undefined
      }
      return Promise.resolve()
    }
    if (atmospherePending?.minute === sample.minute) return atmospherePending.promise
    const version = ++atmosphereRevision
    const promise = (async () => {
      const next = new Float32Array(radiance.length)
      const dayWeight = Math.max(0, Math.min(1, 0.5 + 0.5 * sample.swapLightFactor))
      const nightWeight = 1 - dayWeight
      const moonElevation = Math.max(0, Math.min(1, sample.atmosphereSunDirectionWorld[2] / 0.57))
      const nightGlowScale = 0.55 + 0.45 * moonElevation
      let start = performance.now()
      for (let y = 0; y < height; y++) {
        if (disposed || version !== atmosphereRevision) return
        const elevation = ((y / (height - 1)) * Math.PI) / 2
        // SM_Skysphere_InverseUV has V = .5 - elevation / PI.
        // Source shader: radiance * FinalBoost * (1 + pow(t, power) * HorizonBoost).
        const t = Math.max(
          0,
          Math.min(
            1,
            (0.5 - elevation / Math.PI - (1 - sample.skyHorizonOffset)) / sample.skyHorizonWidth
          )
        )
        const horizon = t ** sample.skyGradientPower
        const nightAirglow =
          nightWeight * nightGlowScale * (0.42 + 0.45 * (1 - y / (height - 1)) ** 1.6)
        for (let x = 0; x < width; x++) {
          const color = sampleAtmosphere(
            sample.atmosphere,
            elevation,
            (x / (width - 1)) * Math.PI,
            sample.atmosphereSunDirectionWorld[2]
          )
          const offset = (y * width + x) * 4
          for (let c = 0; c < 3; c++) {
            const scattered =
              color[c]! * sample.skyZenith[c]! * (1 + horizon * sample.skyHorizon[c]!)
            const airglow = nightAirglow * sample.atmosphere.fogColor[c]!
            next[offset + c] = scattered + airglow
          }
          next[offset + 3] = 1
        }
        if (performance.now() - start >= 3) {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
          start = performance.now()
        }
      }
      if (disposed || version !== atmosphereRevision) return
      radiance.set(next)
      atmosphereMinute = sample.minute
      atmosphere.needsUpdate = true
    })().finally(() => {
      if (version === atmosphereRevision) atmospherePending = undefined
    })
    atmospherePending = { minute: sample.minute, promise }
    return promise
  }

  return {
    root,
    isCaptureReady: () => revealed && !pending && !atmospherePending && dome.visible,
    load,
    setMaterialProfile,
    reveal() {
      if (disposed || revealed) return
      revealed = true
      syncVisibility()
    },
    async update(sample: HomeTodSample) {
      todCurve.editorCloudTODTime.value = sample.minute / 1440
      sky.uniforms.sunDirection!.value.fromArray(sample.atmosphereSunDirectionWorld)
      sky.uniforms.sunColor!.value.fromArray(sample.sunColor)
      sky.uniforms.sunVisible!.value = sample.sunVisible
      const dayWeight = Math.max(0, Math.min(1, 0.5 + 0.5 * sample.swapLightFactor))
      const nightWeight = 1 - dayWeight
      const hour = sample.minute / 60
      // home-sky.glb's 8-bit CA_CloudTODColor clamps Midday MPC_TOD.CloudTint [1.363, 1.610, 1.780]
      // to [1, 1, 1]; restore the HDR boost over the Midday window while leaving sunrise/dusk/night untouched.
      const middayCloudWeight =
        dayWeight *
        Math.max(0, Math.min(1, (hour - 6) * 2)) *
        Math.max(0, Math.min(1, (20.5 - hour) * 2))
      const cloudHdrR = 1 + 0.363 * middayCloudWeight
      const cloudHdrG = 1 + 0.61 * middayCloudWeight
      const cloudHdrB = 1 + 0.78 * middayCloudWeight
      // Daytime keeps authored cumulus shading under native 1.0x exposure;
      // nighttime narrows the 50:1 shade-to-bloom spread to ~2.5:1 while homeCloudTODColor() owns overall night luminance.
      cloudUniforms.cloudShade.value.set(
        (sample.cloudShade[0] * dayWeight + 0.42 * nightWeight) * cloudHdrR,
        (sample.cloudShade[1] * dayWeight + 0.52 * nightWeight) * cloudHdrG,
        (sample.cloudShade[2] * dayWeight + 0.78 * nightWeight) * cloudHdrB
      )
      cloudUniforms.cloudMid.value.set(
        (dayWeight + 0.68 * nightWeight) * cloudHdrR,
        (dayWeight + 0.76 * nightWeight) * cloudHdrG,
        (dayWeight + 0.96 * nightWeight) * cloudHdrB
      )
      const nightLightScale = 0.32
      cloudUniforms.cloudLight.value.set(
        sample.cloudLight[0] * (dayWeight + nightLightScale * nightWeight) * cloudHdrR,
        sample.cloudLight[1] * (dayWeight + nightLightScale * nightWeight) * cloudHdrG,
        sample.cloudLight[2] * (dayWeight + nightLightScale * nightWeight) * cloudHdrB
      )
      mountains.update(sample)

      await prepareAtmosphere(sample)
      if (disposed || atmosphereMinute !== sample.minute) return
      syncVisibility()
    },
    dispose() {
      disposed = true
      loadGeneration++
      loadController?.abort()
      loadController = null
      pending = null
      clearLoadedAssets()
      mountains.dispose()
      root.removeFromParent()
      dome.geometry.dispose()
      atmosphere.dispose()
      sky.dispose()
      materials.forEach((material) => material.dispose())
    },
  }
}
