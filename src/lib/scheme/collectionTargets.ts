import { collectionAncestors, UNCLASSIFIED, type CollectionTree } from './collectionTree.ts'
import type { AppItem, CollectionEntry, HomeScheme } from '@/types/editor'

export interface EditorOperationTargets {
  entries: readonly CollectionEntry[] | null
  items: AppItem[]
  collectionIds: Set<string>
}

export interface CollectionTargetIndices {
  itemsMap?: ReadonlyMap<string, AppItem>
  groupsMap?: ReadonlyMap<number, ReadonlySet<string>>
  ungroupedItemIds?: ReadonlySet<string>
}

function hasValidNodeEntries(
  scheme: Pick<HomeScheme, 'items' | 'collectionTree'>,
  nodeEntries: readonly CollectionEntry[],
  indices?: CollectionTargetIndices
): boolean {
  if (nodeEntries.length === 0) return true
  const nodes = new Set(scheme.collectionTree.value.nodes.map((node) => node.id))
  let groups: ReadonlySet<number> | null = null
  const hasGroup = (groupId: number): boolean => {
    if (indices?.groupsMap) return indices.groupsMap.has(groupId)
    groups ??= new Set(scheme.items.value.map((item) => item.groupId))
    return groups.has(groupId)
  }
  return !nodeEntries.some((entry) =>
    entry.kind === 'group'
      ? !hasGroup(entry.id)
      : entry.kind === 'collection' && entry.id !== UNCLASSIFIED && !nodes.has(entry.id)
  )
}

/** 仅判断是否存在可操作目标，避免为按钮禁用态分配完整家具列表。 */
export function hasEditorOperationTargets(
  scheme: Pick<HomeScheme, 'items' | 'collectionTree' | 'selectedEntries' | 'selectedItemIds'>,
  isItemEditable: (id: string) => boolean,
  entries?: readonly CollectionEntry[],
  indices?: CollectionTargetIndices
): boolean {
  const includeCanvasSelection = entries === undefined
  const selectedEntries = entries ?? scheme.selectedEntries.value
  const nodeEntries = selectedEntries ?? []
  if (!hasValidNodeEntries(scheme, nodeEntries, indices)) return false

  if (nodeEntries.length > 0) {
    let hasUnclassified = false
    for (const entry of nodeEntries) {
      if (entry.kind === 'group') return true
      if (entry.kind === 'collection') {
        if (entry.id !== UNCLASSIFIED) return true
        hasUnclassified = true
      } else if (entry.kind === 'ungrouped') {
        const hasUngrouped = indices?.ungroupedItemIds
          ? indices.ungroupedItemIds.size > 0
          : scheme.items.value.some((item) => item.groupId === 0)
        if (hasUngrouped) return true
      }
    }
    if (hasUnclassified) {
      const assigned = new Set<number>()
      for (const group of scheme.collectionTree.value.groups) {
        if (group.collectionId !== null) assigned.add(group.groupId)
      }
      if (indices?.groupsMap) {
        for (const groupId of indices.groupsMap.keys()) {
          if (!assigned.has(groupId)) return true
        }
      } else if (
        scheme.items.value.some((item) => item.groupId > 0 && !assigned.has(item.groupId))
      ) {
        return true
      }
    }
  }

  if (!includeCanvasSelection) return false
  for (const id of scheme.selectedItemIds.value) {
    if (isItemEditable(id)) return true
  }
  return false
}

/** 无参解析当前节点选区及额外画布家具；传入节点时严格限定范围。 */
export function resolveEditorOperationTargets(
  scheme: Pick<HomeScheme, 'items' | 'collectionTree' | 'selectedEntries' | 'selectedItemIds'>,
  isItemEditable: (id: string) => boolean,
  entries?: readonly CollectionEntry[],
  indices?: CollectionTargetIndices
): EditorOperationTargets | null {
  const includeCanvasSelection = entries === undefined
  const selectedEntries = entries ?? scheme.selectedEntries.value
  const nodeEntries = selectedEntries ?? []
  if (!hasValidNodeEntries(scheme, nodeEntries, indices)) return null

  const target =
    nodeEntries.length > 0
      ? resolveCollectionTargets(
          scheme.collectionTree.value,
          scheme.items.value,
          nodeEntries,
          indices
        )
      : { collectionIds: new Set<string>(), items: [] as AppItem[] }
  if (!includeCanvasSelection) return { ...target, entries: selectedEntries }

  const selectedIds = scheme.selectedItemIds.value
  if (nodeEntries.length === 0) {
    if (selectedIds.size === 0) {
      return { ...target, entries: selectedEntries, items: [] }
    }
    if (indices?.itemsMap && selectedIds.size === 1) {
      const id = selectedIds.values().next().value!
      const item = isItemEditable(id) ? indices.itemsMap.get(id) : undefined
      return { ...target, entries: selectedEntries, items: item ? [item] : [] }
    }
    return {
      ...target,
      entries: selectedEntries,
      items: scheme.items.value.filter(
        (item) => selectedIds.has(item.internalId) && isItemEditable(item.internalId)
      ),
    }
  }

  const nodeItems = new Set(target.items.map((item) => item.internalId))
  return {
    ...target,
    entries: selectedEntries,
    items: scheme.items.value.filter(
      (item) =>
        nodeItems.has(item.internalId) ||
        (selectedIds.has(item.internalId) && isItemEditable(item.internalId))
    ),
  }
}

