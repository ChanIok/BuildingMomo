import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope, reactive, ref, type EffectScope } from 'vue'
import { useUIStore } from '@/stores/uiStore'
import { useCanvasPanels } from '@/composables/panels/useCanvasPanels'

let scope: EffectScope

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() })
  setActivePinia(createPinia())
  scope = effectScope()
})

afterEach(() => {
  scope.stop()
  vi.unstubAllGlobals()
})

function setup(width = 960) {
  const ui = useUIStore()
  ui.updateEditorContainerRect({ left: 8, top: 80, width, height: 800 })
  const panels = reactive({
    showFurnitureLibrary: false,
    showDyePanel: false,
    showLightingPanel: false,
  })
  const layout = scope.run(() => useCanvasPanels(panels, ref(280)))!
  return { ui, panels, ...layout }
}

it('starts closed and switches groups and the furniture library in both directions', () => {
  const { ui, panels } = setup()
  expect(ui.groupPanelOpen).toBe(false)
  ui.groupPanelOpen = true
  panels.showFurnitureLibrary = true
  expect(ui.groupPanelOpen).toBe(false)
  ui.groupPanelOpen = true
  expect(panels.showFurnitureLibrary).toBe(false)
  expect(ui.groupPanelOpen).toBe(true)
})

it.each(['groups', 'dye'])(
  'keeps group selection available while dyeing, opening %s first',
  (first) => {
    const { ui, panels, dyePanelStyle } = setup()
    if (first === 'groups') {
      ui.groupPanelOpen = true
      panels.showDyePanel = true
    } else {
      panels.showDyePanel = true
      ui.groupPanelOpen = true
    }
    expect(ui.groupPanelOpen).toBe(true)
    expect(panels.showDyePanel).toBe(true)
    expect(dyePanelStyle.value).toEqual({ left: '308px', maxWidth: 'calc(100% - 324px)' })
    ui.groupPanelOpen = false
    expect(panels.showDyePanel).toBe(true)
    expect(dyePanelStyle.value).toBeUndefined()
  }
)

it('switches groups and dye instead of overlapping on narrow canvases', () => {
  const { ui, panels, dyePanelStyle } = setup(480)
  ui.groupPanelOpen = true
  panels.showDyePanel = true
  expect(ui.groupPanelOpen).toBe(false)
  ui.groupPanelOpen = true
  expect(panels.showDyePanel).toBe(false)
  expect(dyePanelStyle.value).toBeUndefined()
})

it('resolves an open pair on shrink without reopening tools on expansion', () => {
  const { ui, panels, dyePanelStyle } = setup(550)
  ui.groupPanelOpen = true
  panels.showDyePanel = true
  expect(ui.groupPanelOpen).toBe(true)
  ui.updateEditorContainerRect({ ...ui.editorContainerRect, width: 549 })
  expect(ui.groupPanelOpen).toBe(true)
  expect(panels.showDyePanel).toBe(false)
  expect(dyePanelStyle.value).toBeUndefined()
  ui.updateEditorContainerRect({ ...ui.editorContainerRect, width: 960 })
  expect(ui.groupPanelOpen).toBe(true)
  expect(panels.showDyePanel).toBe(false)
})

it('coordinates lighting panel alongside group panel on wide canvases and avoids overlap when narrow', () => {
  const { ui, panels, dyePanelStyle } = setup(960)
  ui.groupPanelOpen = true
  panels.showLightingPanel = true
  expect(ui.groupPanelOpen).toBe(true)
  expect(panels.showLightingPanel).toBe(true)
  expect(dyePanelStyle.value).toEqual({ left: '308px', maxWidth: 'calc(100% - 324px)' })

  ui.updateEditorContainerRect({ ...ui.editorContainerRect, width: 480 })
  expect(ui.groupPanelOpen).toBe(true)
  expect(panels.showLightingPanel).toBe(false)
  expect(dyePanelStyle.value).toBeUndefined()

  panels.showLightingPanel = true
  expect(ui.groupPanelOpen).toBe(false)
})
