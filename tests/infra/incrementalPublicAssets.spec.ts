import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'vite'
import { expect, it } from 'vitest'
import { incrementalPublicAssets } from '../../scripts/incrementalPublicAssets'

function linkDir(target: string, link: string) {
  try {
    symlinkSync(target, link, 'dir')
  } catch {
    symlinkSync(target, link, 'junction')
  }
}

function buildWithPlugin(root: string) {
  return build({
    root,
    configFile: false,
    logLevel: 'silent',
    plugins: [incrementalPublicAssets()],
  })
}

it('reuses hashed furniture-v3 assets of matching size and removes stale output across builds', async ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), 'momo-assets-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const src = join(root, 'public/assets/furniture-v3')
  const dest = join(root, 'dist/assets/furniture-v3')
  const model = 'models-full/chair-0123456789abcdef.glb'
  const lite = 'models-lite/chair-0123456789abcdef.glb'
  const texture = 'textures/b-0123456789abcdef.bin'
  const pooledTexture = 'textures/low/b-fedcba9876543210.bin'
  const program = 'programs/p-0123456789abcdef.bin'

  writeFileSync(join(root, 'index.html'), '<main></main>')
  for (const dir of ['models-full', 'models-lite', 'textures/low', 'programs']) {
    mkdirSync(join(src, dir), { recursive: true })
  }
  for (const file of [model, lite, texture, pooledTexture, program, 'manifest.json']) {
    writeFileSync(join(src, file), 'old')
  }
  await buildWithPlugin(root)

  const stamp = new Date('2020-01-01T00:00:00Z')
  for (const file of [model, texture, pooledTexture, program]) {
    utimesSync(join(dest, file), stamp, stamp)
  }
  writeFileSync(join(dest, lite), 'x')
  writeFileSync(join(src, 'manifest.json'), 'new')
  writeFileSync(join(src, 'textures/b-abcdef0123456789.bin'), 'added')
  const stale = join(root, 'dist/assets/old.js')
  writeFileSync(stale, 'old')
  await buildWithPlugin(root)

  for (const file of [model, texture, pooledTexture, program]) {
    expect(statSync(join(dest, file)).mtime).toEqual(stamp)
  }
  expect(readFileSync(join(dest, lite), 'utf8')).toBe('old')
  expect(readFileSync(join(dest, 'manifest.json'), 'utf8')).toBe('new')
  expect(readFileSync(join(dest, 'textures/b-abcdef0123456789.bin'), 'utf8')).toBe('added')
  expect(existsSync(stale)).toBe(false)

  rmSync(join(src, model))
  rmSync(join(src, program))
  await buildWithPlugin(root)
  expect(existsSync(join(dest, model))).toBe(false)
  expect(existsSync(join(dest, program))).toBe(false)
  expect(existsSync(join(root, 'dist/index.html'))).toBe(true)
})

it('follows directory and file symlinks in public into real dist entries without modifying targets', async ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), 'momo-assets-symlink-'))
  const external = mkdtempSync(join(tmpdir(), 'momo-assets-ext-'))
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true })
    rmSync(external, { recursive: true, force: true })
  })

  const extIcons = join(external, 'furniture-icon')
  const extModels = join(external, 'models-full')
  const extOutside = join(external, 'outside')
  mkdirSync(extIcons, { recursive: true })
  mkdirSync(extModels, { recursive: true })
  mkdirSync(extOutside, { recursive: true })

  const modelFile = 'lamp-0123456789abcdef.glb'
  writeFileSync(join(extIcons, '1001.webp'), 'icon-bytes')
  writeFileSync(join(extModels, modelFile), 'glb-bytes')
  writeFileSync(join(external, 'manifest.json'), '{"v":1}')
  writeFileSync(join(extOutside, 'keep.txt'), 'do-not-delete')

  writeFileSync(join(root, 'index.html'), '<main></main>')
  mkdirSync(join(root, 'public/assets/furniture-v3'), { recursive: true })
  linkDir(extIcons, join(root, 'public/assets/furniture-icon'))
  linkDir(extModels, join(root, 'public/assets/furniture-v3/models-full'))
  symlinkSync(
    join(external, 'manifest.json'),
    join(root, 'public/assets/furniture-v3/manifest.json'),
    'file'
  )

  // Existing symlink in dist must be removed rather than traversed outside dist.
  mkdirSync(join(root, 'dist/assets'), { recursive: true })
  linkDir(extOutside, join(root, 'dist/assets/furniture-icon'))

  await buildWithPlugin(root)

  const distIcons = join(root, 'dist/assets/furniture-icon')
  const distModel = join(root, 'dist/assets/furniture-v3/models-full', modelFile)
  const distManifest = join(root, 'dist/assets/furniture-v3/manifest.json')

  expect(lstatSync(distIcons).isSymbolicLink()).toBe(false)
  expect(lstatSync(distIcons).isDirectory()).toBe(true)
  expect(readFileSync(join(distIcons, '1001.webp'), 'utf8')).toBe('icon-bytes')
  expect(readFileSync(join(extOutside, 'keep.txt'), 'utf8')).toBe('do-not-delete')
  expect(lstatSync(distManifest).isSymbolicLink()).toBe(false)
  expect(readFileSync(distManifest, 'utf8')).toBe('{"v":1}')

  const stamp = new Date('2020-01-01T00:00:00Z')
  utimesSync(distModel, stamp, stamp)
  writeFileSync(join(external, 'manifest.json'), '{"v":2}')

  await buildWithPlugin(root)

  expect(statSync(distModel).mtime).toEqual(stamp)
  expect(readFileSync(distManifest, 'utf8')).toBe('{"v":2}')
})

it('rejects cyclic directory symlinks in public', async ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), 'momo-assets-cycle-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))

  writeFileSync(join(root, 'index.html'), '<main></main>')
  const assetsDir = join(root, 'public/assets')
  mkdirSync(assetsDir, { recursive: true })
  linkDir(assetsDir, join(assetsDir, 'loop'))

  await expect(buildWithPlugin(root)).rejects.toThrow(/cyclic symlink/i)
})
