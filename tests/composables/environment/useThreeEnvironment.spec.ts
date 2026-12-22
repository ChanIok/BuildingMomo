import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  Box3,
  BoxGeometry,
  DirectionalLight,
  HemisphereLight,
  LightProbe,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  Scene,
  Texture,
  Vector3,
  type WebGLRenderer,
} from 'three'
import { createSceneEnvironment } from '@/composables/environment/useThreeEnvironment'
import {
  computeHomeExposure,
  homeOutputUniforms,
  resetHomeDistanceTint,
} from '@/composables/environment/homeOutput'
import {
  HOME_LIGHT_UNIT_SCALE,
  HOME_PAPER_CHAR_INDIRECT_SCALE,
  homeLumenSkyBoost,
  homeSkyVisibility,
} from '@/lib/environment/homeEnvironmentData'
import { sampleHomeTod } from '@/lib/environment/homeTod'
import { setEnvironmentDiffuseWeight, setEnvironmentReflection } from '@nuan5-pro/render'

vi.mock('three', async (importOriginal) => {
  const three = await importOriginal<typeof import('three')>()
  return {
    ...three,
    PMREMGenerator: class {
      fromScene() {
        return { texture: new three.Texture(), dispose: vi.fn() }
      }
      fromEquirectangular() {
        return this.fromScene()
      }
      dispose() {}
    },
  }
})
vi.mock('@nuan5-pro/render', () => ({
  setEnvironmentDiffuseWeight: vi.fn(),
  setEnvironmentReflection: vi.fn(),
}))
const skyState = vi.hoisted(() => ({
  reveal: vi.fn(),
  load: vi.fn(async () => {}),
  setMaterialProfile: vi.fn(async () => {}),
  update: vi.fn(async () => {}),
  hdrLoad: vi.fn(async () => new Texture()),
}))
vi.mock('@/composables/environment/homeSky', () => ({
  createHomeSky: () => ({
    root: new Group(),
    isCaptureReady: () => true,
    dispose: vi.fn(),
    update: skyState.update,
    load: skyState.load,
    setMaterialProfile: skyState.setMaterialProfile,
    reveal: skyState.reveal,
  }),
}))
vi.mock('three/addons/loaders/HDRLoader.js', () => ({
  HDRLoader: class {
    async loadAsync() {
      return skyState.hdrLoad()
    }
  },
}))
vi.mock('@/composables/environment/homeOutput', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/composables/environment/homeOutput')>()
  return {
    ...actual,
    updateHomeOutput: vi.fn(),
    resetHomeDistanceTint: vi.fn(),
  }
})
vi.mock('@/composables/environment/preparePmrem', () => ({
  preparePmrem: async (
    _renderer: unknown,
    generator: { fromEquirectangular(texture: Texture): unknown },
    texture: Texture
  ) => generator.fromEquirectangular(texture),
}))

let scene: Scene
let renderer: WebGLRenderer
let environment: ReturnType<typeof createSceneEnvironment>
let sun: DirectionalLight
const invalidate = vi.fn()

beforeEach(() => {
  scene = new Scene()
  renderer = {
    toneMapping: 3,
    toneMappingExposure: 0.8,
    capabilities: { maxTextureSize: 8192 },
    shadowMap: { enabled: true, needsUpdate: false },
  } as unknown as WebGLRenderer
  environment = createSceneEnvironment(renderer, scene, invalidate)
  sun = scene.getObjectByName('editor-environment-sun') as DirectionalLight
  sun.shadow.camera.up.set(0, 0, 1)
  environment.update('studio', 720)
  invalidate.mockClear()
})

