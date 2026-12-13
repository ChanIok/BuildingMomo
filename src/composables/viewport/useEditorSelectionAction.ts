import { computed } from 'vue'
import { useInputStore } from '@/stores/inputStore'
import { useEditorStore, type SelectionAction } from '@/stores/editorStore'

export function useEditorSelectionAction() {
  const input = useInputStore()
  const editorStore = useEditorStore()
  const forceIndividualSelection = computed(() => input.active('selection.toggleIndividual'))

  const activeAction = computed<SelectionAction>(() => {
    const count = ['Shift', 'Ctrl', 'Alt'].filter((key) => input.held.has(key)).length
    if (count === 2 && input.active('selection.intersect')) return 'intersect'

    // 单件选择可叠加加选或减选，但不能把单件组合键自身拆成另一种操作。
    const individual = input.bindings['selection.toggleIndividual'].split('+')
    for (const action of ['add', 'subtract'] as const) {
      const id = `selection.${action}` as const
      if (!input.active(id)) continue
      if (forceIndividualSelection.value ? !individual.includes(input.bindings[id]) : count === 1) {
        return action
      }
    }
    return forceIndividualSelection.value ? 'toggle' : editorStore.selectionAction
  })

  return { activeAction, forceIndividualSelection }
}
