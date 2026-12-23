import {
  CustomToneMapping,
  Matrix3,
  ShaderChunk,
  Vector2,
  Vector3,
  Vector4,
  type WebGLRenderer,
} from 'three'
import {
  HOME_LIGHT_UNIT_SCALE,
  HOME_PAPER_CHAR_INDIRECT_SCALE,
  computeHomeMeteringAvgLum,
  computeHomePaperCharFillScale,
  computeHomePaperCharSunScale,
} from '@/lib/environment/homeEnvironmentData'
import { homeExposureBiasCurve, type HomeTodColor } from '@/lib/environment/homeTodData'
import { sampleCurve, type HomeTodSample } from '@/lib/environment/homeTod'

const states = new WeakMap<WebGLRenderer, ReturnType<typeof createHomeOutputUniforms>>()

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
  const avgLum = computeHomeMeteringAvgLum(sample)
  // r.DefaultFeature.AutoExposure.ExtendDefaultLuminanceRange = False => LuminanceMax = 1.
  const ev100 = Math.log2(avgLum / 0.18)
  const curveBias = sampleCurve(homeExposureBiasCurve, ev100)
  const clampedWhitePoint = Math.min(
    sample.exposureMax,
    Math.max(sample.exposureMin, avgLum / 0.18)
  )
  return (2 ** (sample.exposureBias + curveBias) / clampedWhitePoint) * HOME_LIGHT_UNIT_SCALE
}

export function createHomeOutputUniforms() {
  return {
    editorEmissiveScale: { value: 1 },
    editorPaperCharSunScale: { value: 1 },
    editorPaperCharIndirectScale: { value: 1 },
    editorPaperCharFillScale: { value: 0 },
    editorHomeFilm: { value: new Vector4(0.82, 0.5, 0.58, 0.005) },
    editorHomeGamma: { value: new Vector3(1, 0.9925, 0.985) },
    editorHomeGrading: { value: new Vector2(1, 1) },
    editorHomeShadowOffset: { value: new Vector3(0, 0, 0) },
    editorHomeMidtoneSaturation: { value: 1 },
    editorHomeColorToAP1: { value: SRGB_TO_AP1.clone() },
    editorDistanceMidColor: { value: new Vector4(1, 1, 1, 1) },
    editorDistanceMidParams: { value: new Vector2(0, 8000) },
    editorDistanceFarColor: { value: new Vector4(1, 1, 1, 1) },
    editorDistanceFarParams: { value: new Vector2(0, 8000) },
  }
}

export function homeOutputUniforms(renderer: WebGLRenderer) {
  let state = states.get(renderer)
  if (!state) {
    state = createHomeOutputUniforms()
    states.set(renderer, state)
  }
  return state
}