it('isolates a night capture from studio and restores lighting even when WebGL drawing fails', async () => {
  const texture = scene.environment
  const intensity = sun.intensity
  const originalFilm = homeOutputUniforms(renderer).editorHomeFilm.value
  const task = { signal: new AbortController().signal, assertCurrent() {} }
  const night = await environment.prepareCapture(1320, 'full', task)
  expect(night.sky).not.toBe(environment.skyRoot)
  expect(night.sample.minute).toBe(1320)
  expect(environment.currentLighting()).toEqual({ lightingMode: 'studio', todMinute: null })
  expect(scene.environment).toBe(texture)
  expect(() =>
    night.drawWebGl(() => {
      expect(environment.materialLighting().tod.minute).toBe(1320)
      expect(scene.environment).toBe(night.texture)
      expect(homeOutputUniforms(renderer).editorHomeFilm.value).toBe(
        night.output.editorHomeFilm.value
      )
      throw new Error('draw failed')
    })
  ).toThrow('draw failed')
  expect(scene.environment).toBe(texture)
  expect(sun.intensity).toBe(intensity)
  expect(homeOutputUniforms(renderer).editorHomeFilm.value).toBe(originalFilm)
  expect(environment.currentLighting()).toEqual({ lightingMode: 'studio', todMinute: null })
  expect(environment.skyRoot.visible).toBe(false)
})

it('cancels a pending private sky without changing the viewport or blocking the next time', async () => {
  const controller = new AbortController()
  const task = { signal: controller.signal, assertCurrent() {} }
  const pending = Promise.withResolvers<void>()
  skyState.update.mockReturnValueOnce(pending.promise)
  const first = environment.prepareCapture(720, 'full', task)
  controller.abort()
  await expect(first).rejects.toMatchObject({ code: 'cancelled' })
  pending.resolve()
  const next = await environment.prepareCapture(1440, 'full', {
    signal: new AbortController().signal,
    assertCurrent() {},
  })
  expect(next.sample.minute).toBe(0)
  expect(environment.currentLighting()).toEqual({ lightingMode: 'studio', todMinute: null })
})

afterEach(() => {
  environment.dispose()
  scene.traverse((object) => {
    if (object instanceof Mesh) {
      object.geometry.dispose()
      const material = object.material as MeshBasicMaterial
      material.dispose()
    }
  })
})

function addIsland() {
  const terrain = new Mesh(new BoxGeometry(50000, 40000, 6000), new MeshBasicMaterial())
  terrain.position.set(-2000, -18000, -1000)
  terrain.receiveShadow = true
  scene.add(terrain)
  return terrain
}

it('enables LightProbe SH in economy and preserves TOD and studio transitions', async () => {
  const cheapScene = new Scene()
  const cheap = createSceneEnvironment(renderer, cheapScene, invalidate, 'economy')
  try {
    await Promise.all([environment.prepare('home', 720), cheap.prepare('home', 720)])
    for (const minute of [0, 360, 720, 1080]) {
      environment.update('home', minute)
      cheap.update('home', minute)
      const fullProbe = scene.getObjectByName('editor-home-source-irradiance') as LightProbe
      const cheapProbe = cheapScene.getObjectByName('editor-home-source-irradiance') as LightProbe
      const fill = cheapScene.getObjectByName('editor-environment-fill') as HemisphereLight
      expect(cheapProbe).toBeInstanceOf(LightProbe)
      expect(cheapProbe.intensity).toBe(fullProbe.intensity)
      expect(fill.intensity).toBe(0)
      fullProbe.sh.coefficients.forEach((coeff, i) => {
        expect(cheapProbe.sh.coefficients[i]!.distanceTo(coeff)).toBeLessThan(1e-8)
      })
      const cheapSun = cheapScene.getObjectByName('editor-environment-sun') as DirectionalLight
      expect(cheapSun.color.toArray()).toEqual(sun.color.toArray())
      expect(cheapSun.intensity).toBe(sun.intensity)
    }
    cheap.update('studio', 720)
    const fill = cheapScene.getObjectByName('editor-environment-fill') as HemisphereLight
    const cheapProbe = cheapScene.getObjectByName('editor-home-source-irradiance') as LightProbe
    expect(fill.intensity).toBe(3)
    expect(cheapProbe.intensity).toBe(0)
    expect(cheapScene.userData.homeDayWeight).toBe(1)
    expect(fill.position.toArray()).toEqual([0, 0, 1])
    expect(cheapScene.environmentRotation.x).toBeCloseTo(Math.PI / 2, 6)
    expect(cheapScene.environmentRotation.y).toBeCloseTo(0, 6)
    expect(cheapScene.environmentRotation.z).toBeCloseTo(0, 6)
    expect(setEnvironmentDiffuseWeight).toHaveBeenLastCalledWith(renderer, 0)
    cheap.update('home', 720)
    expect(fill.intensity).toBe(0)
    expect(cheapScene.userData.homeDayWeight).toBe(1)
  } finally {
    cheap.dispose()
    expect(cheapScene.userData.homeDayWeight).toBe(1)
  }
})

