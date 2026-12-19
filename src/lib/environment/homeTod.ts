import {
  homeTodFreeCurve,
  homeTodLimitedCurve,
  homeTodPhases,
  homeTodSwapCurve,
  type CurveKey,
  type HomeTodColor,
  type HomeTodColor4,
} from './homeTodData'
import {
  homeAtmospheres,
  sampleAtmosphereTransmittance,
  type HomeAtmosphere,
} from './homeAtmosphere'

export interface HomeTodSample {
  /** Wrapped minutes since midnight; fractional minutes are supported. */
  minute: number
  /** Unit vector TO the Limited directional light, in renderer world space (Z-up). */
  sunDirectionWorld: HomeTodColor
  /** Unit vector TO the Free atmospheric sun disk, in renderer world space (Z-up). */
  atmosphereSunDirectionWorld: HomeTodColor
  sunColor: HomeTodColor
  /** Source Intensity only; no temperature, multiplier or editor calibration. */
  sunIntensity: number
  /** PC CLFS_BaseLightMuti (SunLightSettings.LightIntensityMultiply) applied by MID_CLFS. */
  sunIntensityMultiply: number
  /** Source directional light color temperature in Kelvin. */
  sunTemperature: number
  /** Atmospheric optical transmittance along sunDirectionWorld (clamped >= 5°). */
  sunTransmittance: HomeTodColor
  /** Effective directional light tint: sunColor * colorFromTemperature * sunTransmittance. */
  directSunColor: HomeTodColor
  skyColor: HomeTodColor
  skyIntensity: number
  /** Source material boosts, not calibrated sky radiance. */
  skyZenith: HomeTodColor
  skyHorizon: HomeTodColor
  skyGradientPower: number
  skyHorizonOffset: number
  skyHorizonWidth: number
  groundColor: HomeTodColor
  waterReflectionTint: HomeTodColor
  generalReflectionTint: HomeTodColor
  generalReflectionKnown: boolean
  /** Active render row, not the Lua time category; retained through its transition. */
  phase: string
  /** Positive source Z, clamped for visible solar disk only; never gate the light. */
  sunVisible: number
  /** Unclamped source MPC curve; material day/night mixing is not solar-disk visibility. */
  swapLightFactor: number
  /** Authored PP tint used for lower-hemisphere skylight leaking, not upper sky SH. */
  hemisphereDiffuseTint: HomeTodColor
  /** Serialized PPSetting.LumenSkylightLeaking. */
  lumenSkylightLeaking: number
  /** Static-cloud shader inputs: PaintFogColorB and CloudBloomTint, not ambient light. */
  cloudShade: HomeTodColor
  cloudLight: HomeTodColor
  filmSlope: number
  filmToe: number
  filmShoulder: number
  filmBlackClip: number
  whiteTemp: number
  sceneColorTint: HomeTodColor
  colorContrast: number
  colorSaturation: number
  colorGamma: HomeTodColor
  colorOffsetShadows: HomeTodColor
  colorSaturationMidtones: number
  /** Source PP compensation in stops, combined with ExposureCurve_NikkiHome. */
  exposureBias: number
  exposureMin: number
  exposureMax: number
  distanceMidColor: HomeTodColor4
  distanceMidOffset: number
  distanceMidHardness: number
  distanceFarColor: HomeTodColor4
  distanceFarOffset: number
  distanceFarHardness: number
  atmosphere: HomeAtmosphere
}

function lerp(a: number, b: number, weight: number): number {
  return a + (b - a) * weight
}

function mixColor(a: HomeTodColor, b: HomeTodColor, weight: number): HomeTodColor {
  return [lerp(a[0], b[0], weight), lerp(a[1], b[1], weight), lerp(a[2], b[2], weight)]
}

function mixColor4(a: HomeTodColor4, b: HomeTodColor4, weight: number): HomeTodColor4 {
  return [
    lerp(a[0], b[0], weight),
    lerp(a[1], b[1], weight),
    lerp(a[2], b[2], weight),
    lerp(a[3], b[3], weight),
  ]
}

function mulColor(a: HomeTodColor, b: HomeTodColor): HomeTodColor {
  return [a[0] * b[0], a[1] * b[1], a[2] * b[2]]
}

export function sampleCurve(keys: readonly CurveKey[], time: number): number {
  if (time <= keys[0]!.time) return keys[0]!.value
  for (let i = 1; i < keys.length; i++) {
    const right = keys[i]!
    if (time > right.time) continue
    const left = keys[i - 1]!
    const duration = right.time - left.time
    const u = (time - left.time) / duration
    if (left.mode === 'linear') return lerp(left.value, right.value, u)

    const u2 = u * u
    const u3 = u2 * u
    return (
      (2 * u3 - 3 * u2 + 1) * left.value +
      (u3 - 2 * u2 + u) * duration * left.leave +
      (-2 * u3 + 3 * u2) * right.value +
      (u3 - u2) * duration * right.arrive
    )
  }
  return keys[keys.length - 1]!.value
}

