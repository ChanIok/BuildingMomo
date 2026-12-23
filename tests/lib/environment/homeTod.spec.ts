import { describe, expect, it } from 'vitest'
import { Vector3, type WebGLRenderer } from 'three'
import {
  HOME_LIGHT_UNIT_SCALE,
  HOME_PAPER_CHAR_INDIRECT_SCALE,
  buildAlignedHomeSkySH,
  computeHomeMeteringAvgLum,
  computeHomePaperCharFillScale,
  computeHomePaperCharSunScale,
  homeEnvironmentSH,
  homeEnvironmentSHSigns,
} from '@/lib/environment/homeEnvironmentData'
import { colorFromTemperature, sampleHomeTod } from '@/lib/environment/homeTod'
import { homeTodPhases, type HomeTodColor } from '@/lib/environment/homeTodData'
import { sampleAtmosphere } from '@/lib/environment/homeAtmosphere'
import {
  computeHomeColorToAP1,
  computeHomeExposure,
  homeOutputUniforms,
  resetHomeDistanceTint,
  updateHomeOutput,
} from '@/composables/environment/homeOutput'

function expectColorCloseTo(actual: HomeTodColor, expected: HomeTodColor, digits = 6) {
  expect(actual[0]).toBeCloseTo(expected[0], digits)
  expect(actual[1]).toBeCloseTo(expected[1], digits)
  expect(actual[2]).toBeCloseTo(expected[2], digits)
}

describe('sampleHomeTod generalReflectionTint', () => {
  it('preserves null serialized EnvironmentReflectionTint on CDO-inherited rows', () => {
    const byName = new Map(homeTodPhases.map((phase) => [phase.name, phase]))
    expect(byName.get('Midday')?.generalReflectionTint).toBeNull()
    expect(byName.get('Night')?.generalReflectionTint).toBeNull()
  })

  it('resolves PC EnvironmentReflectionTint with EnvironmentReflectionTintMobileMultiply at every phase hold', () => {
    const cases: Array<[string, number, HomeTodColor, boolean]> = [
      ['Sunrise', 3.5 * 60, [0.75 * 0.7, 0.75 * 0.5425, 0.75 * 0.49], true],
      ['Morning', 5 * 60, [0.6 * 0.7, 0.533626 * 0.609088, 0.471306 * 0.56], true],
      ['Midday', 12 * 60, [0.3, 0.21, 0.18], false],
      ['Dusk', 20.5 * 60, [0.958333 * 0.3, 0.894695 * 0.255, 0.703776 * 0.24], true],
      ['Night', 0, [1, 0.51, 0.3], false],
    ]

    for (const [phase, minute, expected, known] of cases) {
      const sample = sampleHomeTod(minute)
      expect(sample.phase).toBe(phase)
      expect(sample.generalReflectionKnown).toBe(known)
      expectColorCloseTo(sample.generalReflectionTint, expected)
    }
  })

  it('interpolates generalReflectionTint smoothly across phase transitions', () => {
    const morningToMidday = sampleHomeTod(6.25 * 60)
    expect(morningToMidday.generalReflectionKnown).toBe(false)
    expectColorCloseTo(morningToMidday.generalReflectionTint, [
      (0.6 * 0.7 + 0.3) * 0.5,
      (0.533626 * 0.609088 + 0.21) * 0.5,
      (0.471306 * 0.56 + 0.18) * 0.5,
    ])
  })
})