it('updates terrain specular radiance, untinted upper SH, lower-hemisphere bounce, homeDayWeight and SLW tint with TOD', async () => {
  await environment.prepare('home', 720)
  environment.update('home', 720)
  expect(scene.userData.homeDayWeight).toBe(1)
  const noonCall = vi.mocked(setEnvironmentReflection).mock.lastCall
  expect(noonCall?.[1]).toEqual([0.3, 0.21, 0.18])
  const noon = noonCall?.[4]
  expect(noon).toHaveLength(3)
  expect(noon!.every((channel) => channel > 0)).toBe(true)

  const probe = scene.getObjectByName('editor-home-source-irradiance') as LightProbe
  expect(HOME_LIGHT_UNIT_SCALE).toBe(1)
  // Environment pixels (GBufferB.a bit7 == 0) take unclamped CLFS_BaseLightMuti (7 * 4.2 = 29.4);
  // PaperCharacter pixels (bit7 == 1) scale down via editorPaperCharSunScale to exact 7.0.
  expect(sun.intensity).toBeCloseTo(29.4, 6)
  const outputUniforms = homeOutputUniforms(renderer)
  expect(outputUniforms.editorPaperCharSunScale.value).toBeCloseTo(1 / 4.2, 6)
  expect(sun.intensity * outputUniforms.editorPaperCharSunScale.value).toBeCloseTo(7, 6)
  expect(outputUniforms.editorPaperCharIndirectScale.value).toBe(HOME_PAPER_CHAR_INDIRECT_SCALE)
  expect(outputUniforms.editorPaperCharFillScale.value).toBe(1.1)
  expect(probe.intensity).toBeCloseTo(
    (3 * homeLumenSkyBoost(1) * homeSkyVisibility(1)) / HOME_LIGHT_UNIT_SCALE,
    6
  )
  expect(probe.intensity).toBeCloseTo(3.3, 6)
  expect(scene.environmentIntensity).toBeCloseTo((3 * 0.9) / HOME_LIGHT_UNIT_SCALE, 6)
  const noonSample = sampleHomeTod(720)
  const noonExposure = computeHomeExposure(noonSample)
  expect(noonExposure).toBeGreaterThanOrEqual(0.65)
  expect(noonExposure).toBeLessThanOrEqual(0.67)
  expect(scene.environmentIntensity * noonExposure).toBeCloseTo(1.78, 1)

  const evalShOverPi = (nx: number, ny: number, nz: number) =>
    probe.sh
      .getIrradianceAt(new Vector3(nx, ny, nz).normalize(), new Vector3())
      .multiplyScalar(probe.intensity / Math.PI)

  const upOverPi = evalShOverPi(0, 0, 1)
  const negXOverPi = evalShOverPi(-1, 0, 0)
  const posXOverPi = evalShOverPi(1, 0, 0)
  const negYOverPi = evalShOverPi(0, -1, 0)
  const posYOverPi = evalShOverPi(0, 1, 0)
  const down45OverPi = evalShOverPi(-1, 0, -1)
  const downOverPi = evalShOverPi(0, 0, -1)

  // +Z upward irradiance stays locked to Live UE5 frame96039 Lawn_bg ([0.68..0.74, 0.89..0.96, 1.90..1.98]).
  expect(upOverPi.x).toBeGreaterThanOrEqual(0.68)
  expect(upOverPi.x).toBeLessThanOrEqual(0.74)
  expect(upOverPi.y).toBeGreaterThanOrEqual(0.89)
  expect(upOverPi.y).toBeLessThanOrEqual(0.96)
  expect(upOverPi.z).toBeGreaterThanOrEqual(1.9)
  expect(upOverPi.z).toBeLessThanOrEqual(1.98)
  // Upper hemisphere keeps crisp cool sky-blue shadows (B/R > 2.4) while sunlit surfaces stay neutral-warm.
  const noonDirectR = sun.color.r * sun.intensity * noonSample.sunDirectionWorld[2]
  const noonDirectB = sun.color.b * sun.intensity * noonSample.sunDirectionWorld[2]
  expect(
    (noonDirectR + upOverPi.x * Math.PI) / (noonDirectB + upOverPi.z * Math.PI)
  ).toBeGreaterThan(0.95)
  expect(upOverPi.z / upOverPi.x).toBeGreaterThan(2.4)

  // Horizontal sun-facing (-X, -Y) aligns with sun azimuth and matches frame96039 eid 11403 (~[0.85..0.98, 1.10..1.25, 1.95..2.20]).
  expect(negXOverPi.x).toBeGreaterThan(posXOverPi.x)
  expect(negYOverPi.x).toBeGreaterThan(posYOverPi.x)
  for (const horiz of [negXOverPi, negYOverPi]) {
    expect(horiz.x).toBeGreaterThanOrEqual(0.85)
    expect(horiz.x).toBeLessThanOrEqual(0.98)
    expect(horiz.y).toBeGreaterThanOrEqual(1.1)
    expect(horiz.y).toBeLessThanOrEqual(1.25)
    expect(horiz.z).toBeGreaterThanOrEqual(1.95)
    expect(horiz.z).toBeLessThanOrEqual(2.2)
  }
  expect(posYOverPi.x).toBeGreaterThanOrEqual(0.8)
  expect(posYOverPi.y).toBeGreaterThanOrEqual(1.02)
  expect(posYOverPi.z).toBeGreaterThanOrEqual(1.95)

  // Downward (-45 deg and -Z) reconstructs LumenSkylightLeaking + sunlit meadow bounce (~[0.80..0.92, 1.05..1.18, 1.90..2.15]).
  for (const down of [down45OverPi, downOverPi]) {
    expect(down.x).toBeGreaterThanOrEqual(0.8)
    expect(down.x).toBeLessThanOrEqual(0.92)
    expect(down.y).toBeGreaterThanOrEqual(1.05)
    expect(down.y).toBeLessThanOrEqual(1.18)
    expect(down.z).toBeGreaterThanOrEqual(1.9)
    expect(down.z).toBeLessThanOrEqual(2.15)
  }

  // Verify SLW water reflection receives waterReflectionTint directly (independent of generalReflectionTint).
  environment.update('home', 3.5 * 60)
  const sunrise = sampleHomeTod(3.5 * 60)
  const sunriseCall = vi.mocked(setEnvironmentReflection).mock.lastCall
  expect(sunriseCall?.[1]).toEqual(sunrise.generalReflectionTint)
  expect(sunriseCall?.[2]).toEqual(sunrise.waterReflectionTint)

  environment.update('home', 21.5 * 60)
  expect(scene.userData.homeDayWeight).toBe(0)
  expect(sun.intensity).toBeCloseTo(3.5 * 3.1, 6)
  expect(outputUniforms.editorPaperCharSunScale.value).toBeCloseTo(1 / 3.1, 6)
  expect(outputUniforms.editorPaperCharIndirectScale.value).toBe(HOME_PAPER_CHAR_INDIRECT_SCALE)
  expect(probe.intensity).toBeCloseTo(
    (4.5 * homeLumenSkyBoost(0) * homeSkyVisibility(0)) / HOME_LIGHT_UNIT_SCALE,
    6
  )
  expect(scene.environmentIntensity).toBeCloseTo((4.5 * 0.98) / HOME_LIGHT_UNIT_SCALE, 6)

  environment.update('home', 0)
  expect(scene.userData.homeDayWeight).toBe(0)
  expect(sun.intensity).toBeCloseTo(3.5 * 3.1, 6)
  expect(outputUniforms.editorPaperCharSunScale.value).toBeCloseTo(1 / 3.1, 6)
  expect(outputUniforms.editorPaperCharIndirectScale.value).toBe(HOME_PAPER_CHAR_INDIRECT_SCALE)
  expect(outputUniforms.editorPaperCharFillScale.value).toBeCloseTo(0.165, 6)
  expect(probe.intensity).toBeCloseTo(
    (4.5 * homeLumenSkyBoost(0) * homeSkyVisibility(0)) / HOME_LIGHT_UNIT_SCALE,
    6
  )
  expect(scene.environmentIntensity).toBeCloseTo((4.5 * 0.98) / HOME_LIGHT_UNIT_SCALE, 6)
  const nightCall = vi.mocked(setEnvironmentReflection).mock.lastCall
  expect(nightCall?.[1]).toEqual([1, 0.51, 0.3])
  const night = nightCall?.[4]
  expect(night).toHaveLength(3)
  expect(night!.every((channel, i) => channel < noon![i]!)).toBe(true)
  // Night lower-hemisphere bounce stays dark and below the night sky on all channels.
  const nightUp = evalShOverPi(0, 0, 1)
  const nightDown = evalShOverPi(0, 0, -1)
  expect(nightUp.z / nightUp.x).toBeGreaterThan(2.3)
  expect(nightUp.z).toBeLessThan(0.26)
  expect(nightDown.x).toBeLessThan(nightUp.x)
  expect(nightDown.y).toBeLessThan(nightUp.y)
  expect(nightDown.z).toBeLessThan(nightUp.z)

  vi.mocked(resetHomeDistanceTint).mockClear()
  environment.update('studio', 0)
  expect(scene.userData.homeDayWeight).toBe(1)
  expect(outputUniforms.editorPaperCharSunScale.value).toBe(1)
  expect(outputUniforms.editorPaperCharIndirectScale.value).toBe(1)
  expect(outputUniforms.editorPaperCharFillScale.value).toBe(0)
  expect(resetHomeDistanceTint).toHaveBeenCalledWith(renderer)
  expect(setEnvironmentReflection).toHaveBeenLastCalledWith(
    renderer,
    [1, 1, 1],
    [1, 1, 1],
    [0.55, 0.74, 0.98],
    [0.24, 0.23, 0.21]
  )
})

