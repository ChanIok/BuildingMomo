import type { MaterialAssetProfile } from '@/stores/settingsStore'

export const TERRAIN_ASSET_BASE = import.meta.env.BASE_URL + 'assets/terrain/'

/** Resolves ordered candidate URLs for a terrain/grass/sky GLB tier with 404 fallback to higher tiers. */
export function resolveTerrainTierUrls(
  stem: string,
  profile: MaterialAssetProfile,
  query = ''
): string[] {
  const full = `${TERRAIN_ASSET_BASE}${stem}.glb${query}`
  if (profile === 'full') return [full]
  const lite = `${TERRAIN_ASSET_BASE}${stem}-lite.glb${query}`
  if (profile === 'lite') return [lite, full]
  const low = `${TERRAIN_ASSET_BASE}${stem}-low.glb${query}`
  return [low, lite, full]
}

/** Fetches the first available tier URL, falling back to the next candidate only on HTTP 404. */
export async function fetchTerrainTierArrayBuffer(
  stem: string,
  profile: MaterialAssetProfile,
  query: string,
  errorPrefix: string,
  signal?: AbortSignal
): Promise<{ bytes: ArrayBuffer; url: string }> {
  const urls = resolveTerrainTierUrls(stem, profile, query)
  for (let i = 0; i < urls.length; i++) {
    const url = urls[i]!
    // Avoid the SPA's HTML fallback: missing GLB tiers must return 404.
    const response = await fetch(url, { signal, headers: { Accept: 'model/gltf-binary' } })
    if (response.status === 404 && i < urls.length - 1) continue
    if (!response.ok) throw new Error(`${errorPrefix} HTTP ${response.status}`)
    const bytes = await response.arrayBuffer()
    return { bytes, url }
  }
  throw new Error(`${errorPrefix} HTTP 404`)
}
