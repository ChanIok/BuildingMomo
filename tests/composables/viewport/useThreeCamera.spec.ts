import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { effectScope, nextTick, ref, type EffectScope } from 'vue'
import { Box3, Vector3 } from 'three'
import { useEditorStore } from '@/stores/editorStore'
import { useCameraInputConfig } from '@/composables/viewport/useCameraInputConfig'
import { useInputStore } from '@/stores/inputStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useTabStore } from '@/stores/tabStore'
import { useUIStore } from '@/stores/uiStore'
import { useThreeCamera, type CameraControllerDeps } from '@/composables/viewport/useThreeCamera'
import { useThreePointerRouter } from '@/composables/viewport/useThreePointerRouter'
import { makeAppItem } from '../../fixtures/item'

let lastRafCallback: ((args: { delta: number; timestamp: number }) => void) | null = null
const rafPauseSpy = vi.fn()
const rafResumeSpy = vi.fn()

vi.mock('@/composables/app/useI18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
vi.mock('@vueuse/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@vueuse/core')>()
  return {
    ...actual,
    useRafFn: (cb: (args: { delta: number; timestamp: number }) => void) => {
      lastRafCallback = cb
      return { pause: rafPauseSpy, resume: rafResumeSpy, isActive: ref(false) }
    },
  }
})
vi.mock('@/lib/viewport/spatialBounds', () => ({
  getItemsWorldBoundsMetrics: (items: Array<{ x: number; y: number; z: number }>) => {
    if (items.length === 0) return null
    const first = items[0]!
    // 数据坐标 Y 在世界空间取反
    const center = new Vector3(first.x, -first.y, first.z)
    const size = new Vector3(400, 400, 200)
    return {
      box: new Box3().setFromCenterAndSize(center, size),
      center,
      size,
      maxDim: 400,
    }
  },
}))

let pinia: ReturnType<typeof createPinia>
const scopes: EffectScope[] = []

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() })
  pinia = createPinia()
  setActivePinia(pinia)
})

afterEach(() => {
  for (const scope of scopes.splice(0)) scope.stop()
  disposePinia(pinia)
  vi.unstubAllGlobals()
})

function mountCamera(deps?: CameraControllerDeps) {
  const scope = effectScope()
  scopes.push(scope)
  const camera = scope.run(() => useThreeCamera({}, deps))
  if (!camera) throw new Error('useThreeCamera failed to initialize')
  return camera
}

describe('useThreeCamera scheme view preset inheritance', () => {
  it('defaults the first new scheme in a session to top view', () => {
    const editor = useEditorStore()
    const ui = useUIStore()

    editor.createScheme('First')
    mountCamera()

    expect(ui.currentViewPreset).toBe('top')
  })

  it('follows the previous scheme preset and perspective flight mode for newly imported schemes', async () => {
    const editor = useEditorStore()
    const settings = useSettingsStore()
    const ui = useUIStore()
    settings.settings.perspectiveControlMode = 'flight'

    const firstId = editor.createScheme('Scheme A')
    const firstScheme = editor.schemes.find((s) => s.id === firstId)!
    firstScheme.items.value = [makeAppItem({ x: 100, y: 200, z: 0 })]

    const camera = mountCamera()
    expect(ui.currentViewPreset).toBe('top')

    camera.switchToViewPreset('perspective')
    await nextTick()
    expect(ui.currentViewPreset).toBe('perspective')
    expect(camera.controlMode.value).toBe('flight')

    // 导入新的有物品方案（无 viewState）：跟随透视视图并适配新方案中心
    await editor.importJSONAsScheme(
      JSON.stringify({
        PlaceInfo: [
          {
            ItemID: 1001,
            InstanceID: 1000,
            Location: { X: 2500, Y: -1500, Z: 300 },
            Rotation: { Roll: 0, Pitch: 0, Yaw: 0 },
            GroupID: 0,
          },
        ],
      }),
      'Scheme B.json'
    )
    await nextTick()

    expect(ui.currentViewPreset).toBe('perspective')
    expect(camera.controlMode.value).toBe('flight')
    expect(camera.cameraLookAt.value).toEqual([2500, 1500, 300])

    // 新建空白方案（无 viewState）：同样跟随透视视图
    editor.createScheme('Empty C')
    await nextTick()

    expect(ui.currentViewPreset).toBe('perspective')
    expect(camera.controlMode.value).toBe('flight')
  })

  it('restores saved viewState when switching to an existing scheme and follows it for subsequent new schemes', async () => {
    const editor = useEditorStore()
    const tabStore = useTabStore()
    const ui = useUIStore()

    const firstId = editor.createScheme('Scheme A')
    const firstScheme = editor.schemes.find((s) => s.id === firstId)!
    firstScheme.viewState.value = {
      position: [0, 0, 5000],
      target: [0, 0, 0],
      preset: 'front',
      zoom: 1.5,
    }

    const camera = mountCamera()
    expect(ui.currentViewPreset).toBe('front')

    // 切换到新方案 B 并切到透视视图（方案 A 的 viewState 保留为 front）
    editor.createScheme('Scheme B')
    await nextTick()
    camera.switchToViewPreset('perspective')
    await nextTick()
    expect(ui.currentViewPreset).toBe('perspective')

    // 切回已保存为 front 的方案 A
    tabStore.openSchemeTab(firstId, 'Scheme A')
    await nextTick()
    expect(ui.currentViewPreset).toBe('front')

    // 再新建或导入无 viewState 的方案 C：跟随当前的 front
    editor.createScheme('Scheme C')
    await nextTick()
    expect(ui.currentViewPreset).toBe('front')
    expect(camera.controlMode.value).toBe('orbit')
  })
})