function expectShadowCoverage(bounds: Box3) {
  for (const x of [bounds.min.x, bounds.max.x]) {
    for (const y of [bounds.min.y, bounds.max.y]) {
      for (const z of [bounds.min.z, bounds.max.z]) {
        const clip = new Vector3(x, y, z).project(sun.shadow.camera)
        expect(Math.abs(clip.x)).toBeLessThan(1)
        expect(Math.abs(clip.y)).toBeLessThan(1)
        expect(Math.abs(clip.z)).toBeLessThan(1)
      }
    }
  }
}

it('rebuilds precomputed environment targets after context restoration at the same time of day', async () => {
  await environment.prepare('home', 720)
  environment.update('home', 720)
  const oldTexture = scene.environment
  const oldRotation = scene.environmentRotation.clone()
  const oldIntensity = scene.environmentIntensity
  environment.reset()
  await environment.prepare('home', 720)
  environment.update('home', 720)
  expect(scene.environment).not.toBe(oldTexture)
  expect(scene.environment).toBeInstanceOf(Texture)
  expect(scene.environmentRotation.equals(oldRotation)).toBe(true)
  expect(scene.environmentIntensity).toBe(oldIntensity)
})

it('covers the whole island and world-transformed furniture instances, not a local camera window', () => {
  const terrain = addIsland()
  const furniture = new InstancedMesh(new BoxGeometry(200, 300, 1000), new MeshBasicMaterial(), 2)
  furniture.setMatrixAt(0, new Matrix4().makeTranslation(35000, 16000, 5000))
  furniture.setMatrixAt(1, new Matrix4().makeTranslation(-40000, -10000, 12000))
  furniture.castShadow = true
  const root = new Group()
  root.scale.y = -1
  root.add(furniture)
  scene.add(root)

  environment.beforeRender()

  expectShadowCoverage(new Box3().setFromObject(terrain))
  expectShadowCoverage(new Box3().setFromObject(furniture))
  expect(sun.shadow.mapSize.toArray()).toEqual([4096, 4096])
  expect(renderer.shadowMap.needsUpdate).toBe(true)
  expect(invalidate).not.toHaveBeenCalled()
})

