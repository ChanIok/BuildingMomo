import type { ShadingQuality } from '@nuan5-pro/render'

export const RENDER_QUALITY_OPTIONS = ['economy', 'performance', 'original'] as const
export type RenderQuality = (typeof RENDER_QUALITY_OPTIONS)[number]

export function isRenderQuality(value: unknown): value is RenderQuality {
  return value === 'economy' || value === 'performance' || value === 'original'
}

interface RenderQualityOptions {
  antialias: boolean
  shadingQuality: ShadingQuality
}

// Every reduced profile keeps authored geometry and swaps PBR for a cheaper
// BRDF; `performance` also keeps normal maps and foliage emission so the scene
// stays readable, `economy` drops surface detail on top of that.
const profiles: Record<RenderQuality, RenderQualityOptions> = {
  original: { antialias: true, shadingQuality: 'original' },
  performance: {
    antialias: false,
    shadingQuality: 'performance',
  },
  economy: {
    antialias: false,
    shadingQuality: 'economy',
  },
}

const MAX_RENDER_DPR = 2.0

export function getRenderQuality(quality: RenderQuality): RenderQualityOptions {
  return profiles[quality] ?? profiles.original
}

/** Computes effective 3D render DPR from device DPR (capped at 2.0) and resolution percentage (50–100). */
export function computeTierRenderDpr(
  devicePixelRatio: number,
  renderResolutionPercent: number
): number {
  const safeDpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1
  const safeRes =
    Number.isFinite(renderResolutionPercent) && renderResolutionPercent > 0
      ? Math.min(100, Math.max(50, renderResolutionPercent)) / 100
      : 1
  return Math.min(safeDpr, MAX_RENDER_DPR) * safeRes
}
