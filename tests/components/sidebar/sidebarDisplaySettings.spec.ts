import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createRenderer, createSSRApp, h, nextTick, ssrContextKey } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { TooltipProvider } from '@/components/ui/tooltip'
import SidebarDisplaySettings from '@/components/sidebar/SidebarDisplaySettings.vue'
import {
  furnitureRender,
  offscreenRenderPoolCount,
} from '@/composables/renderer/furnitureRenderState'
import { useEditorStore } from '@/stores/editorStore'
import { useLoadingStore } from '@/stores/loadingStore'
import { useSettingsStore } from '@/stores/settingsStore'

vi.mock('@/composables/app/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}))

const storage = new Map<string, string>()
const cleanups: (() => void)[] = []

beforeEach(() => {
  storage.clear()
  furnitureRender.value = null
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
})

afterEach(() => {
  cleanups.splice(0).forEach((fn) => fn())
  furnitureRender.value = null
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function mountDisplaySettingsSetup() {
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
  let state!: {
    editorStore: ReturnType<typeof useEditorStore>
    loadingStore: ReturnType<typeof useLoadingStore>
    settingsStore: ReturnType<typeof useSettingsStore>
    panel: any
  }
  const app = createApp({
    setup(_props, ctx) {
      const editorStore = useEditorStore()
      const loadingStore = useLoadingStore()
      const settingsStore = useSettingsStore()
      const panel = (SidebarDisplaySettings as any).setup({}, ctx)
      state = { editorStore, loadingStore, settingsStore, panel }
      return () => h('div')
    },
  })
  const pinia = createPinia()
  setActivePinia(pinia)
  app.use(pinia)
  app.provide(ssrContextKey, { modules: new Set() })
  app.mount({})
  cleanups.push(() => app.unmount())
  return state
}

async function renderWithPinia(pinia: ReturnType<typeof createPinia>) {
  const app = createSSRApp({
    render: () => h(TooltipProvider, null, { default: () => h(SidebarDisplaySettings) }),
  })
  app.use(pinia)
  return renderToString(app)
}

async function renderSidebar(options: {
  showBackground: boolean
  homeTerrainEnabled: boolean
  activeBackend?: 'webgpu' | 'webgl2'
}) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const settingsStore = useSettingsStore()
  settingsStore.settings.showBackground = options.showBackground
  settingsStore.settings.homeTerrainEnabled = options.homeTerrainEnabled
  settingsStore.setActiveRenderBackend(options.activeBackend ?? 'webgpu')
  return renderWithPinia(pinia)
}

describe('SidebarDisplaySettings collapsible layout', () => {
  it('promotes Scene & Lighting above Graphics Quality and collapses Performance & Cache by default', async () => {
    const html = await renderSidebar({ showBackground: true, homeTerrainEnabled: true })

    const scenePos = html.indexOf('sidebar.environment.label')
    const graphicsPos = html.indexOf('sidebar.display.graphics')
    const helpersPos = html.indexOf('sidebar.display.helpers')
    const advancedPos = html.indexOf('sidebar.display.advanced')

    expect(scenePos).toBeGreaterThan(-1)
    expect(graphicsPos).toBeGreaterThan(scenePos)
    expect(helpersPos).toBeGreaterThan(graphicsPos)
    expect(advancedPos).toBeGreaterThan(helpersPos)

    // Scene, Graphics, and Helpers default expanded; Performance & Cache defaults collapsed
    expect(html).toMatch(/aria-expanded="true"[^>]*aria-controls="display-section-scene"/)
    expect(html).toMatch(/aria-expanded="true"[^>]*aria-controls="display-section-graphics"/)
    expect(html).toMatch(/aria-expanded="true"[^>]*aria-controls="display-section-helpers"/)
    expect(html).toMatch(/aria-expanded="false"[^>]*aria-controls="display-section-advanced"/)
  })

  it('hides lawn grass setting when home background is off or simple, matching home decor', async () => {
    const htmlOff = await renderSidebar({ showBackground: false, homeTerrainEnabled: false })
    expect(htmlOff).not.toContain('settings.homeGrassDistance.label')
    expect(htmlOff).not.toContain('settings.homeDecor.label')

    const htmlSimple = await renderSidebar({ showBackground: true, homeTerrainEnabled: false })
    expect(htmlSimple).not.toContain('settings.homeGrassDistance.label')
    expect(htmlSimple).not.toContain('settings.homeDecor.label')
  })

  it('shows lawn grass setting when home terrain background is active and preserves WebGL2 hint', async () => {
    const htmlWebGpu = await renderSidebar({
      showBackground: true,
      homeTerrainEnabled: true,
      activeBackend: 'webgpu',
    })
    expect(htmlWebGpu).toContain('settings.homeGrassDistance.label')
    expect(htmlWebGpu).toContain('settings.homeDecor.label')
    expect(htmlWebGpu).toContain('settings.homeGrassDistance.options.far')

    const htmlWebGl = await renderSidebar({
      showBackground: true,
      homeTerrainEnabled: true,
      activeBackend: 'webgl2',
    })
    expect(htmlWebGl).toContain('settings.homeGrassDistance.label')
    expect(htmlWebGl).toContain('settings.homeGrassDistance.webglHint')
  })

  it('unifies shadows into 4-way Off -> Ultra selector and keeps furniture lighting & home lighting', async () => {
    const htmlWebGpu = await renderSidebar({
      showBackground: false,
      homeTerrainEnabled: false,
      activeBackend: 'webgpu',
    })
    expect(htmlWebGpu).toContain('settings.shadows')
    expect(htmlWebGpu).toContain('settings.shadowDistance.short.off')
    expect(htmlWebGpu).toContain('settings.shadowDistance.short.standard')
    expect(htmlWebGpu).toContain('settings.shadowDistance.short.far')
    expect(htmlWebGpu).toContain('settings.shadowDistance.short.ultra')
    expect(htmlWebGpu).toContain('settings.furnitureLighting.label')
    expect(htmlWebGpu).toContain('settings.furnitureLighting.short.off')
    expect(htmlWebGpu).toContain('settings.furnitureLighting.short.standard')
    expect(htmlWebGpu).toContain('settings.furnitureLighting.short.high')
    expect(htmlWebGpu).toContain('sidebar.environment.home')
    expect(htmlWebGpu).not.toContain('settings.lampPreview.label')
    expect(htmlWebGpu).not.toContain('home-tod-time')
    expect(htmlWebGpu).not.toContain('sidebar.environment.time')

    const htmlWebGl = await renderSidebar({
      showBackground: false,
      homeTerrainEnabled: false,
      activeBackend: 'webgl2',
    })
    expect(htmlWebGl).toContain('settings.shadowDistance.webglHint')
    expect(htmlWebGl).toContain('settings.furnitureLighting.webglHint')
    expect(htmlWebGl).not.toContain('settings.lampPreview.label')
  })

  it('orders anti-aliasing Off -> FXAA -> TAA, tracks * customization on quality preset, and renders compact offscreen cache controls', async () => {
    offscreenRenderPoolCount.value = 3
    try {
      const pinia = createPinia()
      setActivePinia(pinia)
      const settingsStore = useSettingsStore()
      settingsStore.setActiveRenderBackend('webgpu')
      settingsStore.applyRenderQualityPreset('performance')

      const htmlClean = await renderWithPinia(pinia)
      expect(htmlClean).not.toContain('settings.antiAliasing.short.auto')

      const offPos = htmlClean.indexOf('settings.antiAliasing.short.off')
      const fxaaPos = htmlClean.indexOf('settings.antiAliasing.short.fxaa')
      const taaPos = htmlClean.indexOf('settings.antiAliasing.short.taa')
      expect(offPos).toBeGreaterThan(-1)
      expect(fxaaPos).toBeGreaterThan(offPos)
      expect(taaPos).toBeGreaterThan(fxaaPos)

      expect(htmlClean).toContain('100%')
      expect(htmlClean).not.toContain('settings.renderQuality.performance *')
      expect(htmlClean).toContain('settings.offscreenCache.label')
      expect(htmlClean).toContain('settings.offscreenCache.limitCount')
      expect(htmlClean).toContain('settings.offscreenCache.releaseWithCount')

      // Customizing resolution to 80% displays `*` on the active quality button
      settingsStore.settings.renderResolution = 80
      const htmlCustom = await renderWithPinia(pinia)
      expect(htmlCustom).toContain('80%')
      expect(htmlCustom).toContain('settings.renderQuality.performance *')
    } finally {
      offscreenRenderPoolCount.value = 0
    }
  })

  it('renders 3 material quality profiles (low VRAM, lite, full) while keeping 2 model geometry profiles', async () => {
    const html = await renderSidebar({
      showBackground: false,
      homeTerrainEnabled: false,
      activeBackend: 'webgpu',
    })
    expect(html).toContain('settings.modelGeometry.label')
    expect(html).toContain('settings.modelAssets.label')
    expect(html).toContain('settings.quality.short.lowVram')
    expect(html).toContain('settings.quality.short.low')
    expect(html).toContain('settings.quality.short.medium')
    // Only material quality exposes the lowVram option (model geometry remains 2 options).
    expect(html.match(/settings\.quality\.short\.lowVram/g)).toHaveLength(1)
  })

  it('displays furniture lighting as off and disabled with homeLightingHint when Home lighting is off', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const settingsStore = useSettingsStore()
    settingsStore.setActiveRenderBackend('webgpu')
    settingsStore.settings.furnitureLighting = 'high'
    settingsStore.settings.lightingMode = 'studio'

    const html = await renderWithPinia(pinia)

    expect(html).toContain('settings.furnitureLighting.homeLightingHint')
    expect(html).not.toContain('settings.furnitureLighting.options.high')
    expect(settingsStore.settings.furnitureLighting).toBe('high')
  })

  it('refreshes model cache stats on tab/scene/loading/expand transitions and invokes clearUnused on click', async () => {
    let stats = { models: 3, materials: 4, shaders: 2, canClearCache: false }
    const clearUnused = vi.fn(() => {
      stats = { models: 1, materials: 1, shaders: 2, canClearCache: false }
    })
    const getResourceStats = vi.fn(() => ({ ...stats }))
    furnitureRender.value = {
      availableTiers: { model: ['full', 'lite'], material: ['full', 'lite', 'low'] },
      getResourceStats,
      clearUnused,
    } as any

    const findClearButtonOpenTag = (html: string) =>
      html.match(
        /(<button\b[^>]*>)(?:<!--\[-->)?\s*settings\.resources\.clear(?:<!--\]-->)?\s*<\/button>/
      )?.[1]

    // SSR: disabled when canClearCache is false, enabled when canClearCache is true.
    const htmlDisabled = await renderSidebar({
      showBackground: false,
      homeTerrainEnabled: false,
    })
    expect(findClearButtonOpenTag(htmlDisabled)).toMatch(/\sdisabled(?:="")?>$/)

    stats = { models: 5, materials: 6, shaders: 2, canClearCache: true }
    const htmlEnabled = await renderSidebar({
      showBackground: false,
      homeTerrainEnabled: false,
    })
    expect(findClearButtonOpenTag(htmlEnabled)).toBeDefined()
    expect(findClearButtonOpenTag(htmlEnabled)).not.toMatch(/\sdisabled(?:="")?>$/)

    // Mounted setup: reactive refreshes on scheme switch, scene edit, loading end, section expand, and explicit clear.
    stats = { models: 3, materials: 4, shaders: 2, canClearCache: false }
    const ctx = mountDisplaySettingsSetup()
    expect(ctx.panel.resourceStats.value).toEqual({
      models: 3,
      materials: 4,
      shaders: 2,
      canClearCache: false,
    })

    // Switching scheme tabs immediately refreshes stats without waiting for the 1s poll timer.
    stats = { models: 8, materials: 10, shaders: 3, canClearCache: true }
    ctx.editorStore.createScheme('Scheme A')
    await nextTick()
    expect(ctx.panel.resourceStats.value).toEqual({
      models: 8,
      materials: 10,
      shaders: 3,
      canClearCache: true,
    })

    // Deleting/modifying items refreshes stats immediately.
    stats = { models: 8, materials: 10, shaders: 3, canClearCache: true }
    ctx.editorStore.triggerSceneUpdate()
    await nextTick()
    expect(ctx.panel.resourceStats.value.canClearCache).toBe(true)

    // Opening the Performance & Cache collapsible section refreshes stats immediately.
    stats = { models: 9, materials: 11, shaders: 4, canClearCache: true }
    ctx.panel.advancedExpanded.value = true
    await nextTick()
    expect(ctx.panel.resourceStats.value.models).toBe(9)

    // While render loading is active, clearRenderCache is guarded and does not call clearUnused.
    const session = ctx.loadingStore.startLoading('model', 2, 'parallel')
    await nextTick()
    ctx.panel.clearRenderCache()
    expect(clearUnused).not.toHaveBeenCalled()

    // Finishing loading refreshes stats immediately and enables explicit cache release.
    ctx.loadingStore.finishLoading(session)
    await nextTick()
    ctx.panel.clearRenderCache()
    expect(clearUnused).toHaveBeenCalledOnce()
    expect(ctx.panel.resourceStats.value).toEqual({
      models: 1,
      materials: 1,
      shaders: 2,
      canClearCache: false,
    })
  })
})