it('keeps the shadow volume fixed when navigating and excludes distant non-shadow geometry', () => {
  addIsland()
  environment.beforeRender()
  const position = sun.position.clone()
  const projection = sun.shadow.camera.projectionMatrix.clone()
  const backdrop = new Mesh(new BoxGeometry(1e7, 1e7, 1e7), new MeshBasicMaterial())
  scene.add(backdrop)
  const camera = new PerspectiveCamera()
  scene.add(camera)
  renderer.shadowMap.needsUpdate = false
  invalidate.mockClear()
  const traverse = vi.spyOn(scene, 'traverseVisible')
  const matrices = vi.spyOn(scene, 'updateMatrixWorld')

  for (let frame = 0; frame < 30; frame++) {
    camera.position.set(frame * 1000, -frame * 2000, frame * 100)
    environment.beforeRender()
    expect(sun.position.equals(position)).toBe(true)
    expect(sun.shadow.camera.projectionMatrix.equals(projection)).toBe(true)
    expect(renderer.shadowMap.needsUpdate).toBe(false)
  }
  expect(invalidate).not.toHaveBeenCalled()
  expect(traverse).not.toHaveBeenCalled()
  expect(matrices).not.toHaveBeenCalled()
})

it('refits immediately when terrain loads or furniture extends beyond the current world bounds', () => {
  environment.beforeRender()
  const terrain = addIsland()
  renderer.shadowMap.needsUpdate = true
  environment.beforeRender()
  expectShadowCoverage(new Box3().setFromObject(terrain))
  expect(renderer.shadowMap.needsUpdate).toBe(true)

  const furniture = new Mesh(new BoxGeometry(2000, 2000, 6000), new MeshBasicMaterial())
  furniture.castShadow = true
  furniture.position.set(90000, 50000, 15000)
  scene.add(furniture)
  renderer.shadowMap.needsUpdate = true
  environment.beforeRender()

  expectShadowCoverage(new Box3().setFromObject(terrain))
  expectShadowCoverage(new Box3().setFromObject(furniture))
  expect(renderer.shadowMap.needsUpdate).toBe(true)
})

