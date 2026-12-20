import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'vite'
import { expect, it } from 'vitest'
import { incrementalPublicAssets } from '../../scripts/incrementalPublicAssets'

it('reuses hashed furniture assets of matching size and removes stale output across builds', async ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), 'momo-assets-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const src = join(root, 'public/assets/furniture-v2')
  const dest = join(root, 'dist/assets/furniture-v2')
  const model = 'models-full/chair-0123456789abcdef.glb'
  const lite = 'models-lite/chair-0123456789abcdef.glb'
  const texture = 'textures/b-0123456789abcdef.bin'
  const run = () =>
    build({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [incrementalPublicAssets()],
    })
  writeFileSync(join(root, 'index.html'), '<main></main>')
  for (const dir of ['models-full', 'models-lite', 'textures']) {
    mkdirSync(join(src, dir), { recursive: true })
  }
  for (const file of [model, lite, texture, 'manifest.json']) writeFileSync(join(src, file), 'old')
  await run()

  const stamp = new Date('2020-01-01T00:00:00Z')
  for (const file of [model, texture]) utimesSync(join(dest, file), stamp, stamp)
  writeFileSync(join(dest, lite), 'x')
  writeFileSync(join(src, 'manifest.json'), 'new')
  writeFileSync(join(src, 'textures/b-abcdef0123456789.bin'), 'added')
  const stale = join(root, 'dist/assets/old.js')
  writeFileSync(stale, 'old')
  await run()

  for (const file of [model, texture]) expect(statSync(join(dest, file)).mtime).toEqual(stamp)
  expect(readFileSync(join(dest, lite), 'utf8')).toBe('old')
  expect(readFileSync(join(dest, 'manifest.json'), 'utf8')).toBe('new')
  expect(readFileSync(join(dest, 'textures/b-abcdef0123456789.bin'), 'utf8')).toBe('added')
  expect(existsSync(stale)).toBe(false)

  rmSync(join(src, model))
  await run()
  expect(existsSync(join(dest, model))).toBe(false)
  expect(existsSync(join(root, 'dist/index.html'))).toBe(true)
})