describe('sampleHomeTod sun temperature, transmittance, free track and PP grading', () => {
  it('computes UE5 MakeFromColorTemperature accurately across warm and cool Kelvin values', () => {
    // UE5 Krystek Planckian locus at 6500K (slightly magenta vs D65 daylight).
    const neutral = colorFromTemperature(6500)
    expectColorCloseTo(neutral, [1.043989, 0.983291, 1.035941], 5)

    const dusk = colorFromTemperature(3650)
    expect(dusk[0]).toBeGreaterThan(1.5)
    expect(dusk[2]).toBeLessThan(0.5)
    expect(dusk[0] / dusk[2]).toBeGreaterThan(3)

    const night = colorFromTemperature(7500)
    expect(night[2]).toBeGreaterThan(night[0])
  })

  it('matches RenderDoc Noon direct sun radiance, golden Dusk R/B, and attenuated Night transmittance', () => {
    const noon = sampleHomeTod(12 * 60)
    const noonIlluminance: HomeTodColor = [
      noon.directSunColor[0] * noon.sunIntensity,
      noon.directSunColor[1] * noon.sunIntensity,
      noon.directSunColor[2] * noon.sunIntensity,
    ]
    expectColorCloseTo(noonIlluminance, [5.68, 4.17, 3.34], 1)

    const dusk = sampleHomeTod(20.5 * 60)
    const duskRB = dusk.directSunColor[0] / dusk.directSunColor[2]
    expect(duskRB).toBeGreaterThan(4.2)
    expect(duskRB).toBeLessThan(4.8)

    const night = sampleHomeTod(0)
    expectColorCloseTo(night.sunTransmittance, [0.227, 0.244, 0.285], 2)
  })

  it('separates Free sky dome sun elevation from Limited directional light elevation', () => {
    const sunrise = sampleHomeTod(3.75 * 60)
    const sunriseFreeDeg = (Math.asin(sunrise.atmosphereSunDirectionWorld[2]) * 180) / Math.PI
    const sunriseLimitedDeg = (Math.asin(sunrise.sunDirectionWorld[2]) * 180) / Math.PI
    expect(sunriseFreeDeg).toBeCloseTo(-1.7, 0)
    expect(sunriseLimitedDeg).toBeGreaterThan(10)

    const morning = sampleHomeTod(5 * 60)
    const morningFreeDeg = (Math.asin(morning.atmosphereSunDirectionWorld[2]) * 180) / Math.PI
    expect(morningFreeDeg).toBeCloseTo(3.0, 0)
  })

  it('exposes per-phase authored post-process grading parameters and ExposureCurve_NikkiHome adaptation', () => {
    const inheritedShadowOffset: HomeTodColor = [0.008613, 0.009553, 0.0115]

    const sunrise = sampleHomeTod(3.5 * 60)
    expect(sunrise.sunIntensityMultiply).toBeCloseTo(5, 6)
    expect(sunrise.lumenSkylightLeaking).toBeCloseTo(0.8, 6)
    expect(sunrise.filmShoulder).toBeCloseTo(0.4, 6)
    expect(sunrise.filmBlackClip).toBeCloseTo(0.001, 6)
    expect(sunrise.whiteTemp).toBeCloseTo(5763.22, 2)
    expectColorCloseTo(sunrise.sceneColorTint, [1.05, 0.927988, 0.825781], 5)
    expectColorCloseTo(sunrise.colorOffsetShadows, [0, 0, 0], 6)
    expect(sunrise.colorSaturationMidtones).toBeCloseTo(1, 6)
    expect(computeHomeExposure(sunrise)).toBeCloseTo(0.953, 2)

    const morning = sampleHomeTod(5 * 60)
    expect(morning.sunIntensityMultiply).toBeCloseTo(5.5, 6)
    expect(morning.lumenSkylightLeaking).toBeCloseTo(0.4, 6)
    expect(morning.filmShoulder).toBeCloseTo(0.26, 6)
    expect(morning.filmBlackClip).toBeCloseTo(0.001, 6)
    expectColorCloseTo(morning.colorOffsetShadows, [0, 0, 0], 6)
    expect(morning.colorSaturationMidtones).toBeCloseTo(1, 6)
    expect(computeHomeExposure(morning)).toBeCloseTo(1.379, 2)

    const midday = sampleHomeTod(12 * 60)
    expect(midday.sunIntensityMultiply).toBeCloseTo(4.2, 6)
    expect(midday.lumenSkylightLeaking).toBeCloseTo(0.6, 6)
    expect(midday.filmShoulder).toBeCloseTo(0.58, 6)
    expect(midday.filmBlackClip).toBeCloseTo(0.005, 6)
    expectColorCloseTo(midday.colorOffsetShadows, inheritedShadowOffset, 6)
    expect(midday.colorSaturationMidtones).toBeCloseTo(0.9785, 6)
    // Native 1:1 UE5 unit scale: Midday exposure matches Live UE5 RenderDoc frame96039 GlobalExposure (~0.661).
    const middayExposure = computeHomeExposure(midday)
    expect(HOME_LIGHT_UNIT_SCALE).toBe(1)
    expect(middayExposure).toBeCloseTo(0.661, 2)
    expect(middayExposure).toBeGreaterThanOrEqual(0.65)
    expect(middayExposure).toBeLessThanOrEqual(0.67)

    // PaperCharacter (GBufferB.a bit7 == 1) clamps CLFS_BaseLightMuti > 1 back to 1.0x while keeping <= 1 at 1.0.
    expect(computeHomePaperCharSunScale(4.2)).toBeCloseTo(1 / 4.2, 6)
    expect(computeHomePaperCharSunScale(7.1)).toBeCloseTo(1 / 7.1, 6)
    expect(computeHomePaperCharSunScale(1)).toBe(1)
    expect(computeHomePaperCharSunScale(0.5)).toBe(1)
    expect(computeHomePaperCharSunScale(0)).toBe(1)
    // LightingChannel 1 character fill light (frame96039 eid 10873): 1.1 at midday, 0.165 at midnight.
    expect(computeHomePaperCharFillScale(1)).toBe(1.1)
    expect(computeHomePaperCharFillScale(0)).toBeCloseTo(0.165, 6)
    expect(computeHomePaperCharFillScale(0.5)).toBeCloseTo(1.1 * 0.575, 6)
    expect(computeHomePaperCharFillScale(2)).toBe(1.1)
    expect(computeHomePaperCharFillScale(-1)).toBeCloseTo(0.165, 6)

    // Horizontal SH9 azimuth rotation preserves +Z zonal bands (L00, L10, L20) identically.
    const alignedNoonSh = buildAlignedHomeSkySH(midday.skyColor, midday.sunDirectionWorld)
    for (const zonalIdx of [0, 2, 6] as const) {
      for (let c = 0; c < 3; c++) {
        expect(alignedNoonSh[zonalIdx]![c]).toBeCloseTo(
          homeEnvironmentSH[zonalIdx][c] * homeEnvironmentSHSigns[zonalIdx] * midday.skyColor[c]!,
          8
        )
      }
    }
    // Environment metering uses unclamped CLFS_BaseLightMuti (> 1 increases avgLum).
    expect(computeHomeMeteringAvgLum(midday)).toBeGreaterThan(
      computeHomeMeteringAvgLum({ ...midday, sunIntensityMultiply: 1 })
    )

    const dusk = sampleHomeTod(20.5 * 60)
    expect(dusk.sunIntensityMultiply).toBeCloseTo(7.1, 6)
    expect(dusk.lumenSkylightLeaking).toBeCloseTo(0.7, 6)
    expect(dusk.filmShoulder).toBeCloseTo(0.26, 6)
    expect(dusk.colorContrast).toBeCloseTo(1.05, 6)
    expectColorCloseTo(dusk.colorOffsetShadows, inheritedShadowOffset, 6)
    expect(dusk.colorSaturationMidtones).toBeCloseTo(0.9785, 6)
    expect(computeHomeExposure(dusk)).toBeCloseTo(0.917, 2)

    const night2130 = sampleHomeTod(21.5 * 60)
    const night = sampleHomeTod(0)
    expect(night.sunIntensityMultiply).toBeCloseTo(3.1, 6)
    expect(night.lumenSkylightLeaking).toBeCloseTo(0.5, 6)
    expect(night.filmShoulder).toBeCloseTo(0.4, 6)
    expect(night.filmBlackClip).toBeCloseTo(0.008, 6)
    expect(night.whiteTemp).toBeCloseTo(4800, 6)
    expect(night.colorContrast).toBeCloseTo(1.05, 6)
    expect(night.colorSaturation).toBeCloseTo(1.05, 6)
    expectColorCloseTo(night.colorOffsetShadows, inheritedShadowOffset, 6)
    expect(night.colorSaturationMidtones).toBeCloseTo(0.9785, 6)
    expect(computeHomeExposure(night2130)).toBeCloseTo(2.147, 2)
    const midnightExposure = computeHomeExposure(night)
    expect(midnightExposure).toBeGreaterThanOrEqual(1.85)
    expect(midnightExposure).toBeLessThanOrEqual(2.05)

    // Verify ColorCorrectAll, DistanceTint, emissive and PaperCharacter uniforms update and reset cleanly.
    const fakeRenderer = { toneMapping: 0, toneMappingExposure: 1 } as unknown as WebGLRenderer
    updateHomeOutput(fakeRenderer, night)
    const uniforms = homeOutputUniforms(fakeRenderer)
    expect(uniforms.editorEmissiveScale.value).toBe(1)
    expect(uniforms.editorPaperCharSunScale.value).toBeCloseTo(1 / 3.1, 6)
    expect(uniforms.editorPaperCharIndirectScale.value).toBe(HOME_PAPER_CHAR_INDIRECT_SCALE)
    expect(uniforms.editorPaperCharFillScale.value).toBeCloseTo(0.165, 6)
    expectColorCloseTo(
      uniforms.editorHomeShadowOffset.value.toArray() as HomeTodColor,
      inheritedShadowOffset,
      6
    )
    expect(uniforms.editorHomeMidtoneSaturation.value).toBeCloseTo(0.9785, 6)
    expect(uniforms.editorDistanceMidColor.value.toArray()).toEqual([1, 1, 1, 1])
    expect(uniforms.editorDistanceMidParams.value.toArray()).toEqual([10000, 20000])
    expect(uniforms.editorDistanceFarColor.value.toArray()).toEqual([
      0.640625, 0.640625, 0.640625, 1,
    ])
    expect(uniforms.editorDistanceFarParams.value.toArray()).toEqual([0, 8000])

    updateHomeOutput(fakeRenderer, midday)
    expect(uniforms.editorPaperCharFillScale.value).toBe(1.1)
    expectColorCloseTo(
      uniforms.editorHomeShadowOffset.value.toArray() as HomeTodColor,
      inheritedShadowOffset,
      6
    )
    expect(uniforms.editorHomeMidtoneSaturation.value).toBeCloseTo(0.9785, 6)
    expect(uniforms.editorDistanceMidColor.value.toArray()).toEqual([1.5, 1.5, 1.5, 1])
    expect(uniforms.editorDistanceMidParams.value.toArray()).toEqual([2000, 20000])
    expect(uniforms.editorDistanceFarColor.value.toArray()).toEqual([0.8, 0.8, 0.8, 1])
    expect(uniforms.editorDistanceFarParams.value.toArray()).toEqual([7000, 7000])

    updateHomeOutput(fakeRenderer, dusk)
    expect(uniforms.editorDistanceMidColor.value.toArray()).toEqual([1, 0.933333, 0.9, 1])
    expect(uniforms.editorDistanceMidParams.value.toArray()).toEqual([1100, 2000])
    expect(uniforms.editorDistanceFarColor.value.toArray()).toEqual([
      0.640625, 0.640625, 0.640625, 1,
    ])
    expect(uniforms.editorDistanceFarParams.value.x).toBe(0)
    expect(uniforms.editorDistanceFarParams.value.y).toBeCloseTo(163210.61, 2)

    updateHomeOutput(fakeRenderer, sunrise)
    expectColorCloseTo(
      uniforms.editorHomeShadowOffset.value.toArray() as HomeTodColor,
      [0, 0, 0],
      6
    )
    expect(uniforms.editorHomeMidtoneSaturation.value).toBeCloseTo(1, 6)
    expect(uniforms.editorDistanceFarColor.value.toArray()).toEqual([2, 0.96697, 0.847369, 1])
    expect(uniforms.editorDistanceFarParams.value.toArray()).toEqual([0, 8000])

    resetHomeDistanceTint(fakeRenderer)
    expect(uniforms.editorEmissiveScale.value).toBe(1)
    expect(uniforms.editorPaperCharSunScale.value).toBe(1)
    expect(uniforms.editorPaperCharIndirectScale.value).toBe(1)
    expect(uniforms.editorPaperCharFillScale.value).toBe(0)
    expect(uniforms.editorDistanceMidColor.value.toArray()).toEqual([1, 1, 1, 1])
    expect(uniforms.editorDistanceMidParams.value.toArray()).toEqual([0, 8000])
    expect(uniforms.editorDistanceFarColor.value.toArray()).toEqual([1, 1, 1, 1])
    expect(uniforms.editorDistanceFarParams.value.toArray()).toEqual([0, 8000])

    // Transition midpoint linearly interpolates CLFS, Lumen and DistanceTint parameters.
    const morningToMidday = sampleHomeTod(6.25 * 60)
    expect(morningToMidday.sunIntensityMultiply).toBeCloseTo((5.5 + 4.2) * 0.5, 6)
    expect(morningToMidday.lumenSkylightLeaking).toBeCloseTo((0.4 + 0.6) * 0.5, 6)
    expect(morningToMidday.distanceMidColor).toEqual([1.25, 1.25, 1.25, 1])
    expect(morningToMidday.distanceMidOffset).toBeCloseTo(6000, 6)
    expect(morningToMidday.distanceFarOffset).toBeCloseTo(3500, 6)
    expect(morningToMidday.distanceFarHardness).toBeCloseTo(7500, 6)

    // Multi-scattering lifts midnight atmosphere smoothly above 21:30.
    const sky2130 = sampleAtmosphere(
      night2130.atmosphere,
      0.15,
      Math.PI * 0.75,
      night2130.atmosphereSunDirectionWorld[2]
    )
    const sky0000 = sampleAtmosphere(
      night.atmosphere,
      0.15,
      Math.PI * 0.75,
      night.atmosphereSunDirectionWorld[2]
    )
    expect(sky0000[2]).toBeGreaterThan(sky2130[2] * 1.5)

    // Night 4800K Bradford WhiteBalance cools neutral white (raises blue, lowers red).
    const middayWhite = new Vector3(1, 1, 1).applyMatrix3(
      computeHomeColorToAP1(midday.whiteTemp, midday.sceneColorTint)
    )
    const nightWhite = new Vector3(1, 1, 1).applyMatrix3(
      computeHomeColorToAP1(night.whiteTemp, night.sceneColorTint)
    )
    expect(nightWhite.z / nightWhite.x).toBeGreaterThan((middayWhite.z / middayWhite.x) * 1.4)
  })
})