it('fits the full depth range after changes to the sun direction', async () => {
  const terrain = addIsland()
  environment.beforeRender()
  for (const minute of [0, 360, 720, 1080]) {
    environment.update('home', minute)
    expectShadowCoverage(new Box3().setFromObject(terrain))
    expect(sun.shadow.camera.near).toBeGreaterThan(0)
  }
  await Promise.resolve()
})

it('refits after casters are hidden or removed', () => {
  addIsland()
  environment.beforeRender()
  const islandProjection = sun.shadow.camera.projectionMatrix.clone()
  const caster = new Mesh(new BoxGeometry(1000, 1000, 1000), new MeshBasicMaterial())
  caster.position.set(150000, 100000, 50000)
  caster.castShadow = true
  scene.add(caster)
  renderer.shadowMap.needsUpdate = true
  environment.beforeRender()
  expect(sun.shadow.camera.projectionMatrix.equals(islandProjection)).toBe(false)
  caster.visible = false
  renderer.shadowMap.needsUpdate = true
  environment.beforeRender()
  expect(sun.shadow.camera.projectionMatrix.equals(islandProjection)).toBe(true)
  caster.visible = true
  renderer.shadowMap.needsUpdate = true
  environment.beforeRender()
  caster.removeFromParent()
  renderer.shadowMap.needsUpdate = true
  environment.beforeRender()
  expect(sun.shadow.camera.projectionMatrix.equals(islandProjection)).toBe(true)
  caster.geometry.dispose()
  caster.material.dispose()
})

