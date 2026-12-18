import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { HOME_DOCK_ZONES, isHomeDockTheme, useSettingsStore } from '@/stores/settingsStore'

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
