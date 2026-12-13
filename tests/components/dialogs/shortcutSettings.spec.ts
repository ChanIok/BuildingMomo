import { createPinia, setActivePinia } from 'pinia'
import { createSSRApp, effectScope, nextTick, ssrContextKey } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { afterEach, expect, it, vi } from 'vitest'
import { useInputStore } from '@/stores/inputStore'
import { useSettingsStore } from '@/stores/settingsStore'
import ShortcutSettings from '@/components/dialogs/ShortcutSettings.vue'

afterEach(() => vi.unstubAllGlobals())

it('previews cross-section conflicts and changes only input preferences on confirmation', async () => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() })
  const pinia = createPinia()
  setActivePinia(pinia)
  const input = useInputStore()
  const settings = useSettingsStore()
  settings.settings.cameraBaseSpeed = 2300
  const scope = effectScope()
  try {
    const app = createSSRApp(ShortcutSettings).use(pinia)
    app.provide(ssrContextKey, { modules: new Set() })
    const page = app.runWithContext(() =>
      scope.run(() => (ShortcutSettings as any).setup({}, { expose() {} }))
    )
    page.update('camera.up', 'E')
    expect(input.bindings['camera.up']).toBe('Space')
    expect(page.pending.value.change.affected).toEqual(['edit.duplicate'])
    page.confirm()
    await nextTick()
    expect(settings.settings.inputBindings).toEqual({ 'camera.up': 'E', 'edit.duplicate': '' })
    const html = await renderToString(createSSRApp(ShortcutSettings).use(pinia))
    expect(html).toContain('复制并粘贴 · 未绑定')
    expect(html).not.toContain('command.tool.')
    page.update('camera.up', 'Space')
    page.update('edit.duplicate', 'E')
    expect(settings.settings.inputBindings).toEqual({})
    expect(settings.settings.cameraBaseSpeed).toBe(2300)
  } finally {
    scope.stop()
  }
})