it('toggles shadow rendering independently and refits changes made while disabled', () => {
  const terrain = addIsland()
  environment.beforeRender()
  const lightColor = sun.color.clone()
  const intensity = sun.intensity
  const version = terrain.material.version
  environment.setShadowsEnabled(false)
  expect(renderer.shadowMap.enabled).toBe(false)
  expect(terrain.material.version).toBe(version + 1)
  terrain.position.x += 70000
  environment.beforeRender()

  environment.setShadowsEnabled(true)
  environment.beforeRender()

  expect(renderer.shadowMap.enabled).toBe(true)
  expect(terrain.material.version).toBe(version + 2)
  expect(renderer.shadowMap.needsUpdate).toBe(true)
  expectShadowCoverage(new Box3().setFromObject(terrain))
  expect(sun.color.equals(lightColor)).toBe(true)
  expect(sun.intensity).toBe(intensity)
})

it('clamps deep submerged terrain skirts and scales shadow normalBias with texel size', async () => {
  await environment.prepare('home', 720)
  environment.update('home', 720)

  // Small local scene keeps tight 3 cm normalBias.
  const prop = new Mesh(new BoxGeometry(400, 400, 200), new MeshBasicMaterial())
  prop.position.set(0, 0, 100)
  prop.castShadow = true
  prop.receiveShadow = true
  scene.add(prop)
  renderer.shadowMap.needsUpdate = true
  environment.beforeRender()
  expect(sun.shadow.normalBias).toBe(3)

  // Adding a full island terrain with a deep -18,691 cm submerged skirt clamps min.z to -4000
  // and scales normalBias proportionally to shadow texel size so smooth mounds do not stripe.
  const terrain = new Mesh(new BoxGeometry(38166, 39570, 19212), new MeshBasicMaterial())
  terrain.position.set(2600, -4430, -9085) // z in [-18691, +521]
  terrain.castShadow = true
  terrain.receiveShadow = true
  scene.add(terrain)
  renderer.shadowMap.needsUpdate = true
  environment.beforeRender()

  const frustumHeight = sun.shadow.camera.top - sun.shadow.camera.bottom
  expect(frustumHeight).toBeLessThan(40000)
  expect(sun.shadow.normalBias).toBeGreaterThan(8)
  expect(sun.shadow.normalBias).toBeLessThanOrEqual(14)
})

it('reports environment readiness across async home PMREM, sky preparation, and studio fallback', async () => {
  skyState.reveal.mockClear()
  skyState.hdrLoad.mockReset()
  let resolveHdr!: (tex: Texture) => void
  skyState.hdrLoad.mockImplementationOnce(
    () =>
      new Promise<Texture>((resolve) => {
        resolveHdr = resolve
      })
  )
  let resolveSkyPrep!: (ready: boolean) => void
  const prepareObject = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        resolveSkyPrep = resolve
      })
  )
  const onEnvironmentReady = vi.fn()
  const testScene = new Scene()
  const env = createSceneEnvironment(renderer, testScene, invalidate, 'original', {
    prepareObject,
    onEnvironmentReady,
  })
  try {
    // Studio mode is synchronously ready.
    env.update('studio', 720)
    expect(env.isEnvironmentReady()).toBe(true)

    // Switching directly to uncached home mode defers readiness until PMREM settles.
    env.update('home', 720)
    expect(env.isEnvironmentReady()).toBe(false)
    expect(testScene.environment).toBeNull()
    expect(onEnvironmentReady).not.toHaveBeenCalled()

    resolveHdr(new Texture())
    await vi.waitFor(() => expect(onEnvironmentReady).toHaveBeenCalledTimes(1))
    expect(env.isEnvironmentReady()).toBe(true)
    expect(testScene.environment).toBeInstanceOf(Texture)

    // Sky stays hidden until prepareObject finishes, then reveals.
    await vi.waitFor(() => expect(prepareObject).toHaveBeenCalledTimes(1))
    expect(skyState.reveal).not.toHaveBeenCalled()
    resolveSkyPrep(true)
    await vi.waitFor(() => expect(skyState.reveal).toHaveBeenCalledTimes(1))
  } finally {
    env.dispose()
  }

  // Home HDR failure falls back to studio and marks environment ready so callers never hang.
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  skyState.hdrLoad.mockRejectedValueOnce(new Error('403 forbidden'))
  const fallbackReady = vi.fn()
  const fallbackScene = new Scene()
  const fallbackEnv = createSceneEnvironment(renderer, fallbackScene, invalidate, 'original', {
    onEnvironmentReady: fallbackReady,
  })
  try {
    fallbackEnv.update('home', 720)
    expect(fallbackEnv.isEnvironmentReady()).toBe(false)
    await vi.waitFor(() => expect(fallbackReady).toHaveBeenCalledTimes(1))
    expect(fallbackEnv.isEnvironmentReady()).toBe(true)
    expect(fallbackScene.environment).toBeInstanceOf(Texture)
  } finally {
    fallbackEnv.dispose()
    warnSpy.mockRestore()
    skyState.hdrLoad.mockImplementation(async () => new Texture())
  }
})

