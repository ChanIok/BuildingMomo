export type HomeTodColor = [number, number, number]
export type HomeTodColor4 = [number, number, number, number]

export interface CurveKey {
  time: number
  value: number
  mode: 'linear' | 'cubic'
  arrive: number
  leave: number
}

export interface HomeTodPhaseData {
  name: string
  hour: number
  endHour: number
  sunColor: HomeTodColor
  sunIntensity: number
  /** PC CLFS_BaseLightMuti (SunLightSettings.LightIntensityMultiply) applied by MID_CLFS. */
  sunIntensityMultiply: number
  sunTemperature: number
  skyColor: HomeTodColor
  skyIntensity: number
  skyZenith: HomeTodColor
  skyHorizon: HomeTodColor
  skyGradientPower: number
  skyHorizonOffset: number
  skyHorizonWidth: number
  waterReflectionTint: HomeTodColor
  generalReflectionTint: HomeTodColor | null
  generalReflectionMobileMultiply: HomeTodColor
  /** Authored PP tint used for lower-hemisphere skylight leaking, not upper sky SH. */
  hemisphereDiffuseTint: HomeTodColor
  /** Serialized PPSetting.LumenSkylightLeaking. */
  lumenSkylightLeaking: number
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
  /** Effective AP1 shadow lift (ColorOffsetShadows.xyz + ColorOffsetShadows.w). */
  colorOffsetShadows: HomeTodColor
  /** Effective midtone saturation multiplier (ColorSaturationMidtones.x * w). */
  colorSaturationMidtones: number
  exposureBias: number
  exposureMin: number
  exposureMax: number
  distanceMidColor: HomeTodColor4
  distanceMidOffset: number
  distanceMidHardness: number
  distanceFarColor: HomeTodColor4
  distanceFarOffset: number
  distanceFarHardness: number
}

