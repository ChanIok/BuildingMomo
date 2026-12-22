import { afterEach, expect, it, vi } from 'vitest'
import { clearResources, measureResources } from '@/lib/persistence/resourceCache'
import { pruneFurnitureCache } from '../../../scripts/pruneFurnitureCache'

const origin = 'https://momo.test'
const root = origin + '/assets/furniture-v3/'
const legacyRoot = origin + '/assets/furniture-v2/'
const full = 'models-full/chair-1111111111111111.glb'
const lite = 'models-lite/chair-2222222222222222.glb'
const old = 'models-full/chair-0000000000000000.glb'
const bundle = 'b-3333333333333333'
const program = 'programs/p-5555555555555555.bin'
const oldProgram = 'programs/p-0000000000000000.bin'
const catalog = {
  schemaVersion: 6,
  defaults: { furniture: {}, mesh: {} },
  materials: {},
  rawResources: {},
  textures: {
    wood: { full: { bundle }, lite: { bundle }, low: { bundle } },
    fullOnly: { full: { bundle } },
    lowOnly: { low: { bundle } },
    arrayTex: { mimeType: 'image/webp', slices: ['wood', 'fullOnly'] },
    slicedTier: { full: { slices: [{ bundle }] }, lite: { slices: [{ bundle }] } },
  },
  furniture: [
    { meshes: [{ models: { full: { path: full, bytes: 10 }, lite: { path: lite, bytes: 5 } } }] },
  ],
  bundles: { [bundle]: 20 },
  programs: [{ path: program, bytes: 12 }],
}

function setup(manifestCatalog: unknown = catalog) {
  const models = new Set([
    root + full,
    root + lite,
    root + old,
    legacyRoot + old,
    origin + '/assets/terrain/home-sky.glb',
    origin + '/other/assets/furniture-v3/' + old,
  ])
  const textures = new Set([
    root + 'textures/' + bundle + '.bin',
    root + 'textures/b-0000000000000000.bin',
    root + program,
    root + oldProgram,
  ])
  const images = new Set([origin + '/assets/furniture-icon/chair.webp', origin + '/other/icon.png'])
  const data = new Set([origin + '/assets/data/building-momo-furniture.json'])
  const caches = new Map(
    Object.entries({
      'model-assets': models,
      'model-textures': textures,
      images,
      'data-cache': data,
    })
  )
  vi.stubGlobal('location', new URL(origin + '/sw.js'))
  vi.stubGlobal('caches', {
    has: (name: string) => caches.has(name),
    match: () => Response.json(manifestCatalog),
    open(name: string) {
      const urls = caches.get(name)!
      return {
        keys: () => Array.from(urls, (url) => new Request(url)),
        delete: (request: Request) => urls.delete(request.url),
        match: () => new Response('abc'),
      }
    },
  })
  const update = (value: unknown) =>
    pruneFurnitureCache({
      request: new Request(root + 'manifest.json'),
      newResponse: Response.json(value),
    })
  return { models, textures, images, data, update }
}

afterEach(() => vi.unstubAllGlobals())

it('only prunes superseded furniture hashes when the catalog has complete references', async () => {
  const { models, textures, update } = setup()
  await update({ ...catalog, bundles: { 'b-4444444444444444': 30 } })
  await update({ ...catalog, furniture: [] })
  await update({
    ...catalog,
    textures: { ...catalog.textures, brokenSlice: { mimeType: 'image/webp', slices: ['missing'] } },
  })
  await update({
    ...catalog,
    textures: {
      ...catalog.textures,
      brokenTierSlice: { full: { slices: [{ bundle: 'b-9999999999999999' }] } },
    },
  })
  await update({
    ...catalog,
    programs: [{ path: 'programs/p0-wgsl.bin', bytes: 12 }],
  })
  expect(models.size).toBe(6)
  expect(textures.size).toBe(4)
  await update(catalog)
  expect(models).toEqual(
    new Set([
      root + full,
      root + lite,
      origin + '/assets/terrain/home-sky.glb',
      origin + '/other/assets/furniture-v3/' + old,
    ])
  )
  expect(textures).toEqual(new Set([root + 'textures/' + bundle + '.bin', root + program]))
  const signal = new AbortController().signal
  expect(await measureResources('models', signal)).toEqual({ count: 4, bytes: 47 })
  expect(await measureResources('images', signal)).toEqual({ count: 1, bytes: 3 })
})

it('separates manual cleanup groups and keeps game data and other deployments intact', async () => {
  const { models, textures, images, data } = setup()
  await clearResources('images')
  expect(images).toEqual(new Set([origin + '/other/icon.png']))
  expect(models.size).toBe(6)
  await clearResources('models')
  expect(models).toEqual(
    new Set([origin + '/assets/terrain/home-sky.glb', origin + '/other/assets/furniture-v3/' + old])
  )
  expect(textures.size).toBe(0)
  expect(data.size).toBe(1)
})

it('ignores malformed or non-integer program bytes in cache pruning and size measurement', async () => {
  const malformedCatalog = {
    ...catalog,
    programs: [
      { path: program, bytes: '12' },
      { path: oldProgram, bytes: 1.5 },
    ],
  }
  const { models, textures, update } = setup(malformedCatalog)
  await update(malformedCatalog)
  expect(models.size).toBe(6)
  expect(textures.size).toBe(4)

  const signal = new AbortController().signal
  expect(await measureResources('models', signal)).toEqual({ count: 8, bytes: 50 })
})
