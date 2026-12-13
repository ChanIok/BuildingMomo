import { onKeyStroke, useEventListener } from '@vueuse/core'
import { useCommandStore } from '@/stores/commandStore'
import { useInputStore } from '@/stores/inputStore'
import { editorInputBlocked, hasTextSelection } from '@/lib/keyboard'
import { useUIStore } from '@/stores/uiStore'

export function useKeyboardShortcuts() {
  const commands = useCommandStore()
  const input = useInputStore()
  const ui = useUIStore()

  useEventListener(window, 'keyup', input.release, { capture: true })
  useEventListener(window, 'blur', input.clear)
  useEventListener(window, 'focusin', () => {
    if (editorInputBlocked()) input.clear()
  })

  // 在冒泡阶段处理，组件已经消费的事件不再转发给编辑器。
  onKeyStroke(
    (event) => {
      if (event.defaultPrevented || event.isComposing || editorInputBlocked()) return
      if (event.key === 'Escape') {
        if (event.repeat) return
        if (
          ui.isSelectingOrigin ||
          ui.isSelectingPivotItem ||
          ui.isSelectingAlignReference ||
          ui.isSelectingQuickAlignTarget ||
          ui.isSelectingReplaceTarget
        ) {
          event.preventDefault()
          ui.setSelectingOrigin(null)
          ui.setSelectingPivotItem(false)
          ui.setSelectingAlignReference(false)
          ui.setSelectingQuickAlignTarget(false)
          ui.setSelectingReplaceTarget(false)
          return
        }
      }

      input.press(event)
      if (event.code === 'Space') {
        event.preventDefault()
        return
      }
      const id = input.match(event)
      if (!id) return
      if ((id === 'edit.copy' || id === 'edit.cut') && hasTextSelection()) return
      if (event.key === 'Tab') {
        if (document.activeElement?.closest?.('button, a, [tabindex="0"]')) return
        if (id === 'view.toggleCameraMode' && ui.currentViewPreset !== 'perspective') return
      }

      event.preventDefault()
      if (event.repeat && !commands.commandMap.get(id)?.allowRepeat) return
      commands.executeCommand(id)
    },
    { target: window, dedupe: false }
  )
}
