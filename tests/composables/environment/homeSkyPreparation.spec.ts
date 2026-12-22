import { afterEach, expect, it, vi } from 'vitest'
import {
  BoxGeometry,
  Group,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  Texture,
  type ShaderMaterial,
  type WebGLRenderer,
} from 'three'
import { createHomeSky } from '@/composables/environment/homeSky'
import {
  homeCloudPlacements,
  homeMountainPlacements,
  homeSkyAsset,
} from '@/lib/environment/homeSkyData'
import { sampleHomeTod } from '@/lib/environment/homeTod'

const mocks = vi.hoisted(() => ({
  parseAsync: vi.fn(),
}))

vi.mock('three/addons/loaders/DRACOLoader.js', () => ({
  DRACOLoader: class {
    setDecoderPath() {
      return this
    }
    dispose() {}
  },
}))

vi.mock('three/addons/loaders/GLTFLoader.js', () => ({
  GLTFLoader: class {
    setDRACOLoader() {
      return this
    }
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

const clock = vi.hoisted(() => ({ value: 0 }))
vi.mock('@/lib/environment/homeAtmosphere', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/environment/homeAtmosphere')>()),
  sampleAtmosphere: () => {
    clock.value += 0.01
    return [1, 2, 3]
  },
}))

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function setup() {
  clock.value = 0
  vi.spyOn(performance, 'now').mockImplementation(() => clock.value)
  const frames: FrameRequestCallback[] = []
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback))
  const sky = createHomeSky({} as WebGLRenderer)
  const dome = sky.root.getObjectByName('home-sky-dome') as Mesh
  const texture = (dome.material as ShaderMaterial).uniforms.atmosphere!.value as Texture
  return {
    sky,
    texture,
    frames,
    async drain() {
      while (frames.length) {
        frames.shift()!(0)
        await Promise.resolve()
      }
    },
  }
}

it('yields sky-table calculations and publishes a complete texture atomically', async () => {
  const { sky, texture, frames, drain } = setup()
  try {
    const task = sky.update(sampleHomeTod(720))
    expect(sky.isCaptureReady()).toBe(false)
    expect(frames.length).toBe(1)
    expect(texture.version).toBe(0)
    expect((texture.image.data as Float32Array).every((value) => value === 0)).toBe(true)
    await drain()
    await task
    expect(sky.isCaptureReady()).toBe(true)
    expect(texture.version).toBe(1)
    const count = (texture.image.data as Float32Array).filter(
      (_, index) => index % 4 === 3 && texture.image.data[index] === 1
    ).length
    expect(count).toBe(96 * 64)
    await sky.update(sampleHomeTod(720))
    expect(texture.version).toBe(1)
    expect(frames).toHaveLength(0)
    const superseded = sky.update(sampleHomeTod(360))
    await sky.update(sampleHomeTod(720))
    await drain()
    await superseded
    expect(texture.version).toBe(1)
  } finally {
    sky.dispose()
  }
})

it('does not publish superseded or disposed sky preparations', async () => {
  const { sky, texture, drain } = setup()
  const first = sky.update(sampleHomeTod(360))
  const latest = sky.update(sampleHomeTod(1080))
  await drain()
  await Promise.all([first, latest])
  expect(texture.version).toBe(1)
  const task = sky.update(sampleHomeTod(720))
  sky.dispose()
  await drain()
  await task
  expect(texture.version).toBe(1)
})

it('loads tier-matched home-sky GLBs with 404 fallback and disposes old meshes & ImageBitmaps on setMaterialProfile', async () => {
  class MockImageBitmap {
    close = vi.fn()
  }
  vi.stubGlobal('ImageBitmap', MockImageBitmap)

  const makeMockSkyGltf = () => {
    const atlasBitmap = new MockImageBitmap()
    const curveBitmap = new MockImageBitmap()
    const mountainBitmap = new MockImageBitmap()
    const atlas = new Texture(atlasBitmap as unknown as HTMLImageElement)
    const curve = new Texture(curveBitmap as unknown as HTMLImageElement)
    const mountainTex = new Texture(mountainBitmap as unknown as HTMLImageElement)
    const scene = new Group()

    for (const id of new Set(homeCloudPlacements.map((p) => p.mesh))) {
      const geo = new BoxGeometry(1, 1, 1)
      const mat = new MeshBasicMaterial({ map: atlas })
      const mesh = new Mesh(geo, mat)
      mesh.name = `S_StaticClouds_0${id}`
      scene.add(mesh)
    }
    for (const id of new Set(homeMountainPlacements.map((p) => p.mesh))) {
      const geo = new BoxGeometry(1, 1, 1)
      const mat = new MeshStandardMaterial({ map: mountainTex })
      const mesh = new Mesh(geo, mat)
      mesh.name = `S_Nature_MountainStone_${id}`
      scene.add(mesh)
    }

    return {
      atlasBitmap,
      curveBitmap,
      mountainBitmap,
      gltf: {
        scene,
        parser: {
          json: { extras: { homeSky: { version: 1, cloudTodTexture: 0 } } },
          getDependency: vi.fn(async () => curve),
        },
      },
    }
  }

  const fullMock = makeMockSkyGltf()
  const lowMock = makeMockSkyGltf()
  const lowUrl = homeSkyAsset.replace('home-sky.glb', 'home-sky-low.glb')
  const liteUrl = homeSkyAsset.replace('home-sky.glb', 'home-sky-lite.glb')

  const fetchMock = vi.fn(async (url: string) => {
    if (url === lowUrl) {
      return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }
    }
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => new TextEncoder().encode(url).buffer,
    }
  })
  vi.stubGlobal('fetch', fetchMock)

  mocks.parseAsync.mockImplementation(async (bytes: ArrayBuffer) => {
    const url = new TextDecoder().decode(new Uint8Array(bytes))
    return url === homeSkyAsset ? fullMock.gltf : lowMock.gltf
  })

  const sky = createHomeSky({} as WebGLRenderer, false, 'full')
  try {
    await sky.load()
    expect(fetchMock).toHaveBeenCalledWith(homeSkyAsset, expect.any(Object))
    expect(fullMock.atlasBitmap.close).not.toHaveBeenCalled()

    await sky.setMaterialProfile('low')
    expect(fetchMock).toHaveBeenCalledWith(lowUrl, expect.any(Object))
    expect(fetchMock).toHaveBeenCalledWith(liteUrl, expect.any(Object))
    expect(fullMock.atlasBitmap.close).toHaveBeenCalledTimes(1)
    expect(fullMock.curveBitmap.close).toHaveBeenCalledTimes(1)
    expect(fullMock.mountainBitmap.close).toHaveBeenCalledTimes(1)
  } finally {
    sky.dispose()
  }
  expect(lowMock.atlasBitmap.close).toHaveBeenCalledTimes(1)
  expect(lowMock.curveBitmap.close).toHaveBeenCalledTimes(1)
  expect(lowMock.mountainBitmap.close).toHaveBeenCalledTimes(1)
})
