import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Group } from 'three'
import type { RenderContextOptions } from '@nuan5-pro/render'
import {
  hasActiveRenderContext,
  installFurnitureRender,
  prepareSceneObject,
  readyFurnitureRender,
} from '@/composables/renderer/useFurnitureRender'
import { furnitureRender } from '@/composables/renderer/furnitureRenderState'

const state = vi.hoisted(() => ({
  createLayer: vi.fn(),
  prepareObject: vi.fn(async () => true),
}))
vi.mock('@nuan5-pro/render', () => ({
  createRenderContext: () => ({
    disposed: false,
    beforeRender: vi.fn(),
    prepareScene: vi.fn(),
    prepareObject: state.prepareObject,
    dispose: vi.fn(),
  }),
  createFurnitureLayer: () => state.createLayer(),
}))

const owners: ReturnType<typeof installFurnitureRender>[] = []
function install() {
  const owner = installFurnitureRender({} as RenderContextOptions)
  owners.push(owner)
  return owner
}

beforeEach(() => {
  state.createLayer.mockReset()
  state.prepareObject.mockReset().mockResolvedValue(true)
})
afterEach(() => {
  for (const owner of owners.splice(0)) owner.dispose()
})

it('shares setup work and retries a failed manifest only when readiness is requested again', async () => {
  const layer = {
    setup: vi
      .fn()
      .mockRejectedValueOnce(new Error('manifest unavailable'))
      .mockResolvedValue(undefined),
    dispose: vi.fn(),
  }
  state.createLayer.mockReturnValue(layer)
  install()
  const results = await Promise.allSettled([readyFurnitureRender(), readyFurnitureRender()])
  expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected'])
  expect(layer.setup).toHaveBeenCalledTimes(1)
  expect(furnitureRender.value).toBeNull()
  await Promise.resolve()
  expect(layer.setup).toHaveBeenCalledTimes(1)

  expect(await readyFurnitureRender()).toBe(layer)
  expect(furnitureRender.value).toBe(layer)
  expect(await readyFurnitureRender()).toBe(layer)
  expect(layer.setup).toHaveBeenCalledTimes(2)
})

it('does not publish a disposed owner or clear its replacement when old setup settles late', async () => {
  let finish!: () => void
  const oldLayer = {
    setup: vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    ),
    dispose: vi.fn(),
  }
  const newLayer = { setup: vi.fn().mockResolvedValue(undefined), dispose: vi.fn() }
  state.createLayer.mockReturnValueOnce(oldLayer).mockReturnValueOnce(newLayer)
  const oldOwner = install()
  const pending = readyFurnitureRender()
  oldOwner.dispose()
  install()
  expect(await readyFurnitureRender()).toBe(newLayer)
  finish()
  await expect(pending).rejects.toThrow('Furniture render context disposed')
  oldOwner.dispose()
  expect(furnitureRender.value).toBe(newLayer)
  expect(await readyFurnitureRender()).toBe(newLayer)
})

it('routes prepareSceneObject to the active render context and degrades cleanly when unmounted', async () => {
  const root = new Group()
  expect(hasActiveRenderContext()).toBe(false)
  expect(await prepareSceneObject(root)).toBe(true)
  expect(state.prepareObject).not.toHaveBeenCalled()

  const layer = { setup: vi.fn().mockResolvedValue(undefined), dispose: vi.fn() }
  state.createLayer.mockReturnValue(layer)
  const owner = install()
  expect(hasActiveRenderContext()).toBe(true)

  const stale = () => false
  expect(await prepareSceneObject(root, stale, { shadows: false })).toBe(true)
  expect(state.prepareObject).toHaveBeenCalledWith(root, stale, { shadows: false })

  expect(await prepareSceneObject(root, () => true)).toBe(false)
  expect(state.prepareObject).toHaveBeenCalledTimes(1)

  owner.dispose()
  expect(hasActiveRenderContext()).toBe(false)
  expect(await prepareSceneObject(root)).toBe(true)
})