export function hasOperationTargets(target: EditorOperationTargets | null): boolean {
  return !!target && (target.items.length > 0 || target.collectionIds.size > 0)
}

/** 按完整家具数据判空；只有空子集合的祖先也可一次清理。 */
export function getEmptyCollectionIds(
  tree: CollectionTree,
  items: readonly AppItem[],
  groupsMap?: ReadonlyMap<number, ReadonlySet<string>>
): string[] {
  if (tree.nodes.length === 0) return []
  const liveGroups = groupsMap ? null : new Set(items.map((item) => item.groupId))
  const nodes = new Map(tree.nodes.map((node) => [node.id, node]))
  const occupied = new Set<string>()
  for (const group of tree.groups) {
    if (groupsMap ? !groupsMap.has(group.groupId) : !liveGroups!.has(group.groupId)) continue
    for (const id of collectionAncestors(nodes, group.collectionId)) occupied.add(id)
  }
  return tree.nodes.filter((node) => !occupied.has(node.id)).map((node) => node.id)
}

function appendGroupItems(
  target: AppItem[],
  groupId: number,
  groupsMap: ReadonlyMap<number, ReadonlySet<string>>,
  itemsMap: ReadonlyMap<string, AppItem>
): void {
  const memberIds = groupsMap.get(groupId)
  if (!memberIds) return
  for (const itemId of memberIds) {
    const item = itemsMap.get(itemId)
    if (item) target.push(item)
  }
}

/** 节点操作按完整结构解析，不受画布选择、显隐、锁定、搜索或折叠状态影响。 */
export function resolveCollectionTargets(
  tree: CollectionTree,
  items: readonly AppItem[],
  entries: readonly CollectionEntry[],
  indices?: CollectionTargetIndices
) {
  if (entries.length === 0) {
    return { collectionIds: new Set<string>(), items: [] as AppItem[] }
  }

  const nodes = new Map(tree.nodes.map((node) => [node.id, node]))
  const folders = new Set(entries.filter((entry) => entry.kind === 'collection').map((e) => e.id))
  const collectionIds = new Set(
    tree.nodes
      .filter((node) => collectionAncestors(nodes, node.id).some((id) => folders.has(id)))
      .map((node) => node.id)
  )
  const groupIds = new Set(entries.filter((e) => e.kind === 'group').map((e) => e.id))
  const assignments = new Map(tree.groups.map((group) => [group.groupId, group.collectionId]))
  const includeUngrouped = entries.some((entry) => entry.kind === 'ungrouped')

  if (indices?.groupsMap && indices?.itemsMap && (!includeUngrouped || indices.ungroupedItemIds)) {
    const matchedGroupIds = new Set<number>()
    for (const id of groupIds) {
      if (indices.groupsMap.has(id)) matchedGroupIds.add(id)
    }

    if (collectionIds.size > 0) {
      for (const group of tree.groups) {
        if (
          group.collectionId &&
          collectionIds.has(group.collectionId) &&
          indices.groupsMap.has(group.groupId)
        ) {
          matchedGroupIds.add(group.groupId)
        }
      }
    }

    if (folders.has(UNCLASSIFIED)) {
      for (const groupId of indices.groupsMap.keys()) {
        if (!assignments.get(groupId)) matchedGroupIds.add(groupId)
      }
    }

    const matchedItems: AppItem[] = []
    if (matchedGroupIds.size === 1) {
      appendGroupItems(
        matchedItems,
        matchedGroupIds.values().next().value!,
        indices.groupsMap,
        indices.itemsMap
      )
    } else if (matchedGroupIds.size > 1) {
      for (const groupId of indices.groupsMap.keys()) {
        if (matchedGroupIds.has(groupId)) {
          appendGroupItems(matchedItems, groupId, indices.groupsMap, indices.itemsMap)
        }
      }
    }

    if (includeUngrouped && indices.ungroupedItemIds) {
      for (const itemId of indices.ungroupedItemIds) {
        const item = indices.itemsMap.get(itemId)
        if (item) matchedItems.push(item)
      }
    }

    return { collectionIds, items: matchedItems }
  }

  return {
    collectionIds,
    items: items.filter((item) => {
      if (item.groupId === 0) return includeUngrouped
      const parent = assignments.get(item.groupId)
      return (
        groupIds.has(item.groupId) ||
        (parent ? collectionIds.has(parent) : folders.has(UNCLASSIFIED))
      )
    }),
  }
}
