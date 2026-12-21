import type { HomeTodColor } from './homeTodData'
import type { HomeTodSample } from './homeTod'

// All five WorldBase TOD presets reference this same TextureCube. The Night and
// Midday01* assets are not substituted merely because their names seem relevant.
// Private static asset under the same path the Cloudflare middleware guards, so
// it must stay in `public/` instead of being bundled with a content hash.
export const homeEnvironmentAsset = import.meta.env.BASE_URL + 'assets/terrain/home-lighting.hdr'

// T_WorldBase_Midday.json: PackedIrradianceEnvironmentMapData, RGB-interleaved
// real SH coefficients (nine terms plus three padding terms). These encode
// radiance; Three convolves them with the cosine lobe once for diffuse lighting.
// HDR source SHA256: 287cb997e312456f5f1f0c1ec515e5aee805619858136f7ba256c5fbfedbdaf0.
export const homeEnvironmentSH = [
  [0.6542969, 0.77490234, 1.3105469],
  [0.05117798, 0.046051025, 0.053222656],
  [0.41601562, 0.50146484, 0.8881836],
  [-0.38989258, -0.34838867, -0.39453125],
  [-0.07501221, -0.06933594, -0.08203125],
  [0.041107178, 0.03829956, 0.046905518],
  [-0.27661133, -0.31054688, -0.4597168],
  [-0.3112793, -0.2861328, -0.34155273],
  [0.2763672, 0.2553711, 0.3022461],
] as const

// UE's real-SH basis has negative Y/X, YZ/XZ terms. Reflecting source Y once
// into editor world space gives these signs for Three's positive real-SH basis.
export const homeEnvironmentSHSigns = [1, 1, 1, -1, -1, 1, 1, -1, 1] as const

// Linear meadow reflectance of MI_NH_Ground_12 (AlbedoControls pow(c, 0.75))
// combined with S_NHNature_Grass_03 3D island turf.
export const homeTerrainReflectionAlbedo = [0.048, 0.078, 0.016] as const

// Native 1:1 UE5 physical radiance/exposure unit scale shared across direct sun,
// sky SH probe, specular IBL (scene.environmentIntensity), emissive, sky dome,
// clouds, fog, and water.
export const HOME_LIGHT_UNIT_SCALE = 1

/** UE5-X6 DiffuseIndirectComposite.usf PaperCharacterIndirectLightingFactor (bit7 == 1). */
export const HOME_PAPER_CHAR_INDIRECT_SCALE = 0.45

/** UE5-X6 fuses M_CLFS_MasterMat (CLFS_BaseLightMuti) inline into DeferredLightPixelMain:
 * environment pixels (GBufferB.a bit7 == 0) take the unclamped multiplier (4.2x at noon),
 * while PaperCharacter pixels (bit7 == 1) saturate to 1.0x via add_sat. Returns the scale
 * factor converting environment sun intensity down to PaperCharacter sun intensity. */
export function computeHomePaperCharSunScale(multiply: number): number {
  return multiply > 1 ? 1 / multiply : 1
}

/** UE5-X6 LightingChannel 1 character fill light scale (frame96039 eid 10873):
 * 1.10 at midday (dayWeight = 1) tapering to 0.165 at midnight (dayWeight = 0). */
export function computeHomePaperCharFillScale(dayWeight: number): number {
  const w = Math.max(0, Math.min(1, dayWeight))
  return 1.1 * (0.15 + 0.85 * w)
}

// Horizontal dipole azimuth of the baked T_WorldBase_Midday SH in editor world space.
const SOURCE_SH_DIPOLE_AZIMUTH = (() => {
  const lx =
    0.2126 * homeEnvironmentSH[3][0] * homeEnvironmentSHSigns[3] +
    0.7152 * homeEnvironmentSH[3][1] * homeEnvironmentSHSigns[3] +
    0.0722 * homeEnvironmentSH[3][2] * homeEnvironmentSHSigns[3]
  const ly =
    0.2126 * homeEnvironmentSH[1][0] * homeEnvironmentSHSigns[1] +
    0.7152 * homeEnvironmentSH[1][1] * homeEnvironmentSHSigns[1] +
    0.0722 * homeEnvironmentSH[1][2] * homeEnvironmentSHSigns[1]
  return Math.atan2(ly, lx)
})()

// Outdoor multi-bounce Lumen GI smooths the baked sky cubemap's east-west horizontal dipole.
const HOME_SH_HORIZONTAL_ANISOTROPY = 0.15

/** Rotates signed source sky SH around +Z so its horizontal dipole aligns with sunDirectionWorld.xy
 * while keeping zonal bands (L00, L10, L20 — hence +Z upward irradiance) mathematically invariant. */
