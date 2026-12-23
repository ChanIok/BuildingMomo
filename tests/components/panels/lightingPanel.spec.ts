import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import {
  createRenderer,
  createSSRApp,
  effectScope,
  h,
  nextTick,
  ref,
  ssrContextKey,
  type EffectScope,
} from 'vue'
import { renderToString } from 'vue/server-renderer'
import { Box3, Vector3 } from 'three'
import { TooltipProvider } from '@/components/ui/tooltip'
import CanvasToolbar from '@/components/viewport/CanvasToolbar.vue'
import LightingPanel from '@/components/panels/LightingPanel.vue'
import { useCommandStore } from '@/stores/commandStore'
import { useEditorStore } from '@/stores/editorStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useUIStore } from '@/stores/uiStore'
import { useEditorHistory } from '@/composables/editor/useEditorHistory'
import { useThreeCamera } from '@/composables/viewport/useThreeCamera'
import { furnitureRender } from '@/composables/renderer/furnitureRenderState'
import type { FurnitureLampSpec } from '@/lib/scheme/lampState'
import { makeAppItem } from '../../fixtures/item'

vi.mock('@/composables/fileOps/useFileOperations', () => ({
  useFileOperations: () => ({
    isFileSystemAccessSupported: false,
    canRestoreWatchMode: ref(false),
    isRestoringWatchMode: ref(false),
    isPickingWatchDirectory: ref(false),
    watchState: ref({ isActive: false }),
  }),
}))

vi.mock('@/composables/app/useI18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
    locale: { value: 'zh' },
  }),
}))

vi.mock('@vueuse/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@vueuse/core')>()
  return {
    ...actual,
    useRafFn: () => ({ pause: vi.fn(), resume: vi.fn(), isActive: ref(false) }),
  }
})

vi.mock('@/lib/viewport/spatialBounds', () => ({
  getItemsWorldBoundsMetrics: (items: Array<{ x: number; y: number; z: number }>) => {
    if (items.length === 0) return null
    const first = items[0]!
    const center = new Vector3(first.x, -first.y, first.z)
    const size = new Vector3(200, 200, 200)
    return {
      box: new Box3().setFromCenterAndSize(center, size),
      center,
      size,
      maxDim: 200,
    }
  },
}))

const LAMP_2_STATE: FurnitureLampSpec = { defaultState: 1, maxState: 1 }
const LAMP_3_STATE: FurnitureLampSpec = { defaultState: 0, maxState: 2 }

const storage = new Map<string, string>()
const cleanups: (() => void)[] = []
const scopes: EffectScope[] = []

beforeEach(() => {
  storage.clear()
  vi.stubEnv('VITE_ENABLE_SECURE_MODE', 'true')
  vi.stubGlobal('window', globalThis)
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value)
    },
    removeItem: (key: string) => {
      storage.delete(key)
    },
  })
  storage.set('momo_lab_password', 'dev')
  furnitureRender.value = null
})

