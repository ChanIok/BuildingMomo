import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, reactive, ref, shallowRef, watch, type EffectScope } from 'vue'
import { OrthographicCamera, PerspectiveCamera, Vector3, type Camera } from 'three'
import {
  readBoundOrbitPose,
  resolveBoundOrbitControls,
  translateBoundOrbitPose,
  writeBoundOrbitPose,
  type OrbitControlsLike,
} from '@/lib/viewport/orbitRuntimePose'
import { useEditorStore } from '@/stores/editorStore'
import { useThreeCamera } from '@/composables/viewport/useThreeCamera'
import { useUIStore } from '@/stores/uiStore'

let lastRafCallback: ((args: { delta: number; timestamp: number }) => void) | null = null

vi.mock('@/composables/app/useI18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('@vueuse/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@vueuse/core')>()
  return {
    ...actual,
    useRafFn: (cb: (args: { delta: number; timestamp: number }) => void) => {
      lastRafCallback = cb
      return { pause: vi.fn(), resume: vi.fn(), isActive: ref(false) }
    },
  }
})

class MockOrbitControls implements OrbitControlsLike {
  object: Camera
  target = new Vector3()
  updateCount = 0
  private listeners = new Map<string, Set<() => void>>()

  constructor(camera: Camera) {
    this.object = camera
  }

  addEventListener(type: string, listener: () => void) {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  dispatchEvent(type: string) {
    for (const listener of this.listeners.get(type) ?? []) listener()
  }

  update() {
    this.updateCount++
    this.dispatchEvent('change')
  }
}

describe('orbitRuntimePose camera binding guard', () => {
  it('rejects stale controls bound to a different camera across Perspective <-> Ortho switches', () => {
    const orthoCam = new OrthographicCamera(-500, 500, 500, -500, 10, 10000)
    orthoCam.position.set(0, 0, 2000)
    orthoCam.zoom = 1.5

    const perspCam = new PerspectiveCamera(50, 16 / 9, 10, 10000)
    perspCam.position.set(100, -200, 300)

    const staleOrthoControls = new MockOrbitControls(orthoCam)
    staleOrthoControls.target.set(10, 20, 0)

    // Active camera switched to perspCam, but OrbitControls is still bound to orthoCam.
    expect(resolveBoundOrbitControls(staleOrthoControls, perspCam)).toBeNull()
    expect(readBoundOrbitPose(staleOrthoControls, perspCam, false)).toBeNull()
    expect(
      writeBoundOrbitPose(staleOrthoControls, perspCam, {
        position: [500, 600, 700],
        target: [1, 2, 3],
        up: [0, 0, 1],
      })
    ).toBeNull()
    expect(translateBoundOrbitPose(staleOrthoControls, perspCam, [50, 60, 70])).toBeNull()

    // Outgoing ortho camera and controls must remain completely untouched.
    expect(orthoCam.position.toArray()).toEqual([0, 0, 2000])
    expect(staleOrthoControls.target.toArray()).toEqual([10, 20, 0])
    expect(staleOrthoControls.updateCount).toBe(0)

    // Once new OrbitControls mounts for perspCam (even behind reactive proxy), read/write/translate work.
    const perspControls = new MockOrbitControls(perspCam)
    const proxiedCam = reactive(perspCam) as unknown as Camera
    expect(resolveBoundOrbitControls(perspControls, proxiedCam)?.camera).toBe(perspCam)

    const written = writeBoundOrbitPose(perspControls, proxiedCam, {
      position: [500, -600, 700],
      target: [10, -20, 30],
      up: [0, 0, 1],
      zoom: 1,
    })
    expect(written).toBe(perspCam)
    expect(perspCam.position.toArray()).toEqual([500, -600, 700])
    expect(perspControls.target.toArray()).toEqual([10, -20, 30])
    expect(perspControls.updateCount).toBe(1)

    expect(readBoundOrbitPose(perspControls, proxiedCam, false)).toEqual({
      position: [500, -600, 700],
      target: [10, -20, 30],
      zoom: 1,
    })
    expect(readBoundOrbitPose(perspControls, proxiedCam, true)).toBeNull()

    expect(translateBoundOrbitPose(perspControls, proxiedCam, [5, -10, 15])).toBe(perspCam)
    expect(perspCam.position.toArray()).toEqual([505, -610, 715])
    expect(perspControls.target.toArray()).toEqual([15, -30, 45])
  })
})

describe('Perspective -> Top -> Perspective OrbitControls remount & smoother rebinding', () => {
  let pinia: ReturnType<typeof createPinia>
  const scopes: EffectScope[] = []

  beforeEach(() => {
    lastRafCallback = null
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() })
    pinia = createPinia()
    setActivePinia(pinia)
  })

  afterEach(() => {
    for (const scope of scopes.splice(0)) scope.stop()
    disposePinia(pinia)
    vi.unstubAllGlobals()
  })