/** Exact port of UE5 FLinearColor::MakeFromColorTemperature (Color.cpp:493-516). */
export function colorFromTemperature(temp: number): HomeTodColor {
  const clamped = Math.max(1000, Math.min(15000, temp))
  const u =
    (0.860117757 + 1.54118254e-4 * clamped + 1.28641212e-7 * clamped * clamped) /
    (1 + 8.42420235e-4 * clamped + 7.08145163e-7 * clamped * clamped)
  const v =
    (0.317398726 + 4.22806245e-5 * clamped + 4.20481691e-8 * clamped * clamped) /
    (1 - 2.89741816e-5 * clamped + 1.61456053e-7 * clamped * clamped)

  const denom = 2 * u - 8 * v + 4
  const x = (3 * u) / denom
  const y = (2 * v) / denom
  const z = 1 - x - y

  const X = x / y
  const Y = 1
  const Z = z / y

  const r = 3.2404542 * X - 1.5371385 * Y - 0.4985314 * Z
  const g = -0.969266 * X + 1.8760108 * Y + 0.041556 * Z
  const b = 0.0556434 * X - 0.2040259 * Y + 1.0572252 * Z

  return [Math.max(0, r), Math.max(0, g), Math.max(0, b)]
}

function sunDirectionFromCurve(curve: readonly CurveKey[], hour: number): HomeTodColor {
  // BP_DyEnvSky: local cone Pitch=105, then spot (Roll=-curve, Pitch=40, Yaw=-40).
  // Nominal editor policy: identity root, literal cone, no track/manual override.
  // UE positive pitch is up. These are the forward/Z axes of its Rotator matrix.
  const radians = Math.PI / 180
  const roll = -sampleCurve(curve, hour) * radians
  const pitch = 40 * radians
  const yaw = -40 * radians
  const cone = 105 * radians
  const cr = Math.cos(roll),
    sr = Math.sin(roll)
  const cp = Math.cos(pitch),
    sp = Math.sin(pitch)
  const cy = Math.cos(yaw),
    sy = Math.sin(yaw)
  const cc = Math.cos(cone),
    sc = Math.sin(cone)
  const x = cc * cp * cy - sc * (cr * sp * cy + sr * sy)
  const y = cc * cp * sy + sc * (sr * cy - cr * sp * sy)
  const z = cc * sp + sc * cr * cp
  const length = Math.hypot(x, y, z)

  // Same data→world Y reflection as matrixTransform, without its Three/store imports.
  // Night retains this authored track; no invented moon orbit or horizon flip.
  return [x / length, -y / length, z / length]
}

/** Pure, manual-time sample. Source curves are exact double-precision Hermite;
 * phase mixing is an editor policy, not the unobserved native preset mixer.
 */
