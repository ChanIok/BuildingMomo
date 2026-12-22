import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createSSRApp, h } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { TooltipProvider } from '@/components/ui/tooltip'
import SidebarDisplaySettings from '@/components/sidebar/SidebarDisplaySettings.vue'
import { offscreenRenderPoolCount } from '@/composables/renderer/furnitureRenderState'
import { useSettingsStore } from '@/stores/settingsStore'

vi.mock('@/composables/app/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}))

const storage = new Map<string, string>()

beforeEach(() => {
  storage.clear()
  vi.stubEnv('VITE_ENABLE_SECURE_MODE', 'true')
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
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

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

  const app = createSSRApp({
    render: () => h(TooltipProvider, null, { default: () => h(SidebarDisplaySettings) }),
  })
  app.use(pinia)
  return renderToString(app)
}

describe('SidebarDisplaySettings lawn grass visibility', () => {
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

  it('keeps furniture lighting tier and home lighting toggle while omitting moved lamp preview and TOD time controls', async () => {
    const htmlWebGpu = await renderSidebar({
      showBackground: false,
      homeTerrainEnabled: false,
      activeBackend: 'webgpu',
    })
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
    expect(htmlWebGl).toContain('settings.furnitureLighting.webglHint')
    expect(htmlWebGl).not.toContain('settings.lampPreview.label')
  })

  it('renders 4-column anti-aliasing selector including auto and offscreen cache pool controls', async () => {
    offscreenRenderPoolCount.value = 3
    try {
      const html = await renderSidebar({
        showBackground: false,
        homeTerrainEnabled: false,
        activeBackend: 'webgpu',
      })
      expect(html).toContain('grid-cols-4')
      expect(html).toContain('settings.antiAliasing.short.auto')
      expect(html).toContain('settings.antiAliasing.short.taa')
      expect(html).toContain('settings.antiAliasing.short.fxaa')
      expect(html).toContain('settings.antiAliasing.short.off')
      expect(html).toContain('settings.offscreenCache.limitLabel')
      expect(html).toContain('settings.offscreenCache.releaseLabel')
      expect(html).toContain('settings.offscreenCache.cachedCount')
      expect(html).toContain('settings.offscreenCache.release')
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
    expect(html).toContain('settings.quality.lowVram')
    expect(html).toContain('settings.quality.low')
    expect(html).toContain('settings.quality.medium')
    // Only material quality exposes the lowVram option (model geometry remains 2 options).
    expect(html.match(/settings\.quality\.lowVram/g)).toHaveLength(1)
  })
})
