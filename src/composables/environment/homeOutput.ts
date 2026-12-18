import {
  CustomToneMapping,
  Matrix3,
  ShaderChunk,
  Vector2,
  Vector3,
  Vector4,
  type WebGLRenderer,
} from 'three'
import { homeEnvironmentSH, homeEnvironmentSHSigns } from '@/lib/environment/homeEnvironmentData'
import { homeExposureBiasCurve, type HomeTodColor } from '@/lib/environment/homeTodData'
import { sampleCurve, type HomeTodSample } from '@/lib/environment/homeTod'

const states = new WeakMap<WebGLRenderer, ReturnType<typeof createUniforms>>()

const SRGB_TO_AP1 = new Matrix3().set(
  0.6130974,
  0.3395231,
  0.0473795,
  0.0701937,
  0.9163539,
  0.0134524,
  0.0206156,
  0.1095698,
  0.8698146
)

// Exact UE5 ACES.ush / TonemapCommon.ush matrices for Bradford chromatic adaptation.
const CONE_RESPONSE = new Matrix3().set(
  0.8951,
  0.2664,
  -0.1614,
  -0.7502,
  1.7135,
  0.0367,
  0.0389,
  -0.0685,
  1.0296
)
const INV_CONE_RESPONSE = new Matrix3().set(
  0.9869929,
  -0.1470543,
  0.1599627,
  0.4323053,
  0.5183603,
  0.0492912,
  -0.0085287,
  0.0400428,
  0.9684867
)
const SRGB_TO_XYZ = new Matrix3().set(
  0.4123907993,
  0.3575843394,
  0.1804807884,
  0.2126390059,
  0.7151686788,
  0.0721923154,
  0.0193308187,
  0.1191947798,
  0.9505321522
)
const XYZ_TO_SRGB = new Matrix3().set(
  3.2409699419,
  -1.5373831776,
  -0.4986107603,
  -0.9692436363,
  1.8759675015,
  0.0415550574,
  0.0556300797,
  -0.2039769589,
  1.0569715142
)

// Upward (+Z) unit irradiance of the unscaled source sky SH (Three.js getIrradianceAt((0,0,1))).
const RAW_SKY_UP_IRRADIANCE: HomeTodColor = [0, 1, 2].map(
  (c) =>
    0.886227 * homeEnvironmentSH[0][c]! * homeEnvironmentSHSigns[0] +
    1.023328 * homeEnvironmentSH[2][c]! * homeEnvironmentSHSigns[2] +
    0.495417 * homeEnvironmentSH[6][c]! * homeEnvironmentSHSigns[6]
) as HomeTodColor

// Calibrated to the Home island editor viewport reflectance (dark grass island +
// foliage + structures + sky horizon) so Midday 12:00 resolves to ~1.013 exposure
// while ExposureCurve_NikkiHome holds Night ~4.1x darker than Midday.
const ANALYTIC_ALBEDO_FACTOR = 0.1102

function planckianChromaticity(temp: number): [number, number] {
  const u =
    (0.860117757 + 1.54118254e-4 * temp + 1.28641212e-7 * temp * temp) /
    (1 + 8.42420235e-4 * temp + 7.08145163e-7 * temp * temp)
  const v =
    (0.317398726 + 4.22806245e-5 * temp + 4.20481691e-8 * temp * temp) /
    (1 - 2.89741816e-5 * temp + 1.61456053e-7 * temp * temp)
  const denom = 2 * u - 8 * v + 4
  return [(3 * u) / denom, (2 * v) / denom]
}

function dIlluminantChromaticity(temp: number): [number, number] {
  const scaled = temp * (1.4388 / 1.438)
  const inv = 1 / scaled
  const x =
    scaled <= 7000
      ? 0.244063 + (0.09911e3 + (2.9678e6 - 4.607e9 * inv) * inv) * inv
      : 0.23704 + (0.24748e3 + (1.9018e6 - 2.0064e9 * inv) * inv) * inv
  const y = -3 * x * x + 2.87 * x - 0.275
  return [x, y]
}

function xyToXYZ(x: number, y: number): Vector3 {
  const safeY = Math.max(y, 1e-10)
  return new Vector3(x / safeY, 1, (1 - x - y) / safeY)
}

