import { markRaw } from 'vue'
import type { Object3D } from 'three'
import {
  createRenderContext,
  createFurnitureLayer,
  type RenderContext,
  type RenderContextOptions,
  type FurnitureLayer,
  type FurnitureLayerOptions,
} from '@nuan5-pro/render'
import { furnitureRender } from './furnitureRenderState'

export interface PrepareSceneObjectOptions {
  includeHidden?: boolean
  shadows?: boolean
  onProgress?: (completed: number, total: number) => void
}

export interface InstallFurnitureRenderOptions extends RenderContextOptions {
  isEnvironmentReady?: () => boolean
}

type PreparableRenderContext = RenderContext & {
  prepareObject?: (
    root: Object3D,
    stale?: () => boolean,
    options?: PrepareSceneObjectOptions
  ) => Promise<boolean>
}

let initialize: (() => Promise<FurnitureLayer>) | null = null
let activeContext: PreparableRenderContext | null = null
const waiters = new Set<() => void>()

export function installFurnitureRender(
  options: InstallFurnitureRenderOptions,
  display?: Pick<FurnitureLayerOptions, 'shadingQuality'>
) {
  const context: PreparableRenderContext = createRenderContext(options)
  const layerOptions: FurnitureLayerOptions = {
    decoderPath: import.meta.env.BASE_URL + 'draco/',
    shadingQuality: display?.shadingQuality,
  }
  const layer = markRaw(createFurnitureLayer(context, layerOptions))
  let pending: Promise<FurnitureLayer> | null = null
  let disposed = false

  function setup(): Promise<FurnitureLayer> {
    if (disposed) return Promise.reject(new Error('Furniture render context disposed'))
    return (pending ??= layer
      .setup(import.meta.env.BASE_URL + 'assets/furniture-v2/')
      .then(() => {
        if (disposed) throw new Error('Furniture render context disposed')
        furnitureRender.value = layer
        return layer
      })
      .catch((error) => {
        // Retry only when a subsequent rebuild asks for readiness.
        pending = null
        throw error
      }))
  }

  initialize = setup
  activeContext = context
  // The renderer rebuild reports setup failures through the normal loading UI.
  void setup().catch(() => {})
  for (const wake of waiters) wake()
  waiters.clear()
  return {
    beforeRender: context.beforeRender,
    setMaterialAnimation: context.setMaterialAnimation,
    prepareScene: context.prepareScene,
    prepareObject(
      root: Object3D,
      stale: () => boolean = () => false,
      prepareOptions?: PrepareSceneObjectOptions
    ): Promise<boolean> {
      if (stale()) return Promise.resolve(false)
      if (disposed || !context.prepareObject) return Promise.resolve(true)
      return context.prepareObject(root, stale, prepareOptions)
    },
    dispose() {
      disposed = true
      layer.dispose()
      context.dispose()
      if (furnitureRender.value === layer) furnitureRender.value = null
      if (initialize === setup) initialize = null
      if (activeContext === context) activeContext = null
    },
  }
}

export function hasActiveRenderContext(): boolean {
  return activeContext !== null && !activeContext.disposed
}

export function prepareSceneObject(
  root: Object3D,
  stale: () => boolean = () => false,
  options?: PrepareSceneObjectOptions
): Promise<boolean> {
  if (stale()) return Promise.resolve(false)
  const context = activeContext
  if (!context || context.disposed || !context.prepareObject) return Promise.resolve(true)
  return context.prepareObject(root, stale, options)
}

export async function readyFurnitureRender(): Promise<FurnitureLayer> {
  if (!initialize)
    await new Promise<void>((resolve) => {
      waiters.add(resolve)
    })
  if (!initialize) throw new Error('Furniture render context unavailable')
  return initialize()
}