// Serialized inheritance of DT_NiKKiHomeOutdoor01_TOD and its five TOD/PP/sky MI rows.
// RGB is source linear data; sky boosts are material factors, not measured radiance.
export const homeTodPhases: readonly HomeTodPhaseData[] = [
  {
    name: 'Sunrise',
    hour: 3.5,
    endHour: 4,
    sunColor: [1, 0.45, 0.34],
    sunIntensity: 8,
    sunIntensityMultiply: 5,
    sunTemperature: 6000,
    skyColor: [0.385624, 0.378996, 0.536458],
    skyIntensity: 1.5,
    skyZenith: [4, 3.4, 3.599999],
    skyHorizon: [20, 3.333334, 0],
    skyGradientPower: 4,
    skyHorizonOffset: 0.7,
    skyHorizonWidth: 0.25,
    waterReflectionTint: [0.215861, 0.097839, 0.063158],
    generalReflectionTint: [0.75, 0.75, 0.75],
    generalReflectionMobileMultiply: [0.7, 0.5425, 0.49],
    hemisphereDiffuseTint: [1.8, 1.094429, 0.665626],
    lumenSkylightLeaking: 0.8,
    cloudShade: [0.5, 0.085, 0.119583],
    cloudLight: [2, 1.124241, 0.863103],
    filmSlope: 0.7,
    filmToe: 0.45,
    filmShoulder: 0.4,
    filmBlackClip: 0.001,
    whiteTemp: 5763.22,
    sceneColorTint: [1.05, 0.927988, 0.825781],
    colorContrast: 1,
    colorSaturation: 1,
    colorGamma: [0.95, 0.95, 0.95],
    colorOffsetShadows: [0, 0, 0],
    colorSaturationMidtones: 1,
    exposureBias: 0,
    exposureMin: 0.05,
    exposureMax: 8,
    distanceMidColor: [1, 1, 1, 1],
    distanceMidOffset: 10000,
    distanceMidHardness: 20000,
    distanceFarColor: [2, 0.96697, 0.847369, 1],
    distanceFarOffset: 0,
    distanceFarHardness: 8000,
  },
  {
    name: 'Morning',
    hour: 4.5,
    endHour: 6,
    sunColor: [1, 0.770833, 0.75],
    sunIntensity: 6,
    sunIntensityMultiply: 5.5,
    sunTemperature: 5800,
    skyColor: [0.8, 0.883333, 1],
    skyIntensity: 1.6,
    skyZenith: [3.6, 4.199999, 4.5],
    skyHorizon: [3, 2.65, 2.4],
    skyGradientPower: 5,
    skyHorizonOffset: 0.68,
    skyHorizonWidth: 0.18,
    waterReflectionTint: [0.659, 0.371893, 0.181593],
    generalReflectionTint: [0.6, 0.533626, 0.471306],
    generalReflectionMobileMultiply: [0.7, 0.609088, 0.56],
    hemisphereDiffuseTint: [1.5, 1.012465, 0.577199],
    lumenSkylightLeaking: 0.4,
    cloudShade: [0.3, 0.039, 0.2565],
    cloudLight: [3.2, 2.41087, 1.166667],
    filmSlope: 0.78,
    filmToe: 0.48,
    filmShoulder: 0.26,
    filmBlackClip: 0.001,
    whiteTemp: 6500,
    sceneColorTint: [1, 1, 1],
    colorContrast: 1,
    colorSaturation: 1,
    colorGamma: [0.97, 0.97, 0.97],
    colorOffsetShadows: [0, 0, 0],
    colorSaturationMidtones: 1,
    exposureBias: 0.3,
    exposureMin: 0.03,
    exposureMax: 8,
    distanceMidColor: [1, 1, 1, 1],
    distanceMidOffset: 10000,
    distanceMidHardness: 20000,
    distanceFarColor: [0.640625, 0.640625, 0.640625, 1],
    distanceFarOffset: 0,
    distanceFarHardness: 8000,
  },
  {
    name: 'Midday',
    hour: 6.5,
    endHour: 20,
    sunColor: [1, 0.810232, 0.6],
    sunIntensity: 7,
    sunIntensityMultiply: 4.2,
    sunTemperature: 7000,
    skyColor: [0.7, 0.775, 1],
    skyIntensity: 3,
    skyZenith: [2, 2.749999, 5],
    skyHorizon: [2.8, 3.01, 3.5],
    skyGradientPower: 5,
    skyHorizonOffset: 0.68,
    skyHorizonWidth: 0.168,
    waterReflectionTint: [0.162029, 0.171441, 0.205079],
    generalReflectionTint: null,
    generalReflectionMobileMultiply: [0.3, 0.21, 0.18],
    hemisphereDiffuseTint: [1.2, 0.824562, 0.449583],
    lumenSkylightLeaking: 0.6,
    cloudShade: [0.55, 0.839298, 1.1],
    cloudLight: [2.3, 2.094731, 1.665105],
    filmSlope: 0.82,
    filmToe: 0.5,
    filmShoulder: 0.58,
    filmBlackClip: 0.005,
    whiteTemp: 6500,
    sceneColorTint: [1, 1, 1],
    colorContrast: 1,
    colorSaturation: 1,
    colorGamma: [1, 0.9925, 0.985],
    colorOffsetShadows: [0.008613, 0.009553, 0.0115],
    colorSaturationMidtones: 0.9785,
    exposureBias: 0,
    exposureMin: 0.03,
    exposureMax: 8,
    distanceMidColor: [1.5, 1.5, 1.5, 1],
    distanceMidOffset: 2000,
    distanceMidHardness: 20000,
    distanceFarColor: [0.8, 0.8, 0.8, 1],
    distanceFarOffset: 7000,
    distanceFarHardness: 7000,
  },
  {
    name: 'Dusk',
    hour: 20.5,
    endHour: 21,
    sunColor: [1, 0.925, 0.9],
    sunIntensity: 4.5,
    sunIntensityMultiply: 7.1,
    sunTemperature: 3650,
    skyColor: [0.75, 0.791667, 1],
    skyIntensity: 2.5,
    skyZenith: [1.4, 2.146666, 7],
    skyHorizon: [10, 3.333334, 0],
    skyGradientPower: 8,
    skyHorizonOffset: 0.67,
    skyHorizonWidth: 0.16,
    waterReflectionTint: [0.301, 0.220598, 0.183422],
    generalReflectionTint: [0.958333, 0.894695, 0.703776],
    generalReflectionMobileMultiply: [0.3, 0.255, 0.24],
    hemisphereDiffuseTint: [1.5, 0.905349, 0.578125],
    lumenSkylightLeaking: 0.7,
    cloudShade: [0.902056, 0.835381, 2],
    cloudLight: [5, 2.443922, 2.057292],
    filmSlope: 0.8,
    filmToe: 0.5,
    filmShoulder: 0.26,
    filmBlackClip: 0.005,
    whiteTemp: 6500,
    sceneColorTint: [1, 1, 1],
    colorContrast: 1.05,
    colorSaturation: 1,
    colorGamma: [0.98, 0.98, 0.98],
    colorOffsetShadows: [0.008613, 0.009553, 0.0115],
    colorSaturationMidtones: 0.9785,
    exposureBias: 0,
    exposureMin: 0.1,
    exposureMax: 5,
    distanceMidColor: [1, 0.933333, 0.9, 1],
    distanceMidOffset: 1100,
    distanceMidHardness: 2000,
    distanceFarColor: [0.640625, 0.640625, 0.640625, 1],
    distanceFarOffset: 0,
    distanceFarHardness: 163210.61,
  },
  {
    name: 'Night',
    hour: 21.5,
    endHour: 3,
    sunColor: [0.65, 0.65, 1],
    sunIntensity: 3.5,
    sunIntensityMultiply: 3.1,
    sunTemperature: 7500,
    skyColor: [0.065625, 0.070807, 0.09],
    skyIntensity: 4.5,
    skyZenith: [0.556773, 0.4, 1],
    skyHorizon: [0.737095, 0.852379, 1],
    skyGradientPower: 2,
    skyHorizonOffset: 0.72,
    skyHorizonWidth: 0.3,
    waterReflectionTint: [0.119031, 0.138625, 0.203125],
    generalReflectionTint: null,
    generalReflectionMobileMultiply: [1, 0.51, 0.3],
    hemisphereDiffuseTint: [3.2, 2.120749, 1.365455],
    lumenSkylightLeaking: 0.5,
    cloudShade: [0.073324, 0.124002, 0.276042],
    cloudLight: [3.779649, 4.190386, 5],
    filmSlope: 0.7,
    filmToe: 0.42,
    filmShoulder: 0.4,
    filmBlackClip: 0.008,
    whiteTemp: 4800,
    sceneColorTint: [1, 1, 1],
    colorContrast: 1.05,
    colorSaturation: 1.05,
    colorGamma: [0.97, 0.97, 0.97],
    colorOffsetShadows: [0.008613, 0.009553, 0.0115],
    colorSaturationMidtones: 0.9785,
    exposureBias: 0.3,
    exposureMin: 0.1,
    exposureMax: 1,
    distanceMidColor: [1, 1, 1, 1],
    distanceMidOffset: 10000,
    distanceMidHardness: 20000,
    distanceFarColor: [0.640625, 0.640625, 0.640625, 1],
    distanceFarOffset: 0,
    distanceFarHardness: 8000,
  },
]