/** Compose sRGB -> SceneColorTint -> UE5 WhiteBalance (Bradford CAT) -> AP1 into one mat3. */
export function computeHomeColorToAP1(
  whiteTemp: number,
  sceneColorTint: HomeTodColor,
  target = new Matrix3()
): Matrix3 {
  const [srcX, srcY] =
    whiteTemp < 4000 ? planckianChromaticity(whiteTemp) : dIlluminantChromaticity(whiteTemp)
  const srcCone = xyToXYZ(srcX, srcY).applyMatrix3(CONE_RESPONSE)
  const dstCone = xyToXYZ(0.3127, 0.329).applyMatrix3(CONE_RESPONSE)

  const vonKries = new Matrix3().set(
    dstCone.x / srcCone.x,
    0,
    0,
    0,
    dstCone.y / srcCone.y,
    0,
    0,
    0,
    dstCone.z / srcCone.z
  )
  const cat = INV_CONE_RESPONSE.clone().multiply(vonKries).multiply(CONE_RESPONSE)
  const whiteBalance = XYZ_TO_SRGB.clone().multiply(cat).multiply(SRGB_TO_XYZ)
  const tint = new Matrix3().set(
    sceneColorTint[0],
    0,
    0,
    0,
    sceneColorTint[1],
    0,
    0,
    0,
    sceneColorTint[2]
  )

  return target.copy(SRGB_TO_AP1).multiply(whiteBalance).multiply(tint)
}

/** Evaluate UE5 AutoExposure (ExposureCurve_NikkiHome + per-phase bias/min/max) analytically. */
export function computeHomeExposure(sample: HomeTodSample): number {
  const sunCos = Math.max(0, sample.sunDirectionWorld[2])
  const eR =
    RAW_SKY_UP_IRRADIANCE[0] * sample.skyColor[0] * sample.skyIntensity +
    sample.sunIntensity * sample.directSunColor[0] * sunCos
  const eG =
    RAW_SKY_UP_IRRADIANCE[1] * sample.skyColor[1] * sample.skyIntensity +
    sample.sunIntensity * sample.directSunColor[1] * sunCos
  const eB =
    RAW_SKY_UP_IRRADIANCE[2] * sample.skyColor[2] * sample.skyIntensity +
    sample.sunIntensity * sample.directSunColor[2] * sunCos

  const eHorizOverPi = (0.2126 * eR + 0.7152 * eG + 0.0722 * eB) / Math.PI
  const avgLum = Math.max(1e-6, ANALYTIC_ALBEDO_FACTOR * eHorizOverPi)
  // r.DefaultFeature.AutoExposure.ExtendDefaultLuminanceRange = False => LuminanceMax = 1.
  const ev100 = Math.log2(avgLum / 0.18)
  const curveBias = sampleCurve(homeExposureBiasCurve, ev100)
  const clampedWhitePoint = Math.min(
    sample.exposureMax,
    Math.max(sample.exposureMin, avgLum / 0.18)
  )
  return 2 ** (sample.exposureBias + curveBias) / clampedWhitePoint
}

function createUniforms() {
  return {
    editorHomeFilm: { value: new Vector4(0.82, 0.5, 0.58, 0.005) },
    editorHomeGamma: { value: new Vector3(1, 0.9925, 0.985) },
    editorHomeGrading: { value: new Vector2(1, 1) },
    editorHomeColorToAP1: { value: SRGB_TO_AP1.clone() },
  }
}

export function homeOutputUniforms(renderer: WebGLRenderer) {
  let state = states.get(renderer)
  if (!state) {
    state = createUniforms()
    states.set(renderer, state)
  }
  return state
}

