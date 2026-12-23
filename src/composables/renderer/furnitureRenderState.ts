import { ref, shallowRef } from 'vue'
import type { FurnitureLayer } from '@nuan5-pro/render'

// Reading the active layer must not load the code that creates its GPU context.
export const furnitureRender = shallowRef<FurnitureLayer | null>(null)

/** Number of schemes currently retained in the offscreen AI render pool. */
export const offscreenRenderPoolCount = ref(0)

let offscreenRenderReleaser: (() => void) | null = null

export function registerOffscreenRenderReleaser(fn: (() => void) | null): void {
  offscreenRenderReleaser = fn
}

export function releaseOffscreenRenderCache(): void {
  offscreenRenderReleaser?.()
}