// C_W01_SunRotator_02: X (Free sky dome), Y (Limited directional light), Z (signed swap).
// Source JSON SHA256: fcfbbdac0dca5844c3ea56eb4030c59cf90db39e72770621135ae7fcfce1d601.
// All keys are WeightedNone, with explicit constant pre/post extrapolation.
// Stored tangents are retained; nonzero weight fields are intentionally unused.
export const homeTodFreeCurve: readonly CurveKey[] = [
  { time: 0, value: 0, mode: 'linear', arrive: 0, leave: 0 },
  { time: 2.640727, value: -76.41126, mode: 'cubic', arrive: -8.816888, leave: -8.816888 },
  { time: 3.7827203, value: -79.22946, mode: 'cubic', arrive: 4.604731, leave: 4.604731 },
  { time: 20.383646, value: 43.569283, mode: 'cubic', arrive: 2.7395003, leave: 2.7395003 },
  { time: 21.529903, value: 58.034836, mode: 'cubic', arrive: -0.59715307, leave: -0.59715307 },
  { time: 21.973616, value: 42.619827, mode: 'cubic', arrive: -5.196249, leave: -5.196249 },
  { time: 24, value: 0, mode: 'linear', arrive: 0, leave: 0 },
]

export const homeTodLimitedCurve: readonly CurveKey[] = [
  { time: 0, value: 5.963198, mode: 'linear', arrive: 0, leave: 0 },
  { time: 2.696444, value: -56.60247, mode: 'cubic', arrive: -6.167901, leave: -6.167901 },
  { time: 3.5244176, value: -57.661522, mode: 'cubic', arrive: 2.843734, leave: 2.843734 },
  { time: 21.078356, value: 44.841976, mode: 'cubic', arrive: 0, leave: 0 },
  { time: 21.641317, value: 44.318295, mode: 'cubic', arrive: -2.2368703, leave: -2.2368703 },
  { time: 22.611752, value: 39.777447, mode: 'linear', arrive: -10.039044, leave: 0 },
  { time: 24, value: 5.963198, mode: 'linear', arrive: 0, leave: 0 },
]

