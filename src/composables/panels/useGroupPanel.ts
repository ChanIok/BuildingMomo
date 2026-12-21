import { groupNameEntries } from '@/lib/scheme/collectionTree'
import { computed } from 'vue'
import { useEditorStore } from '@/stores/editorStore'
import { useEditorGroups } from '@/composables/editor/useEditorGroups'
import { useI18n } from '@/composables/app/useI18n'

export interface PanelGroup {
  id: number
  name: string
  count: number
  selectedCount: number
  selectableCount: number
  selectedSelectableCount: number
  hidden: boolean
  ownHidden: boolean
  locked: boolean
  ownLocked: boolean
}

export function useGroupPanel() {
  const store = useEditorStore()
  const { renameGroup, canRenameGroup } = useEditorGroups()
  const { t } = useI18n()

  const names = computed(
    () =>
      new Map(store.activeScheme ? groupNameEntries(store.activeScheme.collectionTree.value) : [])
  )
  function summarize(
    id: number,
    members: ReadonlySet<string>,
    name: string,
    old?: PanelGroup
  ): PanelGroup {
    const scheme = store.activeScheme!
    const hidden = store.effectiveHiddenGroupIds.has(id)
    const ownHidden = scheme.hiddenGroupIds.value.has(id)
    const locked = store.effectiveLockedGroupIds.has(id)
    const ownLocked = scheme.lockedGroupIds.value.has(id)
    const count = members.size
    const selectableCount = !hidden && !locked ? count : 0
    if (
      old &&
      old.id === id &&
      old.name === name &&
      old.count === count &&
      old.selectableCount === selectableCount &&
      old.hidden === hidden &&
      old.ownHidden === ownHidden &&
      old.locked === locked &&
      old.ownLocked === ownLocked
    ) {
      return old
    }
    // 选择计数通过 getter 按需读取，避免选区变化触发整个 groups / rows 列表重建。
    return {
      id,
      name,
      count,
      selectableCount,
      hidden,
      ownHidden,
      locked,
      ownLocked,
      get selectedCount() {
        return store.selectedCountByGroup.get(id) ?? 0
      },
      get selectedSelectableCount() {
        return selectableCount > 0 ? (store.selectedCountByGroup.get(id) ?? 0) : 0
      },
    }
  }
  const groups = computed<PanelGroup[]>((previous) => {
    if (!store.activeScheme) return []
    const previousById = new Map(previous?.map((group) => [group.id, group]))
    const next = [...store.groupsMap]
      .sort(([a], [b]) => a - b)
      .map(([id, members]) =>
        summarize(
          id,
          members,
          names.value.get(id) ?? t('groups.defaultName', { id }),
          previousById.get(id)
        )
      )
    return previous?.length === next.length &&
      next.every((group, index) => group === previous[index])
      ? previous
      : next
  })
  const ungrouped = computed<PanelGroup | null>((previous) =>
    store.activeScheme && store.ungroupedItemIds.size
      ? summarize(0, store.ungroupedItemIds, t('groups.ungrouped'), previous ?? undefined)
      : null
  )

  return { groups, ungrouped, renameGroup, canRenameGroup }
}