export function buildAlignedHomeSkySH(
  skyColor: readonly [number, number, number],
  sunDirectionWorld: readonly [number, number, number]
): [number, number, number][] {
  const horizLen = Math.hypot(sunDirectionWorld[0], sunDirectionWorld[1])
  const theta =
    horizLen > 1e-4
      ? Math.atan2(sunDirectionWorld[1], sunDirectionWorld[0]) - SOURCE_SH_DIPOLE_AZIMUTH
      : 0
  const ct = Math.cos(theta)
  const st = Math.sin(theta)
  const c2 = Math.cos(2 * theta)
  const s2 = Math.sin(2 * theta)

  const signed = homeEnvironmentSH.map((coeff, i) => {
    const s = homeEnvironmentSHSigns[i]!
    return [coeff[0] * s, coeff[1] * s, coeff[2] * s] as [number, number, number]
  })

  const out: [number, number, number][] = signed.map((c) => [
    c[0] * skyColor[0],
    c[1] * skyColor[1],
    c[2] * skyColor[2],
  ])

  const k = HOME_SH_HORIZONTAL_ANISOTROPY
  for (let c = 0; c < 3; c++) {
    const sc = skyColor[c]! * k
    const s1 = signed[1]![c]!
    const s3 = signed[3]![c]!
    const s4 = signed[4]![c]!
    const s5 = signed[5]![c]!
    const s7 = signed[7]![c]!
    const s8 = signed[8]![c]!

    out[3]![c] = (s3 * ct - s1 * st) * sc
    out[1]![c] = (s3 * st + s1 * ct) * sc
    out[7]![c] = (s7 * ct - s5 * st) * sc
    out[5]![c] = (s7 * st + s5 * ct) * sc
    out[4]![c] = (s4 * c2 + s8 * s2) * sc
    out[8]![c] = (s8 * c2 - s4 * s2) * sc
  }

  return out
}

// Open-sky Lumen SkyVisibility (1.0 day, 0.94 night) paired with universal AOMultiBounce on crevices.
export function homeSkyVisibility(dayWeight: number): number {
  return dayWeight + 0.94 * (1 - dayWeight)
}

// Outdoor Lumen diffuse GI ratio vs pure T_WorldBase_Midday SkyLight SH
// (verified against live UE5 RenderDoc eid 11403 DiffuseIndirectComposite: ~1.10x day, 1.00x night).
export function homeLumenSkyBoost(dayWeight: number): number {
  return 1 + 0.1 * dayWeight
}

// Upward (+Z) unit irradiance of the unscaled source sky SH (Three.js getIrradianceAt((0,0,1))).
const RAW_SKY_UP_IRRADIANCE: HomeTodColor = [0, 1, 2].map(
  (c) =>
    0.886227 * homeEnvironmentSH[0][c]! * homeEnvironmentSHSigns[0] +
    1.023328 * homeEnvironmentSH[2][c]! * homeEnvironmentSHSigns[2] +
    0.495417 * homeEnvironmentSH[6][c]! * homeEnvironmentSHSigns[6]
) as HomeTodColor

// Viewport metering weights approximating UE5 AEM_Histogram + EM_Mask across
// sunlit meadow/props (under unclamped CLFS_BaseLightMuti) and horizon sky fog,
// landing Midday (~0.661) and Midnight (~1.86..2.03) directly on ExposureCurve_NikkiHome.
const GROUND_METER_WEIGHT = 0.015
const HORIZON_METER_WEIGHT = 0.36

export function computeHomeMeteringAvgLum(sample: HomeTodSample): number {
  const sunCos = Math.max(0, sample.sunDirectionWorld[2])
  const dayWeight = Math.max(0, Math.min(1, 0.5 + 0.5 * sample.swapLightFactor))
  const effectiveSunIntensity = sample.sunIntensity * Math.max(sample.sunIntensityMultiply, 0)
  const effectiveSkyIntensity =
    sample.skyIntensity * homeLumenSkyBoost(dayWeight) * homeSkyVisibility(dayWeight)
  const eR =
    RAW_SKY_UP_IRRADIANCE[0] * sample.skyColor[0] * effectiveSkyIntensity +
    effectiveSunIntensity * sample.directSunColor[0] * sunCos
  const eG =
    RAW_SKY_UP_IRRADIANCE[1] * sample.skyColor[1] * effectiveSkyIntensity +
    effectiveSunIntensity * sample.directSunColor[1] * sunCos
  const eB =
    RAW_SKY_UP_IRRADIANCE[2] * sample.skyColor[2] * effectiveSkyIntensity +
    effectiveSunIntensity * sample.directSunColor[2] * sunCos

  const eHorizOverPi = (0.2126 * eR + 0.7152 * eG + 0.0722 * eB) / Math.PI
  const fog = sample.atmosphere.fogColor
  const secondFog = sample.atmosphere.secondFogColor
  const horizonLum =
    0.5 *
    (0.2126 * (fog[0] + secondFog[0]) +
      0.7152 * (fog[1] + secondFog[1]) +
      0.0722 * (fog[2] + secondFog[2]))
  return Math.max(1e-6, GROUND_METER_WEIGHT * eHorizOverPi + HORIZON_METER_WEIGHT * horizonLum)
}
