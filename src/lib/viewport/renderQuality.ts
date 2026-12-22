import type { ShadingQuality } from '@nuan5-pro/render'

export type RenderQuality = 'original' | 'performance' | 'economy'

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

const TIER_DPR_CAPS: Record<RenderQuality, { maxDpr: number; scale: number }> = {
  original: { maxDpr: 2.0, scale: 1.0 },
  performance: { maxDpr: 1.25, scale: 0.9 },
  economy: { maxDpr: 1.0, scale: 0.75 },
}

export function getRenderQuality(quality: RenderQuality): RenderQualityOptions {
  return profiles[quality] ?? profiles.original
}

/** Computes effective 3D render DPR for a quality tier and resolution percentage (50..100). */
export function computeTierRenderDpr(
  devicePixelRatio: number,
  renderResolutionPercent: number,
  quality: RenderQuality
): number {
  const safeDpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1
  const safeRes =
    Number.isFinite(renderResolutionPercent) && renderResolutionPercent > 0
      ? renderResolutionPercent / 100
      : 1
  const { maxDpr, scale } = TIER_DPR_CAPS[quality] ?? TIER_DPR_CAPS.original
  return Math.min(safeDpr, maxDpr) * scale * safeRes
}