  it('retains pending runtime pose until new camera controls bind, then re-enables smoother events', async () => {
    const editor = useEditorStore()
    const ui = useUIStore()
    editor.createScheme('Orbit Rebind')

    const perspCam1 = new PerspectiveCamera(50, 1.6, 10, 10000)
    const orthoCam = new OrthographicCamera(-500, 500, 500, -500, 10, 10000)
    const perspCam2 = new PerspectiveCamera(50, 1.6, 10, 10000)

    const activeCamera = shallowRef<Camera | null>(perspCam1)
    const activeControls = shallowRef<MockOrbitControls | null>(null)
    let isWriting = false
    let smoothOrbitReady = false
    let orbitSmoothingPending = false
    const smoothOrbitPos = new Vector3()
    const smoothOrbitTarget = new Vector3()
    const syncFar = vi.fn()
    const invalidate = vi.fn()
    const startEvents = vi.fn()
    const changeEvents = vi.fn()

    function mountControlsFor(cam: Camera) {
      // Mirrors <OrbitControls :key="activeCameraRef.uuid" :camera="activeCameraRef"> fresh mount.
      const ctrl = new MockOrbitControls(cam)
      ctrl.addEventListener('start', () => startEvents())
      ctrl.addEventListener('change', () => {
        if (isWriting) return
        changeEvents()
        orbitSmoothingPending = true
      })
      activeControls.value = ctrl
      return ctrl
    }

    const writeOrbitRuntimePose = (pose: {
      position: [number, number, number]
      target: [number, number, number]
      up: [number, number, number]
      zoom?: number
    }): boolean => {
      const bound = resolveBoundOrbitControls(activeControls.value, activeCamera.value)
      if (!bound) return false
      isWriting = true
      try {
        const cam = writeBoundOrbitPose(bound.controls, bound.camera, pose)
        if (!cam) return false
        smoothOrbitPos.copy(cam.position)
        smoothOrbitTarget.copy(bound.controls.target!)
        smoothOrbitReady = true
        orbitSmoothingPending = false
        syncFar(cam)
        invalidate()
        return true
      } finally {
        isWriting = false
      }
    }

    const scope = effectScope()
    scopes.push(scope)
    const camApi = scope.run(() => {
      const api = useThreeCamera(
        {},
        {
          readOrbitRuntimePose: () =>
            readBoundOrbitPose(activeControls.value, activeCamera.value, isWriting),
          writeOrbitRuntimePose,
          translateOrbitRuntimePose: (delta) =>
            translateBoundOrbitPose(activeControls.value, activeCamera.value, delta) !== null,
        }
      )

      watch(
        () => [activeControls.value, activeCamera.value] as const,
        ([controls, cam]) => {
          const bound = resolveBoundOrbitControls(controls, cam)
          if (!bound) return
          writeOrbitRuntimePose({
            position: api.cameraPosition.value,
            target: api.cameraLookAt.value,
            up: api.cameraUp.value,
            zoom: api.cameraZoom.value,
          })
        },
        { flush: 'post' }
      )

      return api
    })!

    // 1. Start in Perspective with bound controls.
    mountControlsFor(perspCam1)
    camApi.switchToViewPreset('perspective')
    await nextTick()
    lastRafCallback?.({ delta: 16, timestamp: 16 })
    expect(ui.currentViewPreset).toBe('perspective')
    expect(smoothOrbitReady).toBe(true)

    // 2. Switch Perspective -> Top (Ortho).
    camApi.switchToViewPreset('top')
    activeCamera.value = orthoCam
    mountControlsFor(orthoCam)
    await nextTick()
    lastRafCallback?.({ delta: 16, timestamp: 32 })
    expect(ui.currentViewPreset).toBe('top')
    const orthoPosSnapshot = orthoCam.position.toArray()

    // 3. Switch Top -> Perspective: simulate rAF firing BEFORE new Perspective OrbitControls mounts!
    camApi.switchToViewPreset('perspective')
    activeCamera.value = perspCam2
    smoothOrbitReady = false
    syncFar.mockClear()
    invalidate.mockClear()
    // Controls is STILL bound to orthoCam during this transition tick!
    lastRafCallback?.({ delta: 16, timestamp: 48 })
    // Outgoing orthoCam must NOT have been overwritten, and perspCam2 waits for its bound controls.
    expect(orthoCam.position.toArray()).toEqual(orthoPosSnapshot)
    expect(smoothOrbitReady).toBe(false)

    // 4. New <OrbitControls :key="perspCam2.uuid"> mounts for perspCam2 -> persistent watch syncs!
    const perspControls2 = mountControlsFor(perspCam2)
    await nextTick()
    expect(smoothOrbitReady).toBe(true)
    expect(perspCam2.position.toArray()).toEqual(camApi.cameraPosition.value)
    expect(perspControls2.target.toArray()).toEqual(camApi.cameraLookAt.value)
    expect(syncFar).toHaveBeenCalledWith(perspCam2)
    expect(invalidate).toHaveBeenCalled()
    expect(orbitSmoothingPending).toBe(false)

    // 5. Rotating camera after returning to Perspective fires fresh start/change events and activates smoother!
    startEvents.mockClear()
    changeEvents.mockClear()
    perspControls2.dispatchEvent('start')
    perspControls2.dispatchEvent('change')
    expect(startEvents).toHaveBeenCalledTimes(1)
    expect(changeEvents).toHaveBeenCalledTimes(1)
    expect(orbitSmoothingPending).toBe(true)
  })
})
