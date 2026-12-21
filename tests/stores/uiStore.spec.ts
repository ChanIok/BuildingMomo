import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { useSettingsStore } from '@/stores/settingsStore'
import { useEditorStore } from '@/stores/editorStore'
import { useTabStore } from '@/stores/tabStore'
import { useUIStore } from '@/stores/uiStore'
import { makeAppItem } from '../fixtures/item'

let pinia: ReturnType<typeof createPinia>
beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} })
  pinia = createPinia()
  setActivePinia(pinia)
})
afterEach(() => {
  disposePinia(pinia)
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

it('rejects an AI panel request without experimental access and keeps the current panel', () => {
  vi.stubEnv('VITE_ENABLE_SECURE_MODE', 'true')
  const ui = useUIStore()
  ui.setSidebarView('transform')
  ui.setSidebarView('ai')
  expect(ui.sidebarView).toBe('transform')
})

it('returns an active AI panel to structure on revocation without reopening it or changing other panels', () => {
  vi.stubEnv('VITE_ENABLE_SECURE_MODE', 'true')
  const settings = useSettingsStore()
  const ui = useUIStore()
  settings.isAuthenticated = true
  ui.setSidebarView('ai')
  expect(ui.sidebarView).toBe('ai')
  settings.isAuthenticated = false
  expect(ui.sidebarView).toBe('structure')
  settings.isAuthenticated = true
  expect(ui.sidebarView).toBe('structure')
  ui.setSidebarView('displaySettings')
  settings.isAuthenticated = false
  expect(ui.sidebarView).toBe('displaySettings')
})

it('clears stale alignReferenceItemId on scheme switch or item deletion and resets pivot picking on disable', () => {
  const editor = useEditorStore()
  const tabStore = useTabStore()
  const ui = useUIStore()

  editor.createScheme('A')
  const schemeA = editor.activeScheme!
  schemeA.items.value = [makeAppItem({ internalId: 'ref-a' }), makeAppItem({ internalId: 'other' })]
  editor.createScheme('B')
  const schemeB = editor.activeScheme!
  const tabA = tabStore.tabs.find((t) => t.schemeId === schemeA.id)!
  const tabB = tabStore.tabs.find((t) => t.schemeId === schemeB.id)!

  tabStore.setActiveTab(tabA.id)
  ui.setAlignReferenceItem('ref-a')
  expect(ui.alignReferenceItemId).toBe('ref-a')

  // Switching scheme clears the reference item from scheme A.
  tabStore.setActiveTab(tabB.id)
  expect(ui.alignReferenceItemId).toBeNull()

  // Deleting the referenced item in the active scheme clears it as well.
  tabStore.setActiveTab(tabA.id)
  ui.setAlignReferenceItem('ref-a')
  schemeA.items.value = [makeAppItem({ internalId: 'other' })]
  editor.triggerSceneUpdate(schemeA)
  expect(ui.alignReferenceItemId).toBeNull()

  // Disabling custom pivot also clears customPivotPosition and pivot selection mode.
  ui.setCustomPivotEnabled(true)
  ui.setCustomPivotPosition({ x: 1, y: 2, z: 3 })
  ui.setSelectingPivotItem(true)
  ui.setCustomPivotEnabled(false)
  expect(ui.customPivotEnabled).toBe(false)
  expect(ui.customPivotPosition).toBeNull()
  expect(ui.isSelectingPivotItem).toBe(false)
})