it('skips WebGL2 shadow-bounds scene traversal in beforeRender when WebGPU is active', () => {
  const testScene = new Scene()
  const terrain = new Mesh(new BoxGeometry(50000, 40000, 6000), new MeshBasicMaterial())
  terrain.receiveShadow = true
  testScene.add(terrain)

  let webgpuActive = true
  const env = createSceneEnvironment(renderer, testScene, invalidate, 'original', {
    isWebGpuActive: () => webgpuActive,
  })
  try {
    env.update('studio', 720)
    const traverseSpy = vi.spyOn(testScene, 'traverseVisible')
    renderer.shadowMap.needsUpdate = true
    env.beforeRender()
    expect(traverseSpy).not.toHaveBeenCalled()

    webgpuActive = false
    env.beforeRender()
    expect(traverseSpy).toHaveBeenCalledTimes(1)
  } finally {
    env.dispose()
    terrain.geometry.dispose()
    ;(terrain.material as MeshBasicMaterial).dispose()
  }
})

it('skips WebGL2 PMREM allocation when WebGPU is preferred and upgrades cleanly on WebGL2 fallback without pinning equirectSource', async () => {
  const hdrTex = new Texture()
  hdrTex.image = { width: 4, height: 2, data: new Float32Array(32) }
  skyState.hdrLoad.mockReset().mockResolvedValue(hdrTex)

  let preferWebGpu = true
  const testScene = new Scene()
  const env = createSceneEnvironment(renderer, testScene, invalidate, 'original', {
    isWebGpuActive: () => preferWebGpu,
    isWebGpuPreferred: () => preferWebGpu,
  })
  try {
    // WebGPU home mode attaches raw HDR texture directly (no PMREM target).
    await env.prepare('home', 720)
    env.update('home', 720)
    expect(testScene.environment).toBe(hdrTex)
    expect(hdrTex.generateMipmaps).toBe(true)

    // Switching to WebGL2 replaces raw HDR with a WebGL2 PMREM target and does not retain equirectSource.
    const webglHdr = new Texture()
    webglHdr.image = { width: 4, height: 2, data: new Float32Array(32) }
    skyState.hdrLoad.mockResolvedValueOnce(webglHdr)

    preferWebGpu = false
    await env.prepare('home', 720)
    env.update('home', 720)
    expect(testScene.environment).toBeInstanceOf(Texture)
    expect(testScene.environment).not.toBe(hdrTex)
    expect(testScene.environment).not.toBe(webglHdr)
    expect(testScene.environment!.userData.equirectSource).toBeUndefined()
    expect((webglHdr.image as { data: unknown }).data).toBeNull()
  } finally {
    env.dispose()
    skyState.hdrLoad.mockImplementation(async () => new Texture())
  }
})