export function sampleHomeTod(minute: number): HomeTodSample {
  if (!Number.isFinite(minute)) throw new RangeError('Home TOD minute must be finite')
  const wrappedMinute = ((minute % 1440) + 1440) % 1440
  const hour = wrappedMinute / 60
  const sampleHour = hour < homeTodPhases[0]!.hour ? hour + 24 : hour
  let index = homeTodPhases.length - 1
  for (let i = 0; i < homeTodPhases.length; i++) {
    if (hour >= homeTodPhases[i]!.hour) index = i
  }
  const current = homeTodPhases[index]!
  const next = homeTodPhases[(index + 1) % homeTodPhases.length]!
  const endHour = current.endHour < current.hour ? current.endHour + 24 : current.endHour
  const nextHour = next.hour <= current.hour ? next.hour + 24 : next.hour

  // Hold through EndTime, then linear transition to the next NowHours, across midnight.
  // Property-specific native LerpTo/MI curves have no proved common input contract here.
  const weight = Math.max(0, Math.min(1, (sampleHour - endHour) / (nextHour - endHour)))
  const identity: HomeTodColor = [1, 1, 1]
  const a = homeAtmospheres[index]!,
    b = homeAtmospheres[(index + 1) % homeAtmospheres.length]!
  const atmosphere: HomeAtmosphere = {
    rayleigh: mixColor(a.rayleigh, b.rayleigh, weight),
    rayleighHeight: lerp(a.rayleighHeight, b.rayleighHeight, weight),
    mie: mixColor(a.mie, b.mie, weight),
    mieAbsorption: mixColor(a.mieAbsorption, b.mieAbsorption, weight),
    mieHeight: lerp(a.mieHeight, b.mieHeight, weight),
    mieG: lerp(a.mieG, b.mieG, weight),
    ozone: mixColor(a.ozone, b.ozone, weight),
    luminance: mixColor(a.luminance, b.luminance, weight),
    lightIntensity: lerp(a.lightIntensity, b.lightIntensity, weight),
    fog: mixColor(a.fog, b.fog, weight),
    fogColor: mixColor(a.fogColor, b.fogColor, weight),
    secondFog: mixColor(a.secondFog, b.secondFog, weight),
    secondFogColor: mixColor(a.secondFogColor, b.secondFogColor, weight),
    fogStart: lerp(a.fogStart, b.fogStart, weight),
  }

  const sunDirectionWorld = sunDirectionFromCurve(homeTodLimitedCurve, hour)
  const atmosphereSunDirectionWorld = sunDirectionFromCurve(homeTodFreeCurve, hour)
  const sunColor = mixColor(current.sunColor, next.sunColor, weight)
  const sunTemperature = lerp(current.sunTemperature, next.sunTemperature, weight)
  const temperatureColor = colorFromTemperature(sunTemperature)
  const sunTransmittance = sampleAtmosphereTransmittance(atmosphere, sunDirectionWorld[2])
  const directSunColor: HomeTodColor = [
    sunColor[0] * temperatureColor[0] * sunTransmittance[0],
    sunColor[1] * temperatureColor[1] * sunTransmittance[1],
    sunColor[2] * temperatureColor[2] * sunTransmittance[2],
  ]

  return {
    minute: wrappedMinute,
    sunDirectionWorld,
    atmosphereSunDirectionWorld,
    sunColor,
    sunIntensity: lerp(current.sunIntensity, next.sunIntensity, weight),
    sunIntensityMultiply: lerp(current.sunIntensityMultiply, next.sunIntensityMultiply, weight),
    sunTemperature,
    sunTransmittance,
    directSunColor,
    skyColor: mixColor(current.skyColor, next.skyColor, weight),
    skyIntensity: lerp(current.skyIntensity, next.skyIntensity, weight),
    skyZenith: mixColor(current.skyZenith, next.skyZenith, weight),
    skyHorizon: mixColor(current.skyHorizon, next.skyHorizon, weight),
    skyGradientPower: lerp(current.skyGradientPower, next.skyGradientPower, weight),
    skyHorizonOffset: lerp(current.skyHorizonOffset, next.skyHorizonOffset, weight),
    skyHorizonWidth: lerp(current.skyHorizonWidth, next.skyHorizonWidth, weight),
    groundColor: [0.5, 0.5, 0.5],
    waterReflectionTint: mixColor(current.waterReflectionTint, next.waterReflectionTint, weight),
    generalReflectionTint: mixColor(
      mulColor(current.generalReflectionTint ?? identity, current.generalReflectionMobileMultiply),
      mulColor(next.generalReflectionTint ?? identity, next.generalReflectionMobileMultiply),
      weight
    ),
    generalReflectionKnown:
      current.generalReflectionTint !== null &&
      (weight === 0 || next.generalReflectionTint !== null),
    phase: current.name,
    sunVisible: Math.max(0, Math.min(1, sampleCurve(homeTodSwapCurve, hour))),
    swapLightFactor: sampleCurve(homeTodSwapCurve, hour),
    hemisphereDiffuseTint: mixColor(
      current.hemisphereDiffuseTint,
      next.hemisphereDiffuseTint,
      weight
    ),
    lumenSkylightLeaking: lerp(current.lumenSkylightLeaking, next.lumenSkylightLeaking, weight),
    cloudShade: mixColor(current.cloudShade, next.cloudShade, weight),
    cloudLight: mixColor(current.cloudLight, next.cloudLight, weight),
    filmSlope: lerp(current.filmSlope, next.filmSlope, weight),
    filmToe: lerp(current.filmToe, next.filmToe, weight),
    filmShoulder: lerp(current.filmShoulder, next.filmShoulder, weight),
    filmBlackClip: lerp(current.filmBlackClip, next.filmBlackClip, weight),
    whiteTemp: lerp(current.whiteTemp, next.whiteTemp, weight),
    sceneColorTint: mixColor(current.sceneColorTint, next.sceneColorTint, weight),
    colorContrast: lerp(current.colorContrast, next.colorContrast, weight),
    colorSaturation: lerp(current.colorSaturation, next.colorSaturation, weight),
    colorGamma: mixColor(current.colorGamma, next.colorGamma, weight),
    colorOffsetShadows: mixColor(current.colorOffsetShadows, next.colorOffsetShadows, weight),
    colorSaturationMidtones: lerp(
      current.colorSaturationMidtones,
      next.colorSaturationMidtones,
      weight
    ),
    exposureBias: lerp(current.exposureBias, next.exposureBias, weight),
    exposureMin: lerp(current.exposureMin, next.exposureMin, weight),
    exposureMax: lerp(current.exposureMax, next.exposureMax, weight),
    distanceMidColor: mixColor4(current.distanceMidColor, next.distanceMidColor, weight),
    distanceMidOffset: lerp(current.distanceMidOffset, next.distanceMidOffset, weight),
    distanceMidHardness: lerp(current.distanceMidHardness, next.distanceMidHardness, weight),
    distanceFarColor: mixColor4(current.distanceFarColor, next.distanceFarColor, weight),
    distanceFarOffset: lerp(current.distanceFarOffset, next.distanceFarOffset, weight),
    distanceFarHardness: lerp(current.distanceFarHardness, next.distanceFarHardness, weight),
    atmosphere,
  }
}
