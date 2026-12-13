import { computed, reactive } from 'vue'
import { defineStore } from 'pinia'
import { useSettingsStore } from './settingsStore'
import {
  commandIds,
  defaults,
  type Bindings,
  type ControlId,
  type ShortcutId,
} from '@/lib/input/bindings'
import { overrides } from '@/lib/input/conflicts'
import { chord, mainKey } from '@/lib/input/keyboard'

export const useInputStore = defineStore('input', () => {
  const settings = useSettingsStore()
  const bindings = computed<Bindings>(() => ({ ...defaults, ...settings.settings.inputBindings }))
  const shortcuts = computed(() => {
    const map = new Map<string, ShortcutId>()
    for (const id of commandIds) {
      const key = bindings.value[id]
      if (key) map.set(key, id)
    }
    return map
  })

  function match(event: KeyboardEvent) {
    return shortcuts.value.get(chord(event))
  }

  function apply(next: Bindings) {
    clear()
    settings.settings.inputBindings = overrides(next)
  }

  // 持续状态只接收编辑器处理的按下事件。松开、失焦则无条件清理。
  const held = reactive(new Set<string>())
  function clear() {
    held.clear()
  }

  function press(event: KeyboardEvent) {
    if (event.repeat) return
    if (event.ctrlKey || event.metaKey) held.add('Ctrl')
    if (event.shiftKey) held.add('Shift')
    if (event.altKey) held.add('Alt')
    const key = mainKey(event)
    if (key && !event.ctrlKey && !event.metaKey && !event.altKey) held.add(key)
  }

  function release(event: KeyboardEvent) {
    held.delete(mainKey(event))
    if (!event.ctrlKey && !event.metaKey) held.delete('Ctrl')
    if (!event.shiftKey) held.delete('Shift')
    if (!event.altKey) held.delete('Alt')
  }

  function active(id: ControlId) {
    const key = bindings.value[id]
    return !!key && key.split('+').every((part) => held.has(part))
  }

  return { bindings, match, apply, held, press, release, clear, active }
})