it('keeps orthographic pan separate from remapped flight elevation and acceleration', async () => {
  const input = useInputStore()
  useSettingsStore().settings.perspectiveControlMode = 'flight'
  useEditorStore().createScheme('movement')
  const camera = mountCamera()
  const config = useCameraInputConfig()
  input.apply({ ...input.bindings, 'camera.up': 'E', 'edit.duplicate': '' })
  input.press({ key: ' ', code: 'Space' } as KeyboardEvent)
  expect(config.shouldDisableSelection.value).toBe(true)
  camera.switchToViewPreset('perspective')
  await nextTick()
  camera.handleNavPointerDown({ button: 0 } as PointerEvent)
  expect(camera.isNavKeyPressed.value).toBe(false)
  input.press({ key: 'E', shiftKey: true } as KeyboardEvent)
  expect(camera.isNavKeyPressed.value).toBe(true)
  input.release({ key: 'e' } as KeyboardEvent)
  expect(camera.isNavKeyPressed.value).toBe(false)
  input.press({ key: 'e', ctrlKey: true } as KeyboardEvent)
  input.release({ key: 'Control' } as KeyboardEvent)
  expect(camera.isNavKeyPressed.value).toBe(false)
})

describe('middle-mouse camera rotation smoothness & pointer routing', () => {
  it('defers reactive Vue/Pinia sync during middle-mouse orbit drag and commits on pointerup', async () => {
    const editor = useEditorStore()
    const settings = useSettingsStore()
    settings.settings.perspectiveControlMode = 'orbit'
    const schemeId = editor.createScheme('Orbit Drag')
    const scheme = editor.schemes.find((s) => s.id === schemeId)!

    let runtimePose = {
      position: [1200, -1800, 900] as [number, number, number],
      target: [100, 200, 50] as [number, number, number],
      zoom: 1,
    }
    const camera = mountCamera({
      readOrbitRuntimePose: () => runtimePose,
      writeOrbitRuntimePose: (pose) => {
        runtimePose = {
          position: [...pose.position],
          target: [...pose.target],
          zoom: pose.zoom ?? 1,
        }
        return true
      },
    })

    camera.switchToViewPreset('perspective')
    await nextTick()
    const initialPos = [...camera.cameraPosition.value]

    camera.handleNavPointerDown({ button: 1, clientX: 400, clientY: 300 } as PointerEvent)
    expect(camera.isCameraMoving.value).toBe(true)

    // OrbitControls mutates runtime camera mid-drag; RAF must NOT trigger reactive snap-back
    runtimePose = {
      position: [2400, -600, 1400],
      target: [150, 250, 60],
      zoom: 1,
    }
    lastRafCallback?.({ delta: 16, timestamp: 16 })
    await nextTick()
    expect(camera.cameraPosition.value).toEqual(initialPos)

    // Releasing middle mouse commits the final runtime pose once
    camera.handleNavPointerUp({ button: 1 } as PointerEvent)
    await nextTick()
    expect(camera.isCameraMoving.value).toBe(false)
    expect(camera.cameraPosition.value).toEqual([2400, -600, 1400])
    expect(camera.cameraLookAt.value).toEqual([150, 250, 60])
    expect(scheme.viewState.value?.position).toEqual([2400, -600, 1400])
  })

  it('translates imperatively along live downward orbit direction during middle-mouse + WASD without resetting smoothing or mutating Vue state mid-move', async () => {
    const editor = useEditorStore()
    const input = useInputStore()
    const settings = useSettingsStore()
    settings.settings.perspectiveControlMode = 'orbit'
    settings.settings.cameraBaseSpeed = 1000
    const schemeId = editor.createScheme('Orbit + WASD')
    const scheme = editor.schemes.find((s) => s.id === schemeId)!

    let runtimePose = {
      position: [0, -2000, 1200] as [number, number, number],
      target: [0, 0, 0] as [number, number, number],
      zoom: 1,
    }
    const writeOrbitSpy = vi.fn(
      (pose: {
        position: [number, number, number]
        target: [number, number, number]
        zoom?: number
      }) => {
        runtimePose = {
          position: [...pose.position],
          target: [...pose.target],
          zoom: pose.zoom ?? 1,
        }
        return true
      }
    )
    const translateDeltas: Array<[number, number, number]> = []
    const camera = mountCamera({
      readOrbitRuntimePose: () => runtimePose,
      writeOrbitRuntimePose: writeOrbitSpy,
      translateOrbitRuntimePose: (delta) => {
        translateDeltas.push([...delta])
        runtimePose = {
          ...runtimePose,
          position: [
            runtimePose.position[0] + delta[0],
            runtimePose.position[1] + delta[1],
            runtimePose.position[2] + delta[2],
          ],
          target: [
            runtimePose.target[0] + delta[0],
            runtimePose.target[1] + delta[1],
            runtimePose.target[2] + delta[2],
          ],
        }
        return true
      },
    })

    camera.switchToViewPreset('perspective')
    await nextTick()
    // Flush initial switchToViewPreset runtime write, then set downward-looking runtime pose
    lastRafCallback?.({ delta: 16, timestamp: 16 })
    writeOrbitSpy.mockClear()

    // Focus viewport, press middle mouse (looking slightly downward along +X after 90-deg orbit rotation) and hold W
    camera.handleNavPointerDown({ button: 1, clientX: 400, clientY: 300 } as PointerEvent)
    runtimePose = {
      position: [-2000, 0, 1000],
      target: [0, 0, 0],
      zoom: 1,
    }
    const reactivePosBefore = [...camera.cameraPosition.value]
    const reactiveTargetBefore = [...camera.cameraLookAt.value]
    const savedViewBefore = scheme.viewState.value ? { ...scheme.viewState.value } : null

    input.press({ key: 'w', code: 'KeyW' } as KeyboardEvent)
    lastRafCallback?.({ delta: 100, timestamp: 116 })
    await nextTick()

    // 1. Movement uses live rotated runtime direction (+X, slightly downward -Z), NOT stale pre-drag yaw
    expect(translateDeltas).toHaveLength(1)
    expect(translateDeltas[0]![0]).toBeGreaterThan(80)
    expect(Math.abs(translateDeltas[0]![1])).toBeLessThan(1e-4)
    expect(translateDeltas[0]![2]).toBeLessThan(-40)
    // 2. writeOrbitRuntimePose is NEVER called mid-pan (orbit smoothing state is never hard-snapped)
    expect(writeOrbitSpy).not.toHaveBeenCalled()
    // 3. Zero mid-motion Vue/Pinia reactive snap-back mutations
    expect(camera.cameraPosition.value).toEqual(reactivePosBefore)
    expect(camera.cameraLookAt.value).toEqual(reactiveTargetBefore)
    expect(scheme.viewState.value).toEqual(savedViewBefore)

    // Release middle mouse while W is still held: remains in moving state without reactive hiccup
    camera.handleNavPointerUp({ button: 1 } as PointerEvent)
    await nextTick()
    expect(camera.isCameraMoving.value).toBe(true)
    expect(camera.cameraPosition.value).toEqual(reactivePosBefore)

    // Release W: commits final rotated + translated runtime pose once to Vue state & scheme viewState
    input.release({ key: 'w', code: 'KeyW' } as KeyboardEvent)
    await nextTick()
    expect(camera.isCameraMoving.value).toBe(false)
    expect(camera.cameraPosition.value[0]).toBeCloseTo(runtimePose.position[0], 4)
    expect(camera.cameraPosition.value[2]).toBeCloseTo(runtimePose.position[2], 4)
    expect(camera.cameraLookAt.value[0]).toBeCloseTo(runtimePose.target[0], 4)
    expect(scheme.viewState.value?.position[0]).toBeCloseTo(runtimePose.position[0], 4)
  })

  it('steers flight WASD along live middle-mouse yaw/pitch without snapping back to pre-drag Vue state', async () => {
    const input = useInputStore()
    const settings = useSettingsStore()
    settings.settings.perspectiveControlMode = 'flight'
    settings.settings.cameraBaseSpeed = 1000
    useEditorStore().createScheme('Flight Look + WASD')

    const livePoses: Array<{
      position: [number, number, number]
      target: [number, number, number]
    }> = []
    const camera = mountCamera({
      writeFlightRuntimePose: (pose) => {
        livePoses.push({ position: [...pose.position], target: [...pose.target] })
      },
    })

    camera.switchToViewPreset('perspective')
    await nextTick()
    const beforePos = [...camera.cameraPosition.value]
    const beforeLookAt = [...camera.cameraLookAt.value]

    // Hold middle mouse, turn right + slightly downward, and press W simultaneously
    camera.handleNavPointerDown({
      button: 1,
      pointerType: 'mouse',
      clientX: 400,
      clientY: 300,
    } as PointerEvent)
    camera.handleNavPointerMove({
      button: 1,
      pointerType: 'mouse',
      clientX: 714,
      clientY: 360,
      movementX: 0,
      movementY: 0,
    } as PointerEvent)
    input.press({ key: 'w', code: 'KeyW' } as KeyboardEvent)
    lastRafCallback?.({ delta: 100, timestamp: 100 })
    await nextTick()

    expect(livePoses.length).toBe(2)
    expect(livePoses[1]!.position).not.toEqual(beforePos)
    // Reactive state stays untouched until both mouse and WASD end
    expect(camera.cameraPosition.value).toEqual(beforePos)
    expect(camera.cameraLookAt.value).toEqual(beforeLookAt)

    camera.handleNavPointerUp({ button: 1, pointerType: 'mouse' } as PointerEvent)
    input.release({ key: 'w', code: 'KeyW' } as KeyboardEvent)
    await nextTick()
    expect(camera.cameraPosition.value[0]).toBeCloseTo(livePoses[1]!.position[0], 4)
    expect(camera.cameraPosition.value[1]).toBeCloseTo(livePoses[1]!.position[1], 4)
    expect(camera.cameraLookAt.value[0]).toBeCloseTo(livePoses[1]!.target[0], 4)
  })

  it('drives flight mouse-look synchronously via clientX/clientY deltas and flushes on release', async () => {
    const settings = useSettingsStore()
    settings.settings.perspectiveControlMode = 'flight'
    useEditorStore().createScheme('Flight Look')

    const livePoses: Array<{
      position: [number, number, number]
      target: [number, number, number]
    }> = []
    const camera = mountCamera({
      writeFlightRuntimePose: (pose) => {
        livePoses.push({ position: [...pose.position], target: [...pose.target] })
      },
    })

    camera.switchToViewPreset('perspective')
    await nextTick()
    const beforeLookAt = [...camera.cameraLookAt.value]

    camera.handleNavPointerDown({
      button: 1,
      pointerType: 'mouse',
      clientX: 500,
      clientY: 300,
    } as PointerEvent)
    camera.handleNavPointerMove({
      button: 1,
      pointerType: 'mouse',
      clientX: 560,
      clientY: 325,
      movementX: 0,
      movementY: 0,
    } as PointerEvent)

    // Imperative runtime camera receives the turn synchronously without waiting for Vue patch
    expect(livePoses.length).toBe(1)
    expect(livePoses[0]!.target).not.toEqual(beforeLookAt)
    expect(camera.cameraLookAt.value).toEqual(beforeLookAt)

    camera.handleNavPointerUp({ button: 1, pointerType: 'mouse' } as PointerEvent)
    await nextTick()
    expect(camera.cameraLookAt.value).toEqual(livePoses[0]!.target)
  })

  it('prevents middle-click browser autoscroll and leaves orbit pointer capture on canvas target', () => {
    const scope = effectScope()
    scopes.push(scope)
    const router = scope.run(() =>
      useThreePointerRouter({
        controlMode: ref('orbit'),
        isTransformDragging: ref(false),
        isPointerOverGizmo: ref(false),
        isSelectionDisabled: ref(false),
        isPointerOnGizmoAxis: () => false,
        handleSelectionPointerDown: vi.fn(),
        handleSelectionPointerMove: vi.fn(),
        handleSelectionPointerUp: vi.fn(),
        cancelSelectionSession: vi.fn(),
        handleNavPointerDown: vi.fn(),
        handleNavPointerMove: vi.fn(),
        handleNavPointerUp: vi.fn(),
        handleFlightPinch: vi.fn(),
        handlePointerMoveWithTooltip: vi.fn(),
        hideTooltip: vi.fn(),
      })
    )!

    const preventMouseDown = vi.fn()
    router.handleContainerMouseDown({
      button: 1,
      preventDefault: preventMouseDown,
    } as unknown as MouseEvent)
    expect(preventMouseDown).toHaveBeenCalledOnce()

    const preventAuxClick = vi.fn()
    router.handleContainerAuxClick({
      button: 1,
      preventDefault: preventAuxClick,
    } as unknown as MouseEvent)
    expect(preventAuxClick).toHaveBeenCalledOnce()

    const containerCapture = vi.fn()
    const canvasCapture = vi.fn()
    const container = { setPointerCapture: containerCapture, hasPointerCapture: () => false }
    const canvas = { setPointerCapture: canvasCapture, hasPointerCapture: () => true }

    router.handleContainerPointerDown({
      pointerId: 7,
      pointerType: 'mouse',
      button: 1,
      clientX: 100,
      clientY: 100,
      currentTarget: container,
      target: canvas,
      preventDefault: vi.fn(),
    } as unknown as PointerEvent)

    expect(containerCapture).not.toHaveBeenCalled()
  })

  it('pauses the camera rAF loop when idle and resumes on navigation keys or pending orbit writes', async () => {
    const editor = useEditorStore()
    const input = useInputStore()
    editor.createScheme('Idle Pause')
    rafPauseSpy.mockClear()
    rafResumeSpy.mockClear()

    const camera = mountCamera({
      writeOrbitRuntimePose: () => true,
      readOrbitRuntimePose: () => ({ position: [0, 3000, 3000], target: [0, 0, 0], zoom: 1 }),
    })

    // Initial scheme fit schedules a pending orbit runtime write; after flushing, the loop pauses cleanly.
    lastRafCallback?.({ delta: 16, timestamp: 16 })
    expect(rafPauseSpy).toHaveBeenCalled()

    rafPauseSpy.mockClear()
    rafResumeSpy.mockClear()

    // Holding a navigation key wakes the loop immediately; releasing pauses on the next tick.
    input.press({ key: 'w', code: 'KeyW' } as KeyboardEvent)
    expect(rafResumeSpy).toHaveBeenCalled()
    input.release({ key: 'w', code: 'KeyW' } as KeyboardEvent)
    lastRafCallback?.({ delta: 16, timestamp: 32 })
    expect(rafPauseSpy).toHaveBeenCalled()
    expect(camera.isCameraMoving.value).toBe(false)
  })

  it('clears isOrbitDragging immediately when switching from orbit to flight mode', async () => {
    const editor = useEditorStore()
    editor.createScheme('Orbit To Flight')
    const camera = mountCamera()
    camera.switchToViewPreset('perspective')
    await nextTick()

    expect(camera.controlMode.value).toBe('orbit')
    camera.handleNavPointerDown({ button: 1, pointerType: 'mouse' } as PointerEvent)
    expect(camera.isCameraMoving.value).toBe(true)

    camera.toggleCameraMode()
    await nextTick()
    expect(camera.controlMode.value).toBe('flight')
    expect(camera.isCameraMoving.value).toBe(false)
  })

  it.each(['mouse', 'pen', 'touch'] as const)(
    'cancels selection session on pointercancel for %s pointers instead of committing',
    (pointerType) => {
      const cancelSelectionSession = vi.fn()
      const handleSelectionPointerUp = vi.fn()
      const routerScope = effectScope()
      scopes.push(routerScope)
      const router = routerScope.run(() =>
        useThreePointerRouter({
          controlMode: ref('orbit'),
          isTransformDragging: ref(false),
          isPointerOverGizmo: ref(false),
          isSelectionDisabled: ref(false),
          isPointerOnGizmoAxis: () => false,
          handleSelectionPointerDown: vi.fn(),
          handleSelectionPointerMove: vi.fn(),
          handleSelectionPointerUp,
          cancelSelectionSession,
          handleNavPointerDown: vi.fn(),
          handleNavPointerMove: vi.fn(),
          handleNavPointerUp: vi.fn(),
          handleFlightPinch: vi.fn(),
          handlePointerMoveWithTooltip: vi.fn(),
          hideTooltip: vi.fn(),
        })
      )!

      const container = { setPointerCapture: vi.fn(), hasPointerCapture: () => false }
      router.handleContainerPointerDown({
        pointerId: 11,
        pointerType,
        button: 0,
        clientX: 100,
        clientY: 100,
        currentTarget: container,
        target: container,
        preventDefault: vi.fn(),
      } as unknown as PointerEvent)

      router.handleContainerPointerCancel({
        pointerId: 11,
        pointerType,
        currentTarget: container,
        target: container,
      } as unknown as PointerEvent)

      expect(cancelSelectionSession).toHaveBeenCalledTimes(1)
      expect(handleSelectionPointerUp).not.toHaveBeenCalled()
    }
  )

  it('tracks button=0 orbit drags for Hand tool and Alt+Left, plus wheel zoom window in isCameraMoving', async () => {
    vi.useFakeTimers()
    try {
      const editor = useEditorStore()
      const input = useInputStore()
      editor.createScheme('Orbit Moving Hygiene')
      const camera = mountCamera()
      camera.switchToViewPreset('perspective')
      await nextTick()

      // Hand tool left-drag marks camera moving and clears on pointerup.
      editor.currentTool = 'hand'
      camera.handleNavPointerDown({ button: 0, pointerType: 'mouse' } as PointerEvent)
      expect(camera.isCameraMoving.value).toBe(true)
      camera.handleNavPointerUp({ button: 0, pointerType: 'mouse' } as PointerEvent)
      expect(camera.isCameraMoving.value).toBe(false)

      // Alt+Left in select mode also marks camera moving when enabled in input bindings.
      const settings = useSettingsStore()
      settings.settings.inputBindings = {
        ...settings.settings.inputBindings,
        'camera.enableAltLeftClick': 'Alt',
      }
      editor.currentTool = 'select'
      input.press({ key: 'Alt', code: 'AltLeft', altKey: true } as KeyboardEvent)
      camera.handleNavPointerDown({ button: 0, pointerType: 'mouse', altKey: true } as PointerEvent)
      expect(camera.isCameraMoving.value).toBe(true)
      camera.handleNavPointerUp({ button: 0, pointerType: 'mouse' } as PointerEvent)
      input.release({ key: 'Alt', code: 'AltLeft', altKey: false } as KeyboardEvent)
      expect(camera.isCameraMoving.value).toBe(false)

      // Orbit wheel zoom keeps isCameraMoving true during the settle window.
      camera.notifyOrbitWheel()
      expect(camera.isCameraMoving.value).toBe(true)
      vi.advanceTimersByTime(150)
      expect(camera.isCameraMoving.value).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('routes flight wheel dolly through writeFlightRuntimePose and settles to reactive state once', async () => {
    vi.useFakeTimers()
    try {
      const settings = useSettingsStore()
      settings.settings.perspectiveControlMode = 'flight'
      useEditorStore().createScheme('Flight Wheel')

      const livePoses: Array<{
        position: [number, number, number]
        target: [number, number, number]
      }> = []
      const camera = mountCamera({
        writeFlightRuntimePose: (pose) => {
          livePoses.push({ position: [...pose.position], target: [...pose.target] })
        },
      })
      camera.switchToViewPreset('perspective')
      await nextTick()
      // Focus the viewport so flight wheel input is active.
      camera.handleNavPointerDown({ button: 0, pointerType: 'mouse' } as PointerEvent)

      const beforePos = [...camera.cameraPosition.value]
      camera.handleFlightWheel(-120)
      camera.handleFlightWheel(-120)

      expect(livePoses).toHaveLength(2)
      expect(camera.isCameraMoving.value).toBe(true)
      // Reactive Vue cameraPosition does not churn mid-scroll.
      expect(camera.cameraPosition.value).toEqual(beforePos)

      vi.advanceTimersByTime(150)
      await nextTick()
      expect(camera.isCameraMoving.value).toBe(false)
      expect(camera.cameraPosition.value).toEqual(livePoses[1]!.position)
    } finally {
      vi.useRealTimers()
    }
  })

  it('coalesces high-frequency flight mouse-look bursts to at most one write per rAF frame', async () => {
    const settings = useSettingsStore()
    settings.settings.perspectiveControlMode = 'flight'
    useEditorStore().createScheme('Flight Look Burst')

    const livePoses: Array<{
      position: [number, number, number]
      target: [number, number, number]
    }> = []
    const camera = mountCamera({
      writeFlightRuntimePose: (pose) => {
        livePoses.push({ position: [...pose.position], target: [...pose.target] })
      },
    })
    camera.switchToViewPreset('perspective')
    await nextTick()

    camera.handleNavPointerDown({
      button: 1,
      pointerType: 'mouse',
      clientX: 500,
      clientY: 300,
    } as PointerEvent)

    // 4 rapid pointermove events within one frame: first runs immediately, remaining 3 coalesce into 1 rAF flush.
    camera.handleNavPointerMove({
      button: 1,
      pointerType: 'mouse',
      clientX: 510,
      clientY: 300,
      movementX: 0,
      movementY: 0,
    } as PointerEvent)
    camera.handleNavPointerMove({
      button: 1,
      pointerType: 'mouse',
      clientX: 520,
      clientY: 300,
      movementX: 0,
      movementY: 0,
    } as PointerEvent)
    camera.handleNavPointerMove({
      button: 1,
      pointerType: 'mouse',
      clientX: 530,
      clientY: 300,
      movementX: 0,
      movementY: 0,
    } as PointerEvent)
    camera.handleNavPointerMove({
      button: 1,
      pointerType: 'mouse',
      clientX: 540,
      clientY: 300,
      movementX: 0,
      movementY: 0,
    } as PointerEvent)

    expect(livePoses).toHaveLength(1)
    lastRafCallback?.({ delta: 16, timestamp: 16 })
    expect(livePoses).toHaveLength(2)

    camera.handleNavPointerUp({ button: 1, pointerType: 'mouse' } as PointerEvent)
  })
})