// The captured CombineLUTS pass uses the source film curve in AP1, not Cineon.
// Keep its analytic WhiteBalance, ColorCorrect (saturation/contrast/gamma),
// toe/straight/shoulder and pre/post desaturation. Native glow, gamut expansion,
// regional grading and LUT quantization are omitted.
const filmShader = /* glsl */ `
uniform vec4 editorHomeFilm;
uniform vec3 editorHomeGamma;
uniform vec2 editorHomeGrading;
uniform mat3 editorHomeColorToAP1;

vec3 CustomToneMapping( vec3 color ) {
  bool bound = editorHomeFilm.x > 0.0;
  vec4 film = bound ? editorHomeFilm : vec4(.82, .5, .58, .005);
  vec3 gamma = bound && editorHomeGamma.x > 0.0 ? editorHomeGamma : vec3(1., .9925, .985);
  vec2 grading = bound && editorHomeGrading.x > 0.0 ? editorHomeGrading : vec2(1., 1.);
  const mat3 toAP1 = mat3(
    .6130974, .0701937, .0206156,
    .3395231, .9163539, .1095698,
    .0473795, .0134524, .8698146
  );
  const mat3 toSRGB = mat3(
    1.705051, -.1302564, -.0240034,
    -.621792, 1.1408046, -.1289690,
    -.0832589, -.0105483, 1.1529723
  );
  const vec3 luma = vec3(.272229, .674082, .053690);
  vec3 exposed = max(color * toneMappingExposure, vec3(0.));
  vec3 ap1 = bound ? (editorHomeColorToAP1 * exposed) : (toAP1 * exposed);
  color = max(ap1, vec3(0.));
  color = max(mix(vec3(dot(color, luma)), color, grading.x), vec3(0.));
  color = pow(max(color, vec3(1e-7)) * (1. / .18), vec3(grading.y)) * .18;
  color = pow(max(color, vec3(1e-7)), 1. / gamma);
  color = mix(vec3(dot(color, luma)), color, .96);
  float slope = film.x, toe = film.y, shoulder = film.z, black = film.w;
  float toeScale = 1. + black - toe;
  float shoulderScale = 1.04 - shoulder;
  float bt = (.18 + black) / toeScale;
  float toeMatch = log(.18) / log(10.) - .5 * log(bt / (2. - bt)) * toeScale / slope;
  float straightMatch = (1. - toe) / slope - toeMatch;
  float shoulderMatch = shoulder / slope - straightMatch;
  vec3 logColor = log(max(color, vec3(1e-7))) / log(10.);
  vec3 straight = slope * (logColor + straightMatch);
  vec3 low = 2. * toeScale / (1. + exp(-2. * slope / toeScale * (logColor - toeMatch))) - black;
  vec3 high = 1.04 - 2. * shoulderScale / (1. + exp(2. * slope / shoulderScale * (logColor - shoulderMatch)));
  // OutputPass is GLSL ES 1.00: convert boolean selectors to numeric 0/1 masks.
  low = mix(straight, low, vec3(lessThan(logColor, vec3(toeMatch))));
  high = mix(straight, high, vec3(greaterThan(logColor, vec3(shoulderMatch))));
  vec3 blend = clamp((logColor - toeMatch) / (shoulderMatch - toeMatch), 0., 1.);
  if (shoulderMatch < toeMatch) blend = 1. - blend;
  color = mix(low, high, blend * blend * (3. - 2. * blend));
  color = mix(vec3(dot(color, luma)), color, .93);
  return clamp(toSRGB * color, 0., 1.);
}
`

export function updateHomeOutput(renderer: WebGLRenderer, sample: HomeTodSample) {
  if (!ShaderChunk.tonemapping_pars_fragment.includes('uniform vec4 editorHomeFilm;')) {
    ShaderChunk.tonemapping_pars_fragment = ShaderChunk.tonemapping_pars_fragment.replace(
      'vec3 CustomToneMapping( vec3 color ) { return color; }',
      filmShader
    )
  }
  const uniforms = homeOutputUniforms(renderer)
  uniforms.editorHomeFilm.value.set(
    sample.filmSlope,
    sample.filmToe,
    sample.filmShoulder,
    sample.filmBlackClip
  )
  uniforms.editorHomeGamma.value.fromArray(sample.colorGamma)
  uniforms.editorHomeGrading.value.set(sample.colorSaturation, sample.colorContrast)
  computeHomeColorToAP1(
    sample.whiteTemp,
    sample.sceneColorTint,
    uniforms.editorHomeColorToAP1.value
  )
  renderer.toneMapping = CustomToneMapping
  renderer.toneMappingExposure = computeHomeExposure(sample)
}
