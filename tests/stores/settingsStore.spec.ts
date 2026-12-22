import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import {
  AI_OFFSCREEN_POOL_LIMIT_MAX,
  AI_OFFSCREEN_POOL_LIMIT_MIN,
  ANTI_ALIASING_MODES,
  DEFAULT_AI_OFFSCREEN_POOL_LIMIT,
  HOME_DOCK_ZONES,
  HOME_GRASS_DISTANCES,
  LOCAL_LIGHTING_TIERS,
  MATERIAL_ASSET_PROFILES,
  RENDER_BACKENDS,
  RENDER_QUALITY_PRESETS,
  SHADOW_DISTANCE_TIERS,
  isAntiAliasingPreference,
  isHomeDockTheme,
  isHomeGrassDistancePreference,
  isLocalLightingTier,
  isMaterialAssetProfile,
  isRenderBackendPreference,
  isShadowDistancePreference,
  isWebGpuSupported,
  normalizeAiOffscreenPoolLimit,
  useSettingsStore,
} from '@/stores/settingsStore'

vi.mock('@vueuse/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@vueuse/core')>()
  return {
    ...actual,
    useLocalStorage: (key: string, value: unknown, options?: object) =>
      actual.useStorage(key, value, globalThis.localStorage, options),
  }
})

let pinia: ReturnType<typeof createPinia>
beforeEach(() => {
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  })
  pinia = createPinia()
  setActivePinia(pinia)
})
afterEach(() => {
  disposePinia(pinia)
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

it.each([
  { secure: false, authenticated: false, allowed: false },
  { secure: false, authenticated: true, allowed: false },
  { secure: true, authenticated: false, allowed: false },
  { secure: true, authenticated: true, allowed: true },
])(
  'gates experimental features and restored settings for secure=$secure authenticated=$authenticated',
  ({ secure, authenticated, allowed }) => {
    vi.stubEnv('VITE_ENABLE_SECURE_MODE', String(secure))
    if (authenticated) localStorage.setItem('momo_lab_password', 'test-access-code')
    localStorage.setItem(
      'buildingmomo_settings',
      JSON.stringify({
        threeDisplayMode: 'model',
        lightingMode: 'home',
        homeTerrainEnabled: true,
        homeDockArch: 'default',
        homeDockGift: 'journey',
        homeDockDeck: 'prismatic',
        homeDockSignpost: 'default',
        homeDockLike: 'journey',
        homeDockGround: 'prismatic',
        showBackground: true,
      })
    )
    const store = useSettingsStore()
    expect(store.canUseExperimentalFeatures).toBe(allowed)
    expect(store.settings).toMatchObject({
      threeDisplayMode: allowed ? 'model' : 'simple-box',
      lightingMode: allowed ? 'home' : 'studio',
      homeTerrainEnabled: allowed,
      homeDockArch: 'default',
      homeDockGift: allowed ? 'journey' : 'default',
      homeDockDeck: allowed ? 'prismatic' : 'default',
      homeDockSignpost: 'default',
      homeDockLike: allowed ? 'journey' : 'default',
      homeDockGround: allowed ? 'prismatic' : 'default',
      showBackground: true,
    })
  }
)

it('corrects restricted edits, replacement settings and defaults without changing public display preferences', () => {
  vi.stubEnv('VITE_ENABLE_SECURE_MODE', 'true')
  const store = useSettingsStore()
  for (const mode of ['box', 'icon', 'simple-box'] as const) {
    store.settings.threeDisplayMode = mode
    expect(store.settings.threeDisplayMode).toBe(mode)
  }
  store.settings.lightingMode = 'home'
  expect(store.settings.lightingMode).toBe('studio')
  store.settings.homeTerrainEnabled = true
  expect(store.settings.homeTerrainEnabled).toBe(false)
  store.settings.homeDockArch = 'journey'
  store.settings.homeDockGround = 'prismatic'
  expect(store.settings.homeDockArch).toBe('default')
  expect(store.settings.homeDockGround).toBe('default')
  store.settings.threeDisplayMode = 'model'
  expect(store.settings.threeDisplayMode).toBe('simple-box')
  store.settings = {
    ...store.settings,
    threeDisplayMode: 'model',
    lightingMode: 'home',
    homeTerrainEnabled: true,
    homeDockArch: 'default',
    homeDockGift: 'journey',
    homeDockDeck: 'prismatic',
    showBackground: false,
    theme: 'dark',
  }
  expect(store.settings).toMatchObject({
    threeDisplayMode: 'simple-box',
    lightingMode: 'studio',
    homeTerrainEnabled: false,
    homeDockArch: 'default',
    homeDockGift: 'default',
    homeDockDeck: 'default',
    showBackground: false,
    theme: 'dark',
  })
  store.resetSettings()
  expect(store.settings).toMatchObject({
    threeDisplayMode: 'simple-box',
    lightingMode: 'studio',
    homeTerrainEnabled: false,
    homeDockArch: 'default',
    homeDockGift: 'default',
    homeDockDeck: 'default',
    homeDockSignpost: 'default',
    homeDockLike: 'default',
    homeDockGround: 'default',
    showBackground: true,
  })
})

it('disables restricted rendering immediately on revocation and does not restore it automatically on reauthorization', () => {
  vi.stubEnv('VITE_ENABLE_SECURE_MODE', 'true')
  localStorage.setItem('momo_lab_password', 'test-access-code')
  const store = useSettingsStore()
  Object.assign(store.settings, {
    threeDisplayMode: 'model',
    lightingMode: 'home',
    homeTerrainEnabled: true,
    homeDockArch: 'default',
    homeDockGift: 'journey',
    homeDockDeck: 'prismatic',
    homeDockSignpost: 'default',
    homeDockLike: 'journey',
    homeDockGround: 'prismatic',
  })
  expect(store.settings).toMatchObject({
    threeDisplayMode: 'model',
    lightingMode: 'home',
    homeTerrainEnabled: true,
    homeDockArch: 'default',
    homeDockGift: 'journey',
    homeDockDeck: 'prismatic',
    homeDockSignpost: 'default',
    homeDockLike: 'journey',
    homeDockGround: 'prismatic',
  })
  store.isAuthenticated = false
  expect(store.settings).toMatchObject({
    threeDisplayMode: 'simple-box',
    lightingMode: 'studio',
    homeTerrainEnabled: false,
    homeDockArch: 'default',
    homeDockGift: 'default',
    homeDockDeck: 'default',
    homeDockSignpost: 'default',
    homeDockLike: 'default',
    homeDockGround: 'default',
  })
  store.isAuthenticated = true
  expect(store.settings).toMatchObject({
    threeDisplayMode: 'simple-box',
    lightingMode: 'studio',
    homeTerrainEnabled: false,
    homeDockArch: 'default',
    homeDockGift: 'default',
    homeDockDeck: 'default',
    homeDockSignpost: 'default',
    homeDockLike: 'default',
    homeDockGround: 'default',
  })
  store.settings.threeDisplayMode = 'model'
  store.settings.homeDockArch = 'prismatic'
  expect(store.settings.threeDisplayMode).toBe('model')
  expect(store.settings.homeDockArch).toBe('prismatic')
})

it('exposes dock zones in game ShowOrder', () => {
  expect(isHomeDockTheme('prismatic')).toBe(true)
  expect(isHomeDockTheme('invalid')).toBe(false)
  expect(HOME_DOCK_ZONES.map((zone) => [zone.id, zone.groupName, zone.showOrder])).toEqual([
    ['arch', 'group-5', 0],
    ['gift', 'group-3', 1],
    ['deck', 'group-4', 2],
    ['signpost', 'group-1', 3],
    ['like', 'group-6', 4],
    ['ground', 'group-2', 5],
  ])
})

it('persists, validates, and resets renderBackend while keeping activeRenderBackend transient', async () => {
  expect(RENDER_BACKENDS).toEqual(['auto', 'webgpu', 'webgl2'])
  expect(isRenderBackendPreference('auto')).toBe(true)
  expect(isRenderBackendPreference('webgpu')).toBe(true)
  expect(isRenderBackendPreference('webgl2')).toBe(true)
  expect(isRenderBackendPreference('vulkan')).toBe(false)
  expect(isRenderBackendPreference(null)).toBe(false)

  localStorage.setItem('buildingmomo_settings', JSON.stringify({ renderBackend: 'invalid-api' }))
  const store = useSettingsStore()
  expect(store.settings.renderBackend).toBe('auto')
  expect(store.activeRenderBackend).toBe('webgl2')

  store.settings.renderBackend = 'webgl2'
  await nextTick()
  expect(JSON.parse(localStorage.getItem('buildingmomo_settings') ?? '{}')).toMatchObject({
    renderBackend: 'webgl2',
  })

  store.settings.renderBackend = 'webgpu'
  await nextTick()
  expect(store.settings.renderBackend).toBe('webgpu')
  expect(JSON.parse(localStorage.getItem('buildingmomo_settings') ?? '{}')).toMatchObject({
    renderBackend: 'webgpu',
  })

  store.setActiveRenderBackend('webgpu')
  await nextTick()
  expect(store.activeRenderBackend).toBe('webgpu')
  expect(JSON.parse(localStorage.getItem('buildingmomo_settings') ?? '{}')).not.toHaveProperty(
    'activeRenderBackend'
  )

  ;(store.settings as { renderBackend: string }).renderBackend = 'corrupted'
  expect(store.settings.renderBackend).toBe('auto')

  store.settings.renderBackend = 'webgl2'
  store.resetSettings()
  expect(store.settings.renderBackend).toBe('auto')
})

it('restores valid persisted renderBackend and detects navigator.gpu availability', () => {
  localStorage.setItem('buildingmomo_settings', JSON.stringify({ renderBackend: 'webgpu' }))
  const store = useSettingsStore()
  expect(store.settings.renderBackend).toBe('webgpu')

  vi.stubGlobal('navigator', {})
  expect(isWebGpuSupported()).toBe(false)

  vi.stubGlobal('navigator', { gpu: { requestAdapter: vi.fn() } })
  expect(isWebGpuSupported()).toBe(true)
})

it('persists, validates, migrates legacy auto to tier AA, and resets explicit antiAliasing preference', async () => {
  expect(ANTI_ALIASING_MODES).toEqual(['off', 'fxaa', 'taa'])
  expect(isAntiAliasingPreference('auto')).toBe(false)
  expect(isAntiAliasingPreference('taa')).toBe(true)
  expect(isAntiAliasingPreference('fxaa')).toBe(true)
  expect(isAntiAliasingPreference('off')).toBe(true)
  expect(isAntiAliasingPreference('dlss')).toBe(false)
  expect(isAntiAliasingPreference(undefined)).toBe(false)

  localStorage.setItem(
    'buildingmomo_settings',
    JSON.stringify({ renderQuality: 'original', antiAliasing: 'auto' })
  )
  const store = useSettingsStore()
  expect(store.settings.antiAliasing).toBe('taa')

  store.settings.antiAliasing = 'fxaa'
  await nextTick()
  expect(JSON.parse(localStorage.getItem('buildingmomo_settings') ?? '{}')).toMatchObject({
    antiAliasing: 'fxaa',
  })

  store.settings.antiAliasing = 'off'
  await nextTick()
  expect(store.settings.antiAliasing).toBe('off')

  store.settings.renderQuality = 'economy'
  ;(store.settings as { antiAliasing: string }).antiAliasing = 'corrupted'
  expect(store.settings.antiAliasing).toBe('off')

  store.settings.antiAliasing = 'taa'
  store.resetSettings()
  expect(store.settings.antiAliasing).toBe('fxaa')
})

it('applies explicit renderQuality presets on click, tracks customization (*), and never auto-overwrites user overrides on load', () => {
  vi.stubEnv('VITE_ENABLE_SECURE_MODE', 'true')
  localStorage.setItem('momo_lab_password', 'dev')
  // User previously customized performance tier to 100% resolution + TAA: reload MUST keep 100% + TAA without overwriting!
  localStorage.setItem(
    'buildingmomo_settings',
    JSON.stringify({
      renderQuality: 'performance',
      renderResolution: 100,
      antiAliasing: 'taa',
      shadowsEnabled: true,
      shadowDistance: 'far',
      furnitureLighting: 'standard',
      homeGrassDistance: 'far',
    })
  )
  const store = useSettingsStore()
  expect(store.settings.renderQuality).toBe('performance')
  expect(store.settings.renderResolution).toBe(100)
  expect(store.settings.antiAliasing).toBe('taa')
  expect(store.isRenderQualityCustomized).toBe(true)

  // Clicking the active 'performance' preset again resets sub-switches to performance preset and clears customization (*)
  store.applyRenderQualityPreset('performance')
  expect(store.settings).toMatchObject({
    renderQuality: 'performance',
    ...RENDER_QUALITY_PRESETS.performance,
  })
  expect(store.isRenderQualityCustomized).toBe(false)

  // Applying economy and original presets sets all visible switches explicitly
  store.applyRenderQualityPreset('economy')
  expect(store.settings).toMatchObject({
    renderQuality: 'economy',
    ...RENDER_QUALITY_PRESETS.economy,
  })
  expect(store.isRenderQualityCustomized).toBe(false)

  store.settings.furnitureLighting = 'standard'
  expect(store.isRenderQualityCustomized).toBe(true)

  store.applyRenderQualityPreset('original')
  expect(store.settings).toMatchObject({
    renderQuality: 'original',
    ...RENDER_QUALITY_PRESETS.original,
  })
  expect(store.isRenderQualityCustomized).toBe(false)
})

it('persists, validates, defaults to far, and resets shadowDistance preference', async () => {
  expect(SHADOW_DISTANCE_TIERS).toEqual(['standard', 'far', 'ultra'])
  expect(isShadowDistancePreference('standard')).toBe(true)
  expect(isShadowDistancePreference('far')).toBe(true)
  expect(isShadowDistancePreference('ultra')).toBe(true)
  expect(isShadowDistancePreference('extreme')).toBe(false)
  expect(isShadowDistancePreference(null)).toBe(false)

  localStorage.setItem('buildingmomo_settings', JSON.stringify({ shadowDistance: 'invalid-tier' }))
  const store = useSettingsStore()
  expect(store.settings.shadowDistance).toBe('far')

  store.settings.shadowDistance = 'standard'
  await nextTick()
  expect(JSON.parse(localStorage.getItem('buildingmomo_settings') ?? '{}')).toMatchObject({
    shadowDistance: 'standard',
  })

  store.settings.shadowDistance = 'ultra'
  await nextTick()
  expect(store.settings.shadowDistance).toBe('ultra')

  ;(store.settings as { shadowDistance: string }).shadowDistance = 'corrupted'
  expect(store.settings.shadowDistance).toBe('far')

  store.settings.shadowDistance = 'ultra'
  store.resetSettings()
  expect(store.settings.shadowDistance).toBe('far')
})

it('persists, validates, defaults to far, and resets homeGrassDistance preference', async () => {
  expect(HOME_GRASS_DISTANCES).toEqual(['off', 'standard', 'far', 'ultra'])
  expect(isHomeGrassDistancePreference('off')).toBe(true)
  expect(isHomeGrassDistancePreference('standard')).toBe(true)
  expect(isHomeGrassDistancePreference('far')).toBe(true)
  expect(isHomeGrassDistancePreference('ultra')).toBe(true)
  expect(isHomeGrassDistancePreference('infinite')).toBe(false)
  expect(isHomeGrassDistancePreference(null)).toBe(false)

  localStorage.setItem(
    'buildingmomo_settings',
    JSON.stringify({ homeGrassDistance: 'invalid-tier' })
  )
  const store = useSettingsStore()
  expect(store.settings.homeGrassDistance).toBe('far')

  store.settings.homeGrassDistance = 'off'
  await nextTick()
  expect(JSON.parse(localStorage.getItem('buildingmomo_settings') ?? '{}')).toMatchObject({
    homeGrassDistance: 'off',
  })

  store.settings.homeGrassDistance = 'ultra'
  await nextTick()
  expect(store.settings.homeGrassDistance).toBe('ultra')

  ;(store.settings as { homeGrassDistance: string }).homeGrassDistance = 'corrupted'
  expect(store.settings.homeGrassDistance).toBe('far')

  store.settings.homeGrassDistance = 'standard'
  store.resetSettings()
  expect(store.settings.homeGrassDistance).toBe('far')
})

it('persists, validates, defaults to standard, and resets furnitureLighting preference', async () => {
  expect(LOCAL_LIGHTING_TIERS).toEqual(['off', 'standard', 'high'])
  expect(isLocalLightingTier('off')).toBe(true)
  expect(isLocalLightingTier('standard')).toBe(true)
  expect(isLocalLightingTier('high')).toBe(true)
  expect(isLocalLightingTier('ultra')).toBe(false)
  expect(isLocalLightingTier(null)).toBe(false)

  localStorage.setItem(
    'buildingmomo_settings',
    JSON.stringify({ furnitureLighting: 'invalid-tier' })
  )
  const store = useSettingsStore()
  expect(store.settings.furnitureLighting).toBe('standard')

  store.settings.furnitureLighting = 'high'
  await nextTick()
  expect(JSON.parse(localStorage.getItem('buildingmomo_settings') ?? '{}')).toMatchObject({
    furnitureLighting: 'high',
  })

  store.settings.furnitureLighting = 'off'
  await nextTick()
  expect(store.settings.furnitureLighting).toBe('off')

  ;(store.settings as { furnitureLighting: string }).furnitureLighting = 'corrupted'
  expect(store.settings.furnitureLighting).toBe('standard')

  store.settings.furnitureLighting = 'high'
  store.resetSettings()
  expect(store.settings.furnitureLighting).toBe('standard')
})

it('persists, clamps 0..6, defaults to 2, and resets aiOffscreenPoolLimit', async () => {
  expect(AI_OFFSCREEN_POOL_LIMIT_MIN).toBe(0)
  expect(AI_OFFSCREEN_POOL_LIMIT_MAX).toBe(6)
  expect(DEFAULT_AI_OFFSCREEN_POOL_LIMIT).toBe(2)
  expect(normalizeAiOffscreenPoolLimit(NaN)).toBe(2)
  expect(normalizeAiOffscreenPoolLimit(-3)).toBe(0)
  expect(normalizeAiOffscreenPoolLimit(2.6)).toBe(3)
  expect(normalizeAiOffscreenPoolLimit(99)).toBe(6)

  localStorage.setItem('buildingmomo_settings', JSON.stringify({ aiOffscreenPoolLimit: 99 }))
  const store = useSettingsStore()
  expect(store.settings.aiOffscreenPoolLimit).toBe(6)

  store.settings.aiOffscreenPoolLimit = 0
  await nextTick()
  expect(JSON.parse(localStorage.getItem('buildingmomo_settings') ?? '{}')).toMatchObject({
    aiOffscreenPoolLimit: 0,
  })

  store.settings.aiOffscreenPoolLimit = -5
  expect(store.settings.aiOffscreenPoolLimit).toBe(0)

  store.settings.aiOffscreenPoolLimit = 4
  store.resetSettings()
  expect(store.settings.aiOffscreenPoolLimit).toBe(2)
})

it('persists, validates, defaults to lite, and resets materialAssetProfile including low VRAM', async () => {
  expect(MATERIAL_ASSET_PROFILES).toEqual(['low', 'lite', 'full'])
  expect(isMaterialAssetProfile('low')).toBe(true)
  expect(isMaterialAssetProfile('lite')).toBe(true)
  expect(isMaterialAssetProfile('full')).toBe(true)
  expect(isMaterialAssetProfile('ultra')).toBe(false)
  expect(isMaterialAssetProfile(null)).toBe(false)

  localStorage.setItem(
    'buildingmomo_settings',
    JSON.stringify({ materialAssetProfile: 'invalid-tier' })
  )
  const store = useSettingsStore()
  expect(store.settings.materialAssetProfile).toBe('lite')

  store.settings.materialAssetProfile = 'low'
  await nextTick()
  expect(JSON.parse(localStorage.getItem('buildingmomo_settings') ?? '{}')).toMatchObject({
    materialAssetProfile: 'low',
  })

  store.settings.materialAssetProfile = 'full'
  await nextTick()
  expect(store.settings.materialAssetProfile).toBe('full')

  ;(store.settings as { materialAssetProfile: string }).materialAssetProfile = 'corrupted'
  expect(store.settings.materialAssetProfile).toBe('lite')

  store.settings.materialAssetProfile = 'low'
  store.resetSettings()
  expect(store.settings.materialAssetProfile).toBe('lite')
})

it('ignores inactive furnitureLighting in isRenderQualityCustomized when Home lighting is off', () => {
  vi.stubEnv('VITE_ENABLE_SECURE_MODE', 'true')
  localStorage.setItem('momo_lab_password', 'dev')
  const store = useSettingsStore()
  store.applyRenderQualityPreset('performance')
  store.settings.lightingMode = 'home'
  expect(store.isRenderQualityCustomized).toBe(false)

  store.settings.furnitureLighting = 'high'
  expect(store.isRenderQualityCustomized).toBe(true)

  // Turning off Home lighting disables furniture local lighting, so it must not show a false * badge.
  store.settings.lightingMode = 'studio'
  expect(store.isRenderQualityCustomized).toBe(false)
})

it('skips WebGPU-only fields in isRenderQualityCustomized once WebGL2 backend is resolved', () => {
  vi.stubEnv('VITE_ENABLE_SECURE_MODE', 'true')
  localStorage.setItem('momo_lab_password', 'dev')
  const store = useSettingsStore()
  store.applyRenderQualityPreset('performance')
  store.settings.showBackground = true
  store.settings.homeTerrainEnabled = true
  store.setActiveRenderBackend('webgl2')

  store.settings.shadowDistance = 'ultra'
  store.settings.antiAliasing = 'taa'
  store.settings.homeGrassDistance = 'off'
  expect(store.isRenderQualityCustomized).toBe(false)

  store.settings.renderResolution = 100
  expect(store.isRenderQualityCustomized).toBe(true)

  store.settings.renderResolution = RENDER_QUALITY_PRESETS.performance.renderResolution
  expect(store.isRenderQualityCustomized).toBe(false)

  store.settings.shadowsEnabled = false
  expect(store.isRenderQualityCustomized).toBe(true)

  store.settings.shadowsEnabled = true
  expect(store.isRenderQualityCustomized).toBe(false)

  store.setActiveRenderBackend('webgpu')
  expect(store.isRenderQualityCustomized).toBe(true)
})
