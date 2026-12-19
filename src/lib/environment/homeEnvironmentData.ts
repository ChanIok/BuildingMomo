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

// Uniform radiance/exposure unit divisor aligning unscaled UE5 CLFS_BaseLightMuti
// scene light units to BuildingMomo's sky dome, clouds, fog, water caustics, and
// emissive scale. Scene directional and SH probe lights divide by this factor and
// exposure multiplies by it, while scene.environmentIntensity stays un-divided so
// PBR metallic IBL and sampleEnvironmentTint keep their calibrated 1.0x scale.
export const HOME_LIGHT_UNIT_SCALE = 2.4

// Open-sky Lumen SkyVisibility (1.0 day, 0.94 night) paired with universal AOMultiBounce on crevices.
export function homeSkyVisibility(dayWeight: number): number {
  return dayWeight + 0.94 * (1 - dayWeight)
}

// UE5 PC Shipping Lumen outdoor SkyAtmosphere diffuse GI boost alongside TOD_SkyLight.
export function homeLumenSkyBoost(dayWeight: number): number {
  return 1.72 - 0.32 * (1 - dayWeight)
}

// Upward (+Z) unit irradiance of the unscaled source sky SH (Three.js getIrradianceAt((0,0,1))).
const RAW_SKY_UP_IRRADIANCE: HomeTodColor = [0, 1, 2].map(
  (c) =>
    0.886227 * homeEnvironmentSH[0][c]! * homeEnvironmentSHSigns[0] +
    1.023328 * homeEnvironmentSH[2][c]! * homeEnvironmentSHSigns[2] +
    0.495417 * homeEnvironmentSH[6][c]! * homeEnvironmentSHSigns[6]
) as HomeTodColor

// Viewport metering weights approximating UE5 AEM_Histogram + EM_Mask across
// sunlit meadow/props and horizon sky fog under full CLFS_BaseLightMuti sun
// irradiance, landing directly on ExposureCurve_NikkiHome with zero EV fudge.
const GROUND_METER_WEIGHT = 0.2
const HORIZON_METER_WEIGHT = 0.1

export function computeHomeMeteringAvgLum(sample: HomeTodSample): number {
  const sunCos = Math.max(0, sample.sunDirectionWorld[2])
  const dayWeight = Math.max(0, Math.min(1, 0.5 + 0.5 * sample.swapLightFactor))
  const effectiveSunIntensity = sample.sunIntensity * sample.sunIntensityMultiply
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

/** Night scene illumination lift applied to lights/IBL rather than toneMappingExposure,
 * preserving calibrated night prop/terrain luminance without over-brightening the sky dome. */
export function homeNightLightLift(sample: HomeTodSample): number {
  const dayWeight = Math.max(0, Math.min(1, 0.5 + 0.5 * sample.swapLightFactor))
  const nightWeight = 1 - dayWeight
  if (nightWeight <= 0) return 1
  const ev100 = Math.log2(computeHomeMeteringAvgLum(sample) / 0.18)
  const earlyNightFill = Math.max(0, Math.min(1, (-ev100 - 0.9) / 1.1))
  return 1 + 0.3 * earlyNightFill * nightWeight
}
