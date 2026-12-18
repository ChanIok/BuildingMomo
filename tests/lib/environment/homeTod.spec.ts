import { describe, expect, it } from 'vitest'
import { Vector3 } from 'three'
import { colorFromTemperature, sampleHomeTod } from '@/lib/environment/homeTod'
import { homeTodPhases, type HomeTodColor } from '@/lib/environment/homeTodData'
import { computeHomeColorToAP1, computeHomeExposure } from '@/composables/environment/homeOutput'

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

  it('resolves PC EnvironmentReflectionTint at every phase hold without mobile-only multipliers', () => {
    const cases: Array<[string, number, HomeTodColor, boolean]> = [
      ['Sunrise', 3.5 * 60, [0.75, 0.75, 0.75], true],
      ['Morning', 5 * 60, [0.6, 0.533626, 0.471306], true],
      ['Midday', 12 * 60, [1, 1, 1], false],
      ['Dusk', 20.5 * 60, [0.958333, 0.894695, 0.703776], true],
      ['Night', 0, [1, 1, 1], false],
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
      (0.6 + 1) * 0.5,
      (0.533626 + 1) * 0.5,
      (0.471306 + 1) * 0.5,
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
    const sunrise = sampleHomeTod(3.5 * 60)
    expect(sunrise.filmShoulder).toBeCloseTo(0.4, 6)
    expect(sunrise.filmBlackClip).toBeCloseTo(0.001, 6)
    expect(sunrise.whiteTemp).toBeCloseTo(5763.22, 2)
    expectColorCloseTo(sunrise.sceneColorTint, [1.05, 0.927988, 0.825781], 5)
    expect(computeHomeExposure(sunrise)).toBeCloseTo(1.03, 1)

    const morning = sampleHomeTod(5 * 60)
    expect(morning.filmShoulder).toBeCloseTo(0.26, 6)
    expect(morning.filmBlackClip).toBeCloseTo(0.001, 6)
    expect(computeHomeExposure(morning)).toBeCloseTo(1.33, 1)

    const midday = sampleHomeTod(12 * 60)
    expect(midday.filmShoulder).toBeCloseTo(0.58, 6)
    expect(midday.filmBlackClip).toBeCloseTo(0.005, 6)
    expect(computeHomeExposure(midday)).toBeCloseTo(1.013, 2)

    const dusk = sampleHomeTod(20.5 * 60)
    expect(dusk.filmShoulder).toBeCloseTo(0.26, 6)
    expect(dusk.colorContrast).toBeCloseTo(1.05, 6)
    expect(computeHomeExposure(dusk)).toBeCloseTo(1.17, 1)

    const night = sampleHomeTod(0)
    expect(night.filmShoulder).toBeCloseTo(0.4, 6)
    expect(night.filmBlackClip).toBeCloseTo(0.008, 6)
    expect(night.whiteTemp).toBeCloseTo(4800, 6)
    expect(night.colorContrast).toBeCloseTo(1.05, 6)
    expect(night.colorSaturation).toBeCloseTo(1.05, 6)
    expect(computeHomeExposure(night)).toBeCloseTo(1.86, 1)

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