afterEach(() => {
  cleanups.splice(0).forEach((fn) => fn())
  scopes.splice(0).forEach((scope) => scope.stop())
  furnitureRender.value = null
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function mountSetup<T>(setup: (props: { open: boolean }, ctx: any) => T): T {
  const { createApp } = createRenderer<object, object>({
    createElement: () => ({}),
    createText: () => ({}),
    createComment: () => ({}),
    insert() {},
    remove() {},
    setText() {},
    setElementText() {},
    patchProp() {},
    parentNode: () => null,
    nextSibling: () => null,
  })
  let state!: T
  const app = createApp(
    {
      props: { open: { type: Boolean, default: true } },
      setup(props, ctx) {
        state = setup(props as { open: boolean }, ctx)
        return () => h('div')
      },
    },
    { open: true }
  )
  const pinia = createPinia()
  setActivePinia(pinia)
  app.use(pinia)
  app.provide(ssrContextKey, { modules: new Set() })
  app.mount({})
  cleanups.push(() => app.unmount())
  return state
}

describe('CanvasToolbar lighting entry & commandStore coordination', () => {
  it('hides lighting toolbar entry in studio mode, shows it in home lighting mode, and closes panel when disabled', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const settingsStore = useSettingsStore()
    const editorStore = useEditorStore()
    const commandStore = useCommandStore()
    editorStore.createScheme('Toolbar Test')

    // Studio mode: hidden & command disabled
    settingsStore.settings.lightingMode = 'studio'
    expect(commandStore.isCommandEnabled('tool.toggleLightingPanel')).toBe(false)
    const studioApp = createSSRApp({
      render: () => h(TooltipProvider, null, { default: () => h(CanvasToolbar) }),
    })
    studioApp.use(pinia)
    const htmlStudio = await renderToString(studioApp)
    expect(htmlStudio).not.toContain('data-lighting-panel-toggle')

    // Home lighting mode: visible & mutually exclusive with Dye / FurnitureLibrary
    settingsStore.settings.lightingMode = 'home'
    expect(commandStore.isCommandEnabled('tool.toggleLightingPanel')).toBe(true)
    const homeApp = createSSRApp({
      render: () => h(TooltipProvider, null, { default: () => h(CanvasToolbar) }),
    })
    homeApp.use(pinia)
    const htmlHome = await renderToString(homeApp)
    expect(htmlHome).toContain('data-lighting-panel-toggle')

    commandStore.executeCommand('tool.toggleDyePanel')
    expect(commandStore.showDyePanel).toBe(true)
    commandStore.executeCommand('tool.toggleLightingPanel')
    expect(commandStore.showLightingPanel).toBe(true)
    expect(commandStore.showDyePanel).toBe(false)
    expect(commandStore.showFurnitureLibrary).toBe(false)

    commandStore.executeCommand('tool.toggleFurnitureLibrary')
    expect(commandStore.showFurnitureLibrary).toBe(true)
    expect(commandStore.showLightingPanel).toBe(false)

    // Reopen lighting panel then turn off simulated lighting -> closes automatically
    commandStore.executeCommand('tool.toggleLightingPanel')
    expect(commandStore.showLightingPanel).toBe(true)
    settingsStore.settings.lightingMode = 'studio'
    await nextTick()
    expect(commandStore.showLightingPanel).toBe(false)
  })
})

describe('LightingPanel time, preview override, lamp controls & non-destructive focus', () => {
  it('renders 20:30 sunset preset, compact inline preview section, and single/multi/group lamp controls', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const settingsStore = useSettingsStore()
    const editorStore = useEditorStore()
    settingsStore.settings.lightingMode = 'home'
    editorStore.createScheme('Lighting SSR')
    const scheme = editorStore.activeScheme!

    const lamp2 = makeAppItem({
      internalId: 'lamp-2',
      gameId: 101,
      instanceId: 11,
      extra: { Scale: { X: 1, Y: 1, Z: 1 }, AttachID: 0, state: 0, X6StateMachineID: 0 },
    })
    const lamp3 = makeAppItem({
      internalId: 'lamp-3',
      gameId: 102,
      instanceId: 12,
      extra: { Scale: { X: 1, Y: 1, Z: 1 }, AttachID: 0, state: 2, X6StateMachineID: 1 },
    })
    const chair = makeAppItem({ internalId: 'chair-1', gameId: 999, instanceId: 13 })
    scheme.items.value = [lamp2, lamp3, chair]
    scheme.selectedItemIds.value = new Set(['lamp-2', 'lamp-3', 'chair-1'])

    const specs = new Map<number, FurnitureLampSpec>([
      [101, LAMP_2_STATE],
      [102, LAMP_3_STATE],
    ])
    furnitureRender.value = {
      getLampSpec: (assetId: number) => specs.get(assetId) ?? null,
    } as any

    const app = createSSRApp({
      render: () => h(LightingPanel, { open: true }),
    })
    app.use(pinia)
    const html = await renderToString(app)

    expect(html).toContain('lightingPanel.title')
    expect(html).toContain('lightingPanel.time.label')
    expect(html).not.toContain('00:00')
    expect(html).not.toContain('lightingPanel.preview.label')
    expect(html).not.toContain('data-preview-override-help')
    expect(html).toContain('lightingPanel.lamps.selectedScope')
    expect(html).not.toContain('lightingPanel.lamps.inSelectionCount')
    expect(html).toContain('1/2')
    expect(html).not.toContain('lightingPanel.lamps.mixed')
    expect(html).toContain('lightingPanel.lamps.effect')
    expect(html).toContain('lightingPanel.lamps.focus')
    expect(html).toContain('#11')
    expect(html).toContain('#12')
  })

  it('virtualizes large lamp lists using fixed 32px rows', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const settingsStore = useSettingsStore()
    const editorStore = useEditorStore()
    settingsStore.settings.lightingMode = 'home'
    editorStore.createScheme('Many Lamps')
    const scheme = editorStore.activeScheme!

    scheme.items.value = Array.from({ length: 100 }, (_, i) =>
      makeAppItem({
        internalId: `lamp-${i}`,
        gameId: 101,
        instanceId: i + 1,
        extra: { Scale: { X: 1, Y: 1, Z: 1 }, AttachID: 0, state: i % 2, X6StateMachineID: i % 2 },
      })
    )
    furnitureRender.value = {
      getLampSpec: (assetId: number) => (assetId === 101 ? LAMP_2_STATE : null),
    } as any

    const app = createSSRApp({
      render: () => h(LightingPanel, { open: true }),
    })
    app.use(pinia)
    const html = await renderToString(app)

    expect(html).toContain('50/100')
    expect(html).toContain('height:3200px')
    expect(html).toContain('#1')
    expect(html).not.toContain('#100')
  })

  it('exercises 20:30 sunset, master switch preserving state=2, 3-state effect toggle, Undo, and non-destructive focusOnItem', async () => {
    const ctx = mountSetup((props, setupCtx) => {
      const settingsStore = useSettingsStore()
      const editorStore = useEditorStore()
      const commandStore = useCommandStore()
      const uiStore = useUIStore()
      const history = useEditorHistory()
      settingsStore.settings.lightingMode = 'home'

      editorStore.createScheme('Lighting Ops')
      const scheme = editorStore.activeScheme!
      const lampA = makeAppItem({
        internalId: 'lamp-a',
        gameId: 101,
        instanceId: 21,
        x: 100,
        y: 200,
        z: 50,
        extra: { Scale: { X: 1, Y: 1, Z: 1 }, AttachID: 0, state: 0, X6StateMachineID: 0 },
      })
      const lampB = makeAppItem({
        internalId: 'lamp-b',
        gameId: 102,
        instanceId: 22,
        x: 900,
        y: -400,
        z: 120,
        extra: { Scale: { X: 1, Y: 1, Z: 1 }, AttachID: 0, state: 2, X6StateMachineID: 1 },
      })
      const nonLamp = makeAppItem({ internalId: 'table-1', gameId: 500, instanceId: 23 })
      scheme.items.value = [lampA, lampB, nonLamp]
      scheme.selectedItemIds.value = new Set(['lamp-a', 'lamp-b', 'table-1'])

      const specs = new Map<number, FurnitureLampSpec>([
        [101, LAMP_2_STATE],
        [102, LAMP_3_STATE],
      ])
      furnitureRender.value = {
        getLampSpec: (assetId: number) => specs.get(assetId) ?? null,
      } as any

      const cameraScope = effectScope()
      scopes.push(cameraScope)
      const camera = cameraScope.run(() => useThreeCamera({}))!
      commandStore.setZoomFunctions(
        camera.fitCameraToScene,
        camera.focusOnSelection,
        camera.focusOnItem
      )

      const panel = (LightingPanel as any).setup(props, setupCtx)
      return { settingsStore, editorStore, commandStore, uiStore, history, scheme, camera, panel }
    })

    // 1. Sunset preset is 20:30 (1230 minutes).
    const sunset = ctx.panel.timePresets.find(
      (p: { label: string; minute: number }) => p.label === 'sidebar.environment.presetSunset'
    )
    expect(sunset?.minute).toBe(20 * 60 + 30)

    // 2. Mixed selection (lamp-a OFF, lamp-b state=2, non-lamp table):
    expect(ctx.panel.usingSelectionScope.value).toBe(true)
    expect(ctx.panel.isAllOn.value).toBe(false)

    // Master switch ON turns state=0 -> 1 while preserving lamp-b's state=2 in ONE transaction!
    ctx.panel.toggleAllLamps(true)
    expect(ctx.scheme.items.value[0]!.extra).toMatchObject({ state: 1, X6StateMachineID: 1 })
    expect(ctx.scheme.items.value[1]!.extra).toMatchObject({ state: 2, X6StateMachineID: 1 })
    expect(ctx.panel.isAllOn.value).toBe(true)

    // Toggle 3-state effect pill (2 -> 1 -> 2)
    ctx.panel.toggleLampEffect(ctx.panel.activeSummary.value.entries[1])
    expect(ctx.scheme.items.value[1]!.extra).toMatchObject({ state: 1, X6StateMachineID: 1 })
    ctx.panel.toggleLampEffect(ctx.panel.activeSummary.value.entries[1])
    expect(ctx.scheme.items.value[1]!.extra).toMatchObject({ state: 2, X6StateMachineID: 1 })

    // Master switch OFF sets all selected lamps to 0, then single Undo restores both!
    ctx.panel.toggleAllLamps(false)
    expect(ctx.scheme.items.value[0]!.extra).toMatchObject({ state: 0, X6StateMachineID: 0 })
    expect(ctx.scheme.items.value[1]!.extra).toMatchObject({ state: 0, X6StateMachineID: 0 })
    ctx.history.undo()
    expect(ctx.scheme.items.value[0]!.extra).toMatchObject({ state: 1, X6StateMachineID: 1 })
    expect(ctx.scheme.items.value[1]!.extra).toMatchObject({ state: 2, X6StateMachineID: 1 })

    // 3. Single-lamp focus frames lamp-b WITHOUT mutating the 3-item selection!
    const selectionBefore = new Set(ctx.scheme.selectedItemIds.value)
    ctx.panel.focusLamp('lamp-b')
    expect(ctx.camera.cameraLookAt.value).toEqual([900, 400, 120])
    expect(ctx.scheme.selectedItemIds.value).toEqual(selectionBefore)

    // 4. Selecting only non-lamp shows empty-in-selection state + viewAllInScene fallback.
    ctx.scheme.selectedItemIds.value = new Set(['table-1'])
    await nextTick()
    expect(ctx.panel.showNoLampsInSelection.value).toBe(true)
    ctx.panel.forceSceneScope.value = true
    expect(ctx.panel.activeSummary.value.lampCount).toBe(2)
  })

  it('computes isAllOn over editable lamps only so locked OFF lamps do not stall the master switch', async () => {
    const ctx = mountSetup((props, setupCtx) => {
      const editorStore = useEditorStore()
      editorStore.createScheme('Locked Lamps')
      const scheme = editorStore.activeScheme!

      const lockedOff = makeAppItem({
        internalId: 'lamp-locked',
        gameId: 101,
        instanceId: 31,
        groupId: 7,
        extra: { Scale: { X: 1, Y: 1, Z: 1 }, AttachID: 0, state: 0, X6StateMachineID: 0 },
      })
      const editableOn = makeAppItem({
        internalId: 'lamp-open',
        gameId: 101,
        instanceId: 32,
        groupId: 0,
        extra: { Scale: { X: 1, Y: 1, Z: 1 }, AttachID: 0, state: 1, X6StateMachineID: 1 },
      })
      scheme.items.value = [lockedOff, editableOn]
      editorStore.setGroupLocked(7, true)

      furnitureRender.value = {
        getLampSpec: (assetId: number) => (assetId === 101 ? LAMP_2_STATE : null),
      } as any

      const panel = (LightingPanel as any).setup(props, setupCtx)
      return { scheme, panel }
    })

    // All editable lamps are ON even though the locked lamp is OFF -> isAllOn must be true.
    expect(ctx.panel.hasEditableLamp.value).toBe(true)
    expect(ctx.panel.isAllOn.value).toBe(true)

    // Master switch OFF turns off the editable lamp while leaving the locked lamp untouched.
    ctx.panel.toggleAllLamps(false)
    expect(ctx.scheme.items.value[0]!.extra).toMatchObject({ state: 0 })
    expect(ctx.scheme.items.value[1]!.extra).toMatchObject({ state: 0 })
    expect(ctx.panel.isAllOn.value).toBe(false)
  })
})