// The captured CombineLUTS pass uses the source film curve in AP1, not Cineon.
// Keeps analytic WhiteBalance, ColorCorrectAll (global + shadow offset + midtone
// saturation), toe/straight/shoulder and pre/post desaturation.
const filmShader = /* glsl */ `
uniform vec4 editorHomeFilm;
uniform vec3 editorHomeGamma;
uniform vec2 editorHomeGrading;
uniform vec3 editorHomeShadowOffset;
uniform float editorHomeMidtoneSaturation;
uniform mat3 editorHomeColorToAP1;

vec3 CustomToneMapping( vec3 color ) {
  bool bound = editorHomeFilm.x > 0.0;
  vec4 film = bound ? editorHomeFilm : vec4(.82, .5, .58, .005);
  vec3 gamma = bound && editorHomeGamma.x > 0.0 ? editorHomeGamma : vec3(1., .9925, .985);
  vec2 grading = bound && editorHomeGrading.x > 0.0 ? editorHomeGrading : vec2(1., 1.);
  vec3 shadowOffset = bound ? editorHomeShadowOffset : vec3(0.);
  float midtoneSat = bound && editorHomeMidtoneSaturation > 0.0 ? editorHomeMidtoneSaturation : 1.;
  const mat3 toAP1 = mat3(
    .6130974, .0701937, .0206156,
    .3395231, .9163539, .1095698,
    .0473795, .0134524, .8698146
  );
  // UE5 PostProcessCombineLUTs.usf Wide_2_AP1 * AP1_2_sRGB (ExpandGamut = 1.0).
  const mat3 expandAP1 = mat3(
    1.3704124, -.0834335, -.0257934,
    -.3292921, 1.0970926, -.0986258,
    -.0636831, -.0108614, 1.2036949
  );
  // UE5 PostProcessCombineLUTs.usf BlueCorrection = 0.6 in AP1 (lerp(I, AP0_2_AP1 * BlueCorrect * AP1_2_AP0, 0.6)).
  const mat3 blueCorrectAP1 = mat3(
    .9631836, 0., 0.,
    0., .8984765, 0.,
    .0368164, .1015235, 1.
  );
  const mat3 blueCorrectInvAP1 = mat3(
    1.0392249, -.0000002, 0.,
    .0000009, 1.1221981, 0.,
    -.0392226, -.1222006, .9999998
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
  float lumaExpand = dot(color, luma);
  if (lumaExpand > 1e-6) {
    vec3 chroma = color / lumaExpand - vec3(1.);
    float expandAmount = (1. - exp2(-4. * dot(chroma, chroma))) * (1. - exp2(-4. * lumaExpand * lumaExpand));
    color = max(mix(color, expandAP1 * color, expandAmount), vec3(0.));
  }

  // UE5 PostProcessCombineLUTs.usf ColorCorrectAll (ColorCorrectionShadowsMax = 0.09).
  float lumaIn = dot(color, luma);
  float wShadow = 1. - smoothstep(0., .09, lumaIn);
  float wHighlight = smoothstep(.5, 1., lumaIn);
  float wMidtone = 1. - wShadow - wHighlight;
  vec3 baseCC = max(mix(vec3(lumaIn), color, grading.x), vec3(0.));
  baseCC = pow(max(baseCC, vec3(1e-7)) * (1. / .18), vec3(grading.y)) * .18;
  baseCC = pow(max(baseCC, vec3(1e-7)), 1. / gamma);
  vec3 midCC = max(mix(vec3(lumaIn), color, grading.x * midtoneSat), vec3(0.));
  midCC = pow(max(midCC, vec3(1e-7)) * (1. / .18), vec3(grading.y)) * .18;
  midCC = pow(max(midCC, vec3(1e-7)), 1. / gamma);
  color = max((baseCC + shadowOffset) * wShadow + midCC * wMidtone + baseCC * wHighlight, vec3(0.));
  color = max(blueCorrectAP1 * color, vec3(0.));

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
  color = blueCorrectInvAP1 * color;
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
  fillHomeOutput(homeOutputUniforms(renderer), sample)
  renderer.toneMapping = CustomToneMapping
  renderer.toneMappingExposure = computeHomeExposure(sample)
}

export function fillHomeOutput(
  uniforms: ReturnType<typeof createHomeOutputUniforms>,
  sample: HomeTodSample
) {
  const dayWeight = Math.max(0, Math.min(1, 0.5 + 0.5 * sample.swapLightFactor))
  uniforms.editorEmissiveScale.value = 1 / HOME_LIGHT_UNIT_SCALE
  uniforms.editorPaperCharSunScale.value = computeHomePaperCharSunScale(sample.sunIntensityMultiply)
  uniforms.editorPaperCharIndirectScale.value = HOME_PAPER_CHAR_INDIRECT_SCALE
  uniforms.editorPaperCharFillScale.value = computeHomePaperCharFillScale(dayWeight)
  uniforms.editorHomeFilm.value.set(
    sample.filmSlope,
    sample.filmToe,
    sample.filmShoulder,
    sample.filmBlackClip
  )
  uniforms.editorHomeGamma.value.fromArray(sample.colorGamma)
  uniforms.editorHomeGrading.value.set(sample.colorSaturation, sample.colorContrast)
  uniforms.editorHomeShadowOffset.value.fromArray(sample.colorOffsetShadows)
  uniforms.editorHomeMidtoneSaturation.value = sample.colorSaturationMidtones
  computeHomeColorToAP1(
    sample.whiteTemp,
    sample.sceneColorTint,
    uniforms.editorHomeColorToAP1.value
  )
  uniforms.editorDistanceMidColor.value.set(...sample.distanceMidColor)
  uniforms.editorDistanceMidParams.value.set(sample.distanceMidOffset, sample.distanceMidHardness)
  uniforms.editorDistanceFarColor.value.set(...sample.distanceFarColor)
  uniforms.editorDistanceFarParams.value.set(sample.distanceFarOffset, sample.distanceFarHardness)
}

export function resetHomeDistanceTint(renderer: WebGLRenderer) {
  const uniforms = homeOutputUniforms(renderer)
  uniforms.editorEmissiveScale.value = 1
  uniforms.editorPaperCharSunScale.value = 1
  uniforms.editorPaperCharIndirectScale.value = 1
  uniforms.editorPaperCharFillScale.value = 0
  uniforms.editorDistanceMidColor.value.set(1, 1, 1, 1)
  uniforms.editorDistanceMidParams.value.set(0, 8000)
  uniforms.editorDistanceFarColor.value.set(1, 1, 1, 1)
  uniforms.editorDistanceFarParams.value.set(0, 8000)
}
