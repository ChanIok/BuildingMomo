import { Group, Texture } from 'three'
import { createHomeOutputUniforms, fillHomeOutput } from '@/composables/environment/homeOutput'
import { createHomeTodCurveUniforms } from '@/composables/environment/homeTodCurve'
import { sampleHomeTod } from '@/lib/environment/homeTod'
import type { SceneEnvironmentLease } from '@/composables/environment/useRenderEnvironment'

export function captureTime(minute: number): NonNullable<SceneEnvironmentLease['override']> {
  const sample = sampleHomeTod(minute)
  const output = createHomeOutputUniforms()
  fillHomeOutput(output, sample)
  return {
    sample,
    output,
    texture: new Texture(),
    sky: new Group(),
    curve: createHomeTodCurveUniforms(),
    drawWebGl: (draw) => draw(),
  }
}

export function sceneEnvironment(): SceneEnvironmentLease {
  return {
    lightingMode: 'home',
    todMinute: 720,
    roots: [],
    bounds: null,
    clearColor: '#ffffff',
    antiAliasing: 'fxaa',
    localLightingTier: 'off',
    lampMode: 'saved',
    shadows: false,
    shadowDistance: 'far',
    ao: false,
    grassEnabled: true,
    grassDistance: 'off',
    release() {},
  }
}