export const homeTodSwapCurve: readonly CurveKey[] = [
  { time: 2.78944, value: -1, mode: 'cubic', arrive: 0, leave: 0 },
  { time: 3.043966, value: 0, mode: 'cubic', arrive: 0.153043, leave: 0.153043 },
  { time: 3.254695, value: 1, mode: 'cubic', arrive: 0, leave: 0 },
  { time: 21.092289, value: 1, mode: 'cubic', arrive: 0, leave: 0 },
  { time: 21.212225, value: 0, mode: 'cubic', arrive: -0.059086, leave: -0.059086 },
  { time: 21.310438, value: -1, mode: 'cubic', arrive: 0, leave: 0 },
]

// ExposureCurve_NikkiHome: EV100 -> AutoExposureBias offset in stops.
// All keys are cubic WeightedNone with constant pre/post extrapolation.
export const homeExposureBiasCurve: readonly CurveKey[] = [
  { time: -15, value: 0.0018006128, mode: 'cubic', arrive: 0, leave: 0 },
  { time: -9.380284, value: -0.70710987, mode: 'cubic', arrive: -0.23316833, leave: -0.23316833 },
  { time: -6.294899, value: -1.9462426, mode: 'cubic', arrive: -0.6307773, leave: -0.6307773 },
  { time: -5.0174036, value: -2.42822, mode: 'cubic', arrive: -0.21721593, leave: -0.21721593 },
  { time: -3.6896553, value: -2.433494, mode: 'cubic', arrive: 0.18171448, leave: 0.18171448 },
  { time: -1.964642, value: -2, mode: 'cubic', arrive: 0.6595451, leave: 0.6595451 },
  { time: 0, value: 0, mode: 'cubic', arrive: 0.007238623, leave: 0.007238623 },
  { time: 1.3401992, value: 0.41656744, mode: 'cubic', arrive: 0.5067269, leave: 0.5067269 },
  { time: 1.926115, value: 0.9760143, mode: 'cubic', arrive: 1.0481642, leave: 1.0481642 },
  { time: 2.5273526, value: 1.6608992, mode: 'cubic', arrive: 0, leave: 0.2817984 },
]
