import { reconcileCollectionOrigins, remapCollectionOrigins } from '@/lib/scheme/selectionReference'
import {
  collectionAncestors,
  restrictedCollectionGroups,
  readCollectionTree,
  UNCLASSIFIED,
} from '@/lib/scheme/collectionTree'
import { transactionAffectsScene } from '@/lib/scheme/editorTransactions'
import { createEmptyClipboardData } from '@/lib/scheme/clipboardStructure'
import { defineStore } from 'pinia'
import { ref, computed, shallowRef, triggerRef, watch } from 'vue'

// 选择动作类型
export type SelectionAction = 'new' | 'add' | 'subtract' | 'intersect' | 'toggle'
// Gizmo 三种互斥变换模式；null 表示暂时隐藏操作器。
export type GizmoMode = 'translate' | 'rotate' | 'scale' | null

import type {
  AppItem,
  EditorTransaction,
  GameItem,
  GameDataFile,
  HomeScheme,
  ClosedSchemeHistory,
  ClipboardData,
} from '@/types/editor'
import type { ArchivedSchemeSnapshot } from '@/types/archive'
import type { SelectionCategoryId } from '@/types/furniture'
import type { SharedSchemeSnapshot } from '@/types/cloudScheme'
import { createGroupState, setSchemeItems } from '@/lib/scheme/groupState'
import { parseGameDataContent } from '@/lib/scheme/gameDataFormat'
import { beginPhase, endPhase, markPendingFirstFrame, recordEvent } from '@/lib/perf/renderProfiler'
import { groupMetadataInput, inheritGroupMetadata } from '@/lib/scheme/groupMetadataInheritance'
import { useTabStore } from './tabStore'
import { useI18n } from '@/composables/app/useI18n'

// 生成简单的UUID
function generateUUID(): string {
  return crypto.randomUUID()
}

function cloneItems(items: AppItem[]): AppItem[] {
  return structuredClone(items)
}

function getSnapshotMaxValues(items: AppItem[]) {
  let maxInstId = 999
  let maxGrpId = 0
  for (const item of items) {
    if (item.instanceId > maxInstId) maxInstId = item.instanceId
    if (item.groupId > maxGrpId) maxGrpId = item.groupId
  }
  return { maxInstId, maxGrpId }
}

function buildSchemeFromSharedSnapshot(
  snapshot: SharedSchemeSnapshot,
  schemeId: string
): HomeScheme {
  const newItems = cloneItems(snapshot.items)
  const { maxInstId, maxGrpId } = getSnapshotMaxValues(newItems)

  return {
    id: schemeId,
    name: ref(snapshot.name),
    filePath: ref(snapshot.filePath),
    lastModified: ref(snapshot.lastModified),
    source: ref('cloud'),
    cloudRoomCode: ref(undefined),
    items: shallowRef(newItems),
    selectedItemIds: shallowRef(new Set()),
    maxInstanceId: ref(maxInstId),
    maxGroupId: ref(maxGrpId),
    currentViewConfig: ref(undefined),
    viewState: ref(undefined),
    ...createGroupState(snapshot),
    collectionsSupported: ref(false),
    groupOrigins: shallowRef(new Map(snapshot.groupOrigins)),
    history: shallowRef(undefined),
  }
}

export const useEditorStore = defineStore('editor', () => {
  const { t } = useI18n()
  const tabStore = useTabStore()

  // 多方案状态 - 使用 ShallowRef 优化列表性能
  const schemes = shallowRef<HomeScheme[]>([])

  // 全局剪贴板（支持跨方案复制粘贴）- 使用 ShallowRef
  const clipboardRef = shallowRef<ClipboardData>(createEmptyClipboardData())

  // 关闭方案历史记录（最多保留10条）
  const MAX_CLOSED_HISTORY = 10
  const closedSchemesHistory = ref<ClosedSchemeHistory[]>([])

  // 当前工具状态
  const currentTool = ref<'select' | 'hand'>('select')
  // 选择模式：方块/套索
  const selectionMode = ref<'box' | 'lasso'>('box')
  // 选择行为：新选区/加选/减选/交叉/切换
  const selectionAction = ref<'new' | 'add' | 'subtract' | 'intersect' | 'toggle'>('new')
  // 会话级选择行为：仅影响后续选择，不改变分组、当前选区或历史。
  const autoExpandGroupSelection = ref(true)
  // 会话级选择过滤：null 允许全部类别，空 Set 不允许任何类别；不随方案持久化。
  const selectionCategoryIds = shallowRef<ReadonlySet<SelectionCategoryId> | null>(null)
  // Gizmo 模式：平移/旋转/缩放/不显示
  const gizmoMode = ref<GizmoMode>('translate')

  const activeSchemeId = computed(() => {
    const activeTab = tabStore.activeTab
    return activeTab?.type === 'scheme' ? (activeTab.schemeId ?? null) : null
  })

  // 计算属性：当前激活的方案
  const activeScheme = computed(
    () => schemes.value.find((s) => s.id === activeSchemeId.value) ?? null
  )

  function getSchemeById(schemeId: string) {
    return schemes.value.find((scheme) => scheme.id === schemeId) ?? null
  }

  function getCloudSchemeByRoomCode(roomCode: string) {
    return (
      schemes.value.find(
        (scheme) => scheme.source.value === 'cloud' && scheme.cloudRoomCode.value === roomCode
      ) ?? null
    )
  }

  function createMapProxyFactory<K, V>(backing: Map<K, V>) {
    const boundMethods: Record<PropertyKey, unknown> = {
      get: backing.get.bind(backing),
      has: backing.has.bind(backing),
      forEach: backing.forEach.bind(backing),
      keys: backing.keys.bind(backing),
      values: backing.values.bind(backing),
      entries: backing.entries.bind(backing),
      [Symbol.iterator]: backing[Symbol.iterator].bind(backing),
    }

    const handler: ProxyHandler<Map<K, V>> = {
      get(target, prop) {
        if (prop === 'size') return target.size
        if (prop in boundMethods) return boundMethods[prop]
        const value = Reflect.get(target, prop, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }

    return () => new Proxy(backing, handler)
  }

  // 性能优化：增量维护 itemId -> item 与 itemId -> index 映射。
  // 变换/染色等小批量更新仅差量改写变动槽位，并通过轻量 Proxy 返回新引用以保持 Vue 3.4+ 响应传播。
  const backingItemsMap = new Map<string, AppItem>()
  const backingItemIndexById = new Map<string, number>()
  const nextItemsMapView = createMapProxyFactory(backingItemsMap)
  const nextItemIndexView = createMapProxyFactory(backingItemIndexById)
  let lastItemsSchemeId: string | null = null
  let lastItemsList: readonly AppItem[] | null = null
  let lastItemsLength = -1

  function adjustCount(counts: Map<number, number>, gameId: number, delta: 1 | -1) {
    const count = (counts.get(gameId) ?? 0) + delta
    if (count === 0) counts.delete(gameId)
    else counts.set(gameId, count)
  }

  function rebuildItemsIndex(list: readonly AppItem[]) {
    const counts = new Map<number, number>()
    backingItemsMap.clear()
    backingItemIndexById.clear()

    for (let i = 0, len = list.length; i < len; i++) {
      const item = list[i]!
      backingItemsMap.set(item.internalId, item)
      backingItemIndexById.set(item.internalId, i)
      adjustCount(counts, item.gameId, 1)
    }
    return counts
  }

  const itemsIndex = computed<{
    map: Map<string, AppItem>
    indexById: ReadonlyMap<string, number>
    counts: ReadonlyMap<number, number>
  }>((previous) => {
    const scheme = activeScheme.value
    const schemeId = scheme?.id ?? null
    const list = scheme?.items.value ?? []

    if (previous && schemeId === lastItemsSchemeId && lastItemsList !== null) {
      if (list === lastItemsList) {
        if (list.length === lastItemsLength && backingItemsMap.size === list.length) {
          return previous
        }
      } else if (list.length >= lastItemsList.length) {
        const prevLen = lastItemsList.length
        const addedCount = list.length - prevLen
        const maxPatchBudget = list.length >> 1
        const changedIndices: number[] = []
        let exceededBudget = addedCount > maxPatchBudget

        if (!exceededBudget) {
          for (let i = 0; i < prevLen; i++) {
            if (lastItemsList[i] !== list[i]) {
              changedIndices.push(i)
              if (changedIndices.length + addedCount > maxPatchBudget) {
                exceededBudget = true
                break
              }
            }
          }
        }

        if (!exceededBudget) {
          if (changedIndices.length === 0 && addedCount === 0) {
            lastItemsList = list
            return previous
          }

          // 仅增删或替换家具时复制种类计数，纯变换不触发负载汇总。
          let counts: Map<number, number> | undefined
          for (let j = 0; j < changedIndices.length; j++) {
            const idx = changedIndices[j]!
            const prevItem = lastItemsList[idx]!
            const nextItem = list[idx]!
            if (prevItem.gameId !== nextItem.gameId) {
              counts ??= new Map(previous.counts)
              adjustCount(counts, prevItem.gameId, -1)
              adjustCount(counts, nextItem.gameId, 1)
            }
            if (prevItem.internalId !== nextItem.internalId) {
              backingItemsMap.delete(prevItem.internalId)
              backingItemIndexById.delete(prevItem.internalId)
            }
          }

          for (let j = 0; j < changedIndices.length; j++) {
            const idx = changedIndices[j]!
            const nextItem = list[idx]!
            backingItemsMap.set(nextItem.internalId, nextItem)
            backingItemIndexById.set(nextItem.internalId, idx)
          }

          for (let i = prevLen, len = list.length; i < len; i++) {
            const nextItem = list[i]!
            counts ??= new Map(previous.counts)
            adjustCount(counts, nextItem.gameId, 1)
            backingItemsMap.set(nextItem.internalId, nextItem)
            backingItemIndexById.set(nextItem.internalId, i)
          }

          lastItemsList = list
          lastItemsLength = list.length
          return {
            map: nextItemsMapView(),
            indexById: nextItemIndexView(),
            counts: counts ?? previous.counts,
          }
        }
      } else {
        // 仅尾部截断（如撤销粘贴）时直接删除尾部条目，其余情况全量重建以保持 index 一致。
        let samePrefix = true
        for (let i = 0, len = list.length; i < len; i++) {
          if (lastItemsList[i] !== list[i]) {
            samePrefix = false
            break
          }
        }

        if (samePrefix) {
          const counts = new Map(previous.counts)
          for (let i = list.length, prevLen = lastItemsList.length; i < prevLen; i++) {
            const removed = lastItemsList[i]!
            adjustCount(counts, removed.gameId, -1)
            backingItemsMap.delete(removed.internalId)
            backingItemIndexById.delete(removed.internalId)
          }

          lastItemsList = list
          lastItemsLength = list.length
          return { map: nextItemsMapView(), indexById: nextItemIndexView(), counts }
        }
      }
    }

    const counts = rebuildItemsIndex(list)
    lastItemsSchemeId = schemeId
    lastItemsList = list
    lastItemsLength = list.length
    return { map: nextItemsMapView(), indexById: nextItemIndexView(), counts }
  })

  const furnitureCounts = computed<ReadonlyMap<number, number>>((previous) => {
    const counts = itemsIndex.value.counts
    if (!previous || previous === counts || previous.size !== counts.size) return counts
    // 大批量变换可能触发全量重建，但不改变家具数量。
    for (const [id, count] of counts) {
      if (previous.get(id) !== count) return counts
    }
    return previous
  })
  const itemsMap = computed<Map<string, AppItem>>(() => itemsIndex.value.map)
  const itemIndexById = computed<ReadonlyMap<string, number>>(() => itemsIndex.value.indexById)

  // 性能优化：建立 groupId -> itemIds 的索引映射（仅当物品增删或分组关系变化时重建，纯变换/染色保持原引用）
  let lastGroupIndexSchemeId: string | null = null
  let lastGroupIndexList: readonly AppItem[] | null = null
  const groupIndex = computed<{ groups: Map<number, Set<string>>; ungrouped: Set<string> }>(
    (previous) => {
      const scheme = activeScheme.value
      const schemeId = scheme?.id ?? null
      const list = scheme?.items.value ?? []

      if (
        previous &&
        schemeId === lastGroupIndexSchemeId &&
        lastGroupIndexList !== null &&
        list.length === lastGroupIndexList.length
      ) {
        let sameMembership = true
        for (let i = 0, len = list.length; i < len; i++) {
          const prevItem = lastGroupIndexList[i]!
          const nextItem = list[i]!
          if (prevItem === nextItem) continue
          if (
            prevItem.internalId !== nextItem.internalId ||
            Math.max(0, prevItem.groupId) !== Math.max(0, nextItem.groupId)
          ) {
            sameMembership = false
            break
          }
        }
        if (sameMembership) {
          lastGroupIndexList = list
          return previous
        }
      }

      const map = new Map<number, Set<string>>()
      const ungrouped = new Set<string>()
      for (const item of list) {
        const gid = item.groupId
        if (gid > 0) {
          let group = map.get(gid)
          if (!group) {
            group = new Set()
            map.set(gid, group)
          }
          group.add(item.internalId)
        } else ungrouped.add(item.internalId)
      }

      lastGroupIndexSchemeId = schemeId
      lastGroupIndexList = list
      return { groups: map, ungrouped }
    }
  )
  const groupsMap = computed(() => groupIndex.value.groups)
  const ungroupedItemIds = computed(() => groupIndex.value.ungrouped)
  const collectionIndices = computed(() => ({
    itemsMap: itemsMap.value,
    groupsMap: groupsMap.value,
    ungroupedItemIds: ungroupedItemIds.value,
  }))

  const selectedItems = computed<AppItem[]>(() => {
    const scheme = activeScheme.value
    if (!scheme) return []
    const ids = scheme.selectedItemIds.value
    if (ids.size === 0) return []
    const map = itemsMap.value
    const result: AppItem[] = []
    for (const id of ids) {
      const item = map.get(id)
      if (item) result.push(item)
    }
    return result
  })

  const selectedCountByGroup = computed<ReadonlyMap<number, number>>(() => {
    const counts = new Map<number, number>()
    const scheme = activeScheme.value
    if (!scheme) return counts
    const ids = scheme.selectedItemIds.value
    if (ids.size === 0) return counts
    const map = itemsMap.value
    for (const id of ids) {
      const item = map.get(id)
      if (!item) continue
      const groupId = Math.max(0, item.groupId)
      counts.set(groupId, (counts.get(groupId) ?? 0) + 1)
    }
    return counts
  })

  function effectiveRestrictions(
    kind: 'hidden' | 'locked',
    previous?: ReadonlySet<number>
  ): ReadonlySet<number> {
    const scheme = activeScheme.value
    const own = kind === 'hidden' ? scheme?.hiddenGroupIds.value : scheme?.lockedGroupIds.value
    const inherited = scheme
      ? restrictedCollectionGroups(
          scheme.collectionTree.value,
          kind === 'hidden' ? scheme.hiddenCollectionIds.value : scheme.lockedCollectionIds.value,
          groupsMap.value.keys()
        )
      : new Set<number>()
    const next = new Set([...(own ?? []), ...inherited])
    return previous && previous.size === next.size && [...next].every((id) => previous.has(id))
      ? previous
      : next
  }
  const effectiveHiddenGroupIds = computed<ReadonlySet<number>>((previous) =>
    effectiveRestrictions('hidden', previous)
  )
  const effectiveLockedGroupIds = computed<ReadonlySet<number>>((previous) =>
    effectiveRestrictions('locked', previous)
  )

  function setCollectionRestriction(
    collectionId: string,
    kind: 'hidden' | 'locked',
    enabled: boolean
  ) {
    const scheme = activeScheme.value
    if (
      !scheme ||
      (collectionId !== UNCLASSIFIED &&
        !scheme.collectionTree.value.nodes.some((node) => node.id === collectionId))
    )
      return
    const state = kind === 'hidden' ? scheme.hiddenCollectionIds : scheme.lockedCollectionIds
    if (state.value.has(collectionId) === enabled) return
    const ids = new Set(state.value)
    if (enabled) ids.add(collectionId)
    else ids.delete(collectionId)
    state.value = ids
    triggerSelectionUpdate()
  }

  function getVisibleItems(scheme: HomeScheme): AppItem[] {
    const hiddenOwn = scheme.hiddenGroupIds.value
    const hiddenCols = scheme.hiddenCollectionIds.value
    if (hiddenOwn.size === 0 && hiddenCols.size === 0) return scheme.items.value
    const allGroups = new Set(scheme.items.value.map((item) => Math.max(0, item.groupId)))
    const hidden = new Set<number>([
      ...hiddenOwn,
      ...restrictedCollectionGroups(scheme.collectionTree.value, hiddenCols, allGroups),
    ])
    if (hidden.size === 0) return scheme.items.value
    return scheme.items.value.filter((item) => !hidden.has(Math.max(0, item.groupId)))
  }

  function getEditableItemIds(scheme: HomeScheme): Set<string> {
    const allGroups = scheme.items.value.map((item) => Math.max(0, item.groupId))
    const excluded = new Set([
      ...scheme.hiddenGroupIds.value,
      ...scheme.lockedGroupIds.value,
      ...restrictedCollectionGroups(
        scheme.collectionTree.value,
        scheme.hiddenCollectionIds.value,
        allGroups
      ),
      ...restrictedCollectionGroups(
        scheme.collectionTree.value,
        scheme.lockedCollectionIds.value,
        allGroups
      ),
    ])
    return new Set(
      scheme.items.value
        .filter((item) => !excluded.has(Math.max(0, item.groupId)))
        .map((item) => item.internalId)
    )
  }

  function isItemVisible(itemId: string): boolean {
    const item = itemsMap.value.get(itemId)
    return !!item && !effectiveHiddenGroupIds.value.has(Math.max(0, item.groupId))
  }

  function isItemEditable(itemId: string): boolean {
    const item = itemsMap.value.get(itemId)
    if (!item) return false
    const groupId = Math.max(0, item.groupId)
    return (
      !effectiveHiddenGroupIds.value.has(groupId) && !effectiveLockedGroupIds.value.has(groupId)
    )
  }

  // 渲染器及其异步任务共用同一份可见范围（仅依赖分组归属与隐藏集合，纯位移/染色编辑零重算）。
  const renderItemIds = computed<ReadonlySet<string> | null>((previous) => {
    const hidden = effectiveHiddenGroupIds.value
    if (!hidden.size) return null

    const groups = groupsMap.value
    const ungrouped = ungroupedItemIds.value
    let hasHiddenItem = false
    for (const id of hidden) {
      const size = id === 0 ? ungrouped.size : (groups.get(id)?.size ?? 0)
      if (size > 0) {
        hasHiddenItem = true
        break
      }
    }
    if (!hasHiddenItem) return null

    const next = new Set<string>()
    if (!hidden.has(0)) {
      for (const id of ungrouped) next.add(id)
    }
    for (const [gid, members] of groups) {
      if (hidden.has(gid)) continue
      for (const id of members) next.add(id)
    }
    return previous && previous.size === next.size && [...next].every((id) => previous.has(id))
      ? previous
      : next
  })

  const hiddenGroupCount = computed(
    () => [...groupsMap.value.keys()].filter((id) => effectiveHiddenGroupIds.value.has(id)).length
  )
  const hiddenItemCount = computed(() => {
    const hidden = effectiveHiddenGroupIds.value
    if (hidden.size === 0) return 0
    const groups = groupsMap.value
    let total = 0
    for (const id of hidden) {
      total += id === 0 ? ungroupedItemIds.value.size : (groups.get(id)?.size ?? 0)
    }
    return total
  })

  /** 更新现有个人显隐状态，实现仅显示指定条目。 */
  function showOnly(
    entry: { kind: 'group' | 'ungrouped'; id: number } | { kind: 'collection'; id: string }
  ) {
    const scheme = activeScheme.value
    if (!scheme) return
    const tree = scheme.collectionTree.value
    if (entry.kind === 'ungrouped') {
      if (!ungroupedItemIds.value.size) return
    } else if (
      entry.kind === 'group'
        ? !groupsMap.value.has(entry.id)
        : entry.id !== UNCLASSIFIED && !tree.nodes.some((node) => node.id === entry.id)
    )
      return
    const assignments = new Map(tree.groups.map((group) => [group.groupId, group.collectionId]))
    const nodes = new Map(tree.nodes.map((node) => [node.id, node]))
    const path = new Set(
      collectionAncestors(
        nodes,
        entry.kind === 'collection' ? entry.id : (assignments.get(entry.id) ?? null)
      )
    )
    const hiddenCollections = new Set(scheme.hiddenCollectionIds.value)
    const hiddenGroups = new Set(scheme.hiddenGroupIds.value)
    const onlyUnclassified = entry.kind === 'collection' && entry.id === UNCLASSIFIED
    const inUnclassified =
      onlyUnclassified || (entry.kind === 'group' && !assignments.get(entry.id))
    if (inUnclassified) hiddenCollections.delete(UNCLASSIFIED)
    for (const id of path) hiddenCollections.delete(id)
    // 在分支根节点隐藏目标路径之外的分支，并保留后代状态，
    // 便于之后按住 Alt 点击时显示其他分支，且不清除其子节点设置。
    for (const node of tree.nodes) {
      if (
        !path.has(node.id) &&
        (node.parentId === null || path.has(node.parentId)) &&
        !(entry.kind === 'collection' && node.parentId === entry.id)
      )
        hiddenCollections.add(node.id)
    }
    for (const id of groupsMap.value.keys()) {
      const parent = assignments.get(id) ?? null
      // 未分类也是一个分支：目标在外部时只隐藏整个分支，不改写组自身的显隐。
      if (parent === null && !inUnclassified) {
        hiddenCollections.add(UNCLASSIFIED)
        continue
      }
      if (entry.kind === 'group' && id === entry.id) hiddenGroups.delete(id)
      else if (
        !(onlyUnclassified && parent === null) &&
        (parent === null || path.has(parent)) &&
        !(entry.kind === 'collection' && parent === entry.id)
      )
        hiddenGroups.add(id)
    }
    // 组 ID 0 表示未分组类别，不作为目录树节点。
    if (entry.kind === 'ungrouped') hiddenGroups.delete(0)
    else hiddenGroups.add(0)
    const changedGroups =
      hiddenGroups.size !== scheme.hiddenGroupIds.value.size ||
      [...hiddenGroups].some((id) => !scheme.hiddenGroupIds.value.has(id))
    const changedCollections =
      hiddenCollections.size !== scheme.hiddenCollectionIds.value.size ||
      [...hiddenCollections].some((id) => !scheme.hiddenCollectionIds.value.has(id))
    if (!changedGroups && !changedCollections) return
    if (changedCollections) scheme.hiddenCollectionIds.value = hiddenCollections
    if (changedGroups) scheme.hiddenGroupIds.value = hiddenGroups
    triggerSelectionUpdate()
  }

  function setGroupHidden(groupId: number, hidden: boolean) {
    const scheme = activeScheme.value
    if (!scheme || (groupId === 0 ? !ungroupedItemIds.value.size : !groupsMap.value.has(groupId)))
      return
    if (scheme.hiddenGroupIds.value.has(groupId) === hidden) return
    const ids = new Set(scheme.hiddenGroupIds.value)
    if (hidden) ids.add(groupId)
    else ids.delete(groupId)
    scheme.hiddenGroupIds.value = ids
    triggerSelectionUpdate()
  }

  function setGroupLocked(groupId: number, locked: boolean) {
    const scheme = activeScheme.value
    if (!scheme || (groupId === 0 ? !ungroupedItemIds.value.size : !groupsMap.value.has(groupId)))
      return
    if (scheme.lockedGroupIds.value.has(groupId) === locked) return
    const ids = new Set(scheme.lockedGroupIds.value)
    if (locked) ids.add(groupId)
    else ids.delete(groupId)
    scheme.lockedGroupIds.value = ids
    triggerSelectionUpdate()
  }

  function showAllGroups() {
    if (
      activeScheme.value &&
      (activeScheme.value.hiddenGroupIds.value.size ||
        activeScheme.value.hiddenCollectionIds.value.size)
    ) {
      activeScheme.value.hiddenGroupIds.value = new Set()
      activeScheme.value.hiddenCollectionIds.value = new Set()
      triggerSelectionUpdate()
    }
  }

  function unlockAllGroups() {
    const scheme = activeScheme.value
    if (!scheme || (!scheme.lockedGroupIds.value.size && !scheme.lockedCollectionIds.value.size))
      return
    scheme.lockedGroupIds.value = new Set()
    scheme.lockedCollectionIds.value = new Set()
    triggerSelectionUpdate()
  }

  function constrainSelectionToEditable() {
    const scheme = activeScheme.value
    if (!scheme) return false
    let changed = false
    const current = scheme.selectedItemIds.value
    for (const id of current) {
      if (!isItemEditable(id)) {
        current.delete(id)
        changed = true
      }
    }
    return changed
  }

  // 场景内容版本号：任何已提交的物品变更都统一触发 full rebuild。
  // 拖拽过程中的临时预览仍走实例矩阵直写，但提交后的持久状态只认 sceneVersion。
  const sceneVersion = ref(0)
  // 所有方案内容的持久化通知；后台编辑不使当前视口重建或取消加载。
  const workspaceVersion = ref(0)
  // 按方案独立递增的版本号，使后台并发编辑不受前台或其他方案编辑干扰。
  const schemeVersions = new WeakMap<HomeScheme, number>()

  function getSchemeVersion(schemeId: string): number {
    const scheme = getSchemeById(schemeId)
    return scheme ? (schemeVersions.get(scheme) ?? 0) : 0
  }
  const renderChanges: Array<{
    from: number
    to: number
    schemeId: string
    items: Map<string, AppItem | null>
  }> = []

  function recordRenderTransaction(transaction: EditorTransaction, fromVersion: number) {
    if (transaction.schemeId !== activeScheme.value?.id) return
    if (!transactionAffectsScene(transaction)) return
    if (sceneVersion.value === fromVersion) triggerSceneUpdate()
    const items = new Map<string, AppItem | null>()
    for (const operation of transaction.ops) {
      switch (operation.type) {
        case 'patch_items':
          for (const change of operation.changes) items.set(change.itemId, change.after)
          break
        case 'add_items':
          for (const item of operation.items) items.set(item.internalId, item)
          break
        case 'remove_items':
          for (const item of operation.items) items.set(item.internalId, null)
          break
      }
    }
    renderChanges.push({
      from: fromVersion,
      to: sceneVersion.value,
      schemeId: transaction.schemeId,
      items,
    })
    if (renderChanges.length > 128) renderChanges.shift()
  }

  function getRenderChanges(schemeId: string, fromVersion: number) {
    const items = new Map<string, AppItem | null>()
    let through = fromVersion
    for (const change of renderChanges) {
      if (change.to <= through) continue
      if (change.from !== through || change.schemeId !== schemeId) return null
      for (const [id, item] of change.items) items.set(id, item)
      through = change.to
    }
    return through === sceneVersion.value ? items : null
  }
  // 选择状态版本号，用于低开销监听选中变化
  const selectionVersion = ref(0)
  // 历史栈版本号：undo/redo 会原地修改 history.value，用此版本号驱动撤销/重做按钮的 enabled 更新
  const historyVersion = ref(0)
  const transactionVersion = ref(0)
  const pendingTransactions = shallowRef<EditorTransaction[]>([])

  // 手动触发更新的方法
  function triggerSceneUpdate(scheme = activeScheme.value) {
    if (scheme) {
      triggerRef(scheme.items)
      if (scheme === activeScheme.value && constrainSelectionToEditable()) {
        triggerSelectionUpdate()
      }
      schemeVersions.set(scheme, (schemeVersions.get(scheme) ?? 0) + 1)
      workspaceVersion.value++
      if (scheme === activeScheme.value) sceneVersion.value++
    }
  }

  function triggerSelectionUpdate() {
    if (activeScheme.value) {
      constrainSelectionToEditable()
      triggerRef(activeScheme.value.selectedItemIds)
      selectionVersion.value++
    }
  }

  function triggerHistoryUpdate() {
    if (activeScheme.value) {
      historyVersion.value++
    }
  }

  function enqueuePendingTransaction(transaction: EditorTransaction) {
    pendingTransactions.value = [...pendingTransactions.value, transaction]
    transactionVersion.value++
  }

  function peekPendingTransaction(schemeId: string) {
    return (
      pendingTransactions.value.find((transaction) => transaction.schemeId === schemeId) ?? null
    )
  }

  function acknowledgePendingTransaction(transactionId: string) {
    const nextTransactions = pendingTransactions.value.filter(
      (transaction) => transaction.id !== transactionId
    )

    if (nextTransactions.length !== pendingTransactions.value.length) {
      pendingTransactions.value = nextTransactions
      transactionVersion.value++
    }
  }

  function clearPendingTransactions(schemeId?: string) {
    if (!schemeId) {
      if (pendingTransactions.value.length > 0) {
        pendingTransactions.value = []
        transactionVersion.value++
      }
      return
    }

    const nextTransactions = pendingTransactions.value.filter(
      (transaction) => transaction.schemeId !== schemeId
    )

    if (nextTransactions.length !== pendingTransactions.value.length) {
      pendingTransactions.value = nextTransactions
      transactionVersion.value++
    }
  }

  // ========== 方案管理 ==========

  // 方案管理：创建新方案
  function createScheme(name?: string, options?: { activate?: boolean }): string {
    const newScheme: HomeScheme = {
      id: generateUUID(),
      name: ref(name || t('scheme.unnamed')),
      filePath: ref(undefined),
      lastModified: ref(undefined),
      source: ref('local'),
      cloudRoomCode: ref(undefined),
      items: shallowRef([]),
      selectedItemIds: shallowRef(new Set()),
      maxInstanceId: ref(999), // 初始值，首个物品将从 1000 开始
      maxGroupId: ref(0), // 初始值，首个组将从 1 开始
      currentViewConfig: ref(undefined),
      viewState: ref(undefined),
      ...createGroupState(),
      groupOrigins: shallowRef(new Map()),
      history: shallowRef(undefined),
    }

    schemes.value = [...schemes.value, newScheme]

    // 同步到 TabStore；后台创建时传入 { activate: false } 不切换当前激活标签。
    tabStore.openSchemeTab(newScheme.id, newScheme.name.value, options)

    return newScheme.id
  }

  // 导入JSON为新方案
  async function importJSONAsScheme(
    fileContent: string,
    fileName: string,
    fileLastModified?: number,
    options?: {
      /** 直接指定方案 id；用于恢复误关闭的方案时复用原 id，避免历史目录里出现重复文件 */
      schemeId?: string
      /** 仅游戏文件导入显式传入；历史、方案码等入口不自动继承。 */
      inheritGroupsFromSchemeId?: string
    }
  ): Promise<{
    success: boolean
    schemeId?: string
    error?: string
    inheritedGroupCount?: number
  }> {
    try {
      const importStart = beginPhase('scheme.import')
      const parseStart = beginPhase('scheme.parse')
      const data = parseGameDataContent(fileContent)
      endPhase('scheme.parse', parseStart)

      // 转换为内部数据格式（允许空数组，创建空白方案）
      const newItems: AppItem[] = data.items.map((gameItem: GameItem) => {
        const { Location, Rotation, GroupID, ItemID, InstanceID, ...others } = gameItem
        return {
          internalId: generateUUID(),
          gameId: ItemID,
          instanceId: InstanceID,
          x: Location.X,
          y: Location.Y,
          z: Location.Z,
          rotation: {
            x: Rotation.Roll,
            y: Rotation.Pitch,
            z: Rotation.Yaw,
          },
          groupId: GroupID,
          extra: others,
        }
      })

      // 计算导入数据的最大 InstanceID 和 GroupID
      let maxInstId = 999
      let maxGrpId = 0
      for (const item of newItems) {
        if (item.instanceId > maxInstId) maxInstId = item.instanceId
        if (item.groupId > maxGrpId) maxGrpId = item.groupId
      }

      const importedName = data.name ?? ''
      const schemeName = importedName || t('scheme.defaultName', { n: schemes.value.length + 1 })

      // 创建新方案；指定了 id 且当前未被占用时复用它（关闭的方案已从 schemes 移除，通常可用）
      const newScheme: HomeScheme = {
        id:
          options?.schemeId && !getSchemeById(options.schemeId) ? options.schemeId : generateUUID(),
        name: ref(schemeName),
        source: ref('local'),
        cloudRoomCode: ref(undefined),
        filePath: ref(fileName),
        items: shallowRef(newItems),
        selectedItemIds: shallowRef(new Set()),
        maxInstanceId: ref(maxInstId), // 记录导入的最大 InstanceID
        maxGroupId: ref(maxGrpId), // 记录导入的最大 GroupID
        lastModified: ref(fileLastModified),
        currentViewConfig: ref(undefined),
        viewState: ref(undefined),
        ...createGroupState(),
        groupOrigins: shallowRef(new Map()),
        history: shallowRef(undefined),
      }

      const source = options?.inheritGroupsFromSchemeId
        ? getSchemeById(options.inheritGroupsFromSchemeId)
        : null
      const inherited =
        source && inheritGroupMetadata(groupMetadataInput(source), groupMetadataInput(newScheme))
      if (inherited) {
        newScheme.collectionTree.value = inherited.collectionTree
        newScheme.groupOrigins.value = new Map(inherited.groupOrigins)
      }

      schemes.value = [...schemes.value, newScheme]

      // 同步到 TabStore
      tabStore.openSchemeTab(newScheme.id, newScheme.name.value)
      const importMs = endPhase('scheme.import', importStart)
      recordEvent('scheme.import', importMs, { itemCount: newItems.length, name: schemeName })
      markPendingFirstFrame('scheme.import')

      return {
        success: true,
        schemeId: newScheme.id,
        inheritedGroupCount: inherited?.changedGroupCount,
      }
    } catch (error) {
      console.error('Failed to import JSON:', error)
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error' }
    }
  }

  function openArchivedSchemeSnapshot(
    snapshot: ArchivedSchemeSnapshot,
    options?: {
      archiveEntryId?: string
      archiveName?: string
      /** 直接指定方案 id；用于方案历史复用原 id，保证再次写入仍命中同一个文件 */
      schemeId?: string
    }
  ): string {
    // 直接复用归档条目 id / 云房间码作为方案 id：确定性 id 让重复打开命中同一方案，
    // 不需要任何前缀——全项目从不解析 id 的格式。
    const schemeId = options?.schemeId ?? options?.archiveEntryId ?? generateUUID()
    const existing = getSchemeById(schemeId)

    if (existing) {
      tabStore.openSchemeTab(existing.id, existing.name.value)
      return existing.id
    }

    const newItems = cloneItems(snapshot.items)
    const { maxInstId, maxGrpId } = getSnapshotMaxValues(newItems)

    const newScheme: HomeScheme = {
      id: schemeId,
      name: ref(options?.archiveName || snapshot.name || t('scheme.unnamed')),
      filePath: ref(snapshot.filePath),
      lastModified: ref(snapshot.lastModified),
      source: ref('local'),
      cloudRoomCode: ref(undefined),
      items: shallowRef(newItems),
      selectedItemIds: shallowRef(new Set()),
      maxInstanceId: ref(maxInstId),
      maxGroupId: ref(maxGrpId),
      currentViewConfig: ref(snapshot.currentViewConfig),
      viewState: ref(snapshot.viewState),
      ...createGroupState(snapshot),
      groupOrigins: shallowRef(new Map(snapshot.groupOrigins)),
      history: shallowRef(undefined),
    }

    schemes.value = [...schemes.value, newScheme]
    tabStore.openSchemeTab(newScheme.id, newScheme.name.value)
    return newScheme.id
  }

  function normalizeSchemeAsCloudRoom(
    schemeId: string,
    roomCode: string,
    options?: { resetHistory?: boolean }
  ) {
    const targetSchemeId = roomCode
    const scheme = getSchemeById(schemeId)
    if (!scheme) return null

    if (options?.resetHistory) {
      scheme.history.value = undefined
      triggerHistoryUpdate()
    }

    scheme.source.value = 'cloud'
    scheme.cloudRoomCode.value = roomCode

    if (scheme.id === targetSchemeId) {
      tabStore.replaceSchemeTabId(scheme.id, targetSchemeId, scheme.name.value)
      return targetSchemeId
    }

    const existingTargetScheme = getSchemeById(targetSchemeId)
    if (existingTargetScheme) {
      schemes.value = schemes.value.filter((current) => current.id !== schemeId)
      clearPendingTransactions(schemeId)

      if (clipboardRef.value.sourceSchemeId === schemeId) {
        clipboardRef.value = {
          ...clipboardRef.value,
          sourceSchemeId: targetSchemeId,
        }
      }

      tabStore.replaceSchemeTabId(schemeId, targetSchemeId, existingTargetScheme.name.value)
      return targetSchemeId
    }

    const normalizedScheme: HomeScheme = {
      id: targetSchemeId,
      name: scheme.name,
      filePath: scheme.filePath,
      lastModified: scheme.lastModified,
      source: scheme.source,
      cloudRoomCode: scheme.cloudRoomCode,
      items: scheme.items,
      selectedItemIds: scheme.selectedItemIds,
      selectedEntries: scheme.selectedEntries,
      maxInstanceId: scheme.maxInstanceId,
      maxGroupId: scheme.maxGroupId,
      currentViewConfig: scheme.currentViewConfig,
      viewState: scheme.viewState,
      collectionTree: scheme.collectionTree,
      collapsedCollectionIds: scheme.collapsedCollectionIds,
      hiddenCollectionIds: scheme.hiddenCollectionIds,
      lockedCollectionIds: scheme.lockedCollectionIds,
      activeCollectionId: scheme.activeCollectionId,
      collectionsSupported: scheme.collectionsSupported,
      hiddenGroupIds: scheme.hiddenGroupIds,
      lockedGroupIds: scheme.lockedGroupIds,
      activeGroupId: scheme.activeGroupId,
      groupOrigins: scheme.groupOrigins,
      history: scheme.history,
    }

    schemes.value = schemes.value.map((current) =>
      current.id === schemeId ? normalizedScheme : current
    )

    let transactionsChanged = false
    const nextTransactions = pendingTransactions.value.map((transaction) => {
      if (transaction.schemeId !== schemeId) {
        return transaction
      }

      transactionsChanged = true
      return {
        ...transaction,
        schemeId: targetSchemeId,
      }
    })

    if (transactionsChanged) {
      pendingTransactions.value = nextTransactions
      transactionVersion.value++
    }

    if (clipboardRef.value.sourceSchemeId === schemeId) {
      clipboardRef.value = {
        ...clipboardRef.value,
        sourceSchemeId: targetSchemeId,
      }
    }

    tabStore.replaceSchemeTabId(schemeId, targetSchemeId, scheme.name.value)
    return targetSchemeId
  }

  function openCloudSchemeSnapshot(snapshot: SharedSchemeSnapshot, roomCode: string): string {
    const schemeId = roomCode
    const existing = getSchemeById(schemeId)

    if (existing) {
      replaceSchemeSnapshot(schemeId, snapshot, { preserveViewState: true })
      tabStore.openSchemeTab(existing.id, existing.name.value)
      return existing.id
    }

    const legacyScheme = getCloudSchemeByRoomCode(roomCode)
    if (legacyScheme) {
      const normalizedSchemeId = normalizeSchemeAsCloudRoom(legacyScheme.id, roomCode)
      if (normalizedSchemeId) {
        replaceSchemeSnapshot(normalizedSchemeId, snapshot, { preserveViewState: true })
        const normalizedScheme = getSchemeById(normalizedSchemeId)
        if (normalizedScheme) {
          tabStore.openSchemeTab(normalizedScheme.id, normalizedScheme.name.value)
          return normalizedScheme.id
        }
      }
    }

    const newScheme = buildSchemeFromSharedSnapshot(snapshot, schemeId)
    newScheme.cloudRoomCode.value = roomCode
    schemes.value = [...schemes.value, newScheme]
    tabStore.openSchemeTab(newScheme.id, newScheme.name.value)
    return newScheme.id
  }

  function setSchemeCloudMeta(
    schemeId: string,
    meta: {
      source: 'local' | 'cloud'
      cloudRoomCode?: string
    }
  ) {
    const scheme = getSchemeById(schemeId)
    if (!scheme) return false

    scheme.source.value = meta.source
    scheme.cloudRoomCode.value = meta.source === 'cloud' ? meta.cloudRoomCode : undefined
    return true
  }

  function replaceSchemeSnapshot(
    schemeId: string,
    snapshot: SharedSchemeSnapshot,
    options?: {
      preserveViewState?: boolean
    }
  ) {
    const scheme = getSchemeById(schemeId)
    if (!scheme) return false

    const collectionTree = readCollectionTree(snapshot.collectionTree)
    scheme.name.value = snapshot.name
    scheme.filePath.value = snapshot.filePath
    scheme.lastModified.value = snapshot.lastModified
    setSchemeItems(scheme, cloneItems(snapshot.items))
    scheme.selectedItemIds.value = new Set()
    scheme.selectedEntries.value = null
    scheme.collectionTree.value = reconcileCollectionOrigins(
      collectionTree,
      scheme.items.value,
      scheme === activeScheme.value ? itemsMap.value : undefined
    )
    scheme.groupOrigins.value = new Map(snapshot.groupOrigins)

    if (!options?.preserveViewState) {
      scheme.currentViewConfig.value = undefined
      scheme.viewState.value = undefined
    }

    scheme.history.value = undefined

    const { maxInstId, maxGrpId } = getSnapshotMaxValues(scheme.items.value)
    scheme.maxInstanceId.value = Math.max(scheme.maxInstanceId.value, maxInstId)
    scheme.maxGroupId.value = Math.max(scheme.maxGroupId.value, maxGrpId)

    tabStore.updateSchemeTabName(schemeId, snapshot.name)
    triggerRef(scheme.items)
    triggerRef(scheme.selectedItemIds)
    triggerRef(scheme.groupOrigins)
    workspaceVersion.value++
    schemeVersions.set(scheme, (schemeVersions.get(scheme) ?? 0) + 1)
    if (scheme === activeScheme.value) sceneVersion.value++
    selectionVersion.value++
    historyVersion.value++
    return true
  }

  // 方案管理：关闭方案
  function closeScheme(schemeId: string) {
    const scheme = schemes.value.find((s) => s.id === schemeId)
    if (!scheme) return

    clearPendingTransactions(schemeId)

    // 📌 新增：导出方案数据并保存到历史
    try {
      const gameData: GameDataFile = {
        Name: scheme.name.value,
        PlaceInfo: scheme.items.value.map((item) => ({
          ItemID: item.gameId,
          InstanceID: item.instanceId,
          Location: { X: item.x, Y: item.y, Z: item.z },
          Rotation: {
            Roll: item.rotation.x,
            Pitch: item.rotation.y,
            Yaw: item.rotation.z,
          },
          GroupID: item.groupId,
          ...item.extra, // 其他字段（Scale, AttachID, ColorMap, TempInfo 等）
        })),
      }

      const itemsById =
        scheme.groupOrigins.value.size > 0
          ? new Map(scheme.items.value.map((item) => [item.internalId, item]))
          : null
      const groupOriginItems = itemsById
        ? [...scheme.groupOrigins.value.entries()]
            .map(([originGroupId, originItemId]) => {
              const item = itemsById.get(originItemId)
              if (!item) return null
              return {
                originGroupId,
                internalId: item.internalId,
                instanceId: item.instanceId,
                gameId: item.gameId,
                groupId: item.groupId,
              }
            })
            .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
        : []

      // 保存到历史记录
      closedSchemesHistory.value.unshift({
        id: scheme.id,
        name: scheme.name.value,
        fileName: scheme.filePath.value,
        gameData: gameData,
        collectionTree: structuredClone(scheme.collectionTree.value),
        collectionOriginItems: scheme.items.value
          .filter((item) =>
            scheme.collectionTree.value.nodes.some((node) => node.originItemId === item.internalId)
          )
          .map(({ internalId, instanceId, gameId, groupId }) => ({
            internalId,
            instanceId,
            gameId,
            groupId,
          })),
        groupOriginItems,
        collapsedCollectionIds: [...scheme.collapsedCollectionIds.value],
        hiddenCollectionIds: [...scheme.hiddenCollectionIds.value],
        lockedCollectionIds: [...scheme.lockedCollectionIds.value],
        hiddenGroupIds: [...scheme.hiddenGroupIds.value],
        lockedGroupIds: [...scheme.lockedGroupIds.value],
        lastModified: scheme.lastModified.value,
        closedAt: Date.now(),
      })

      // 限制历史长度
      if (closedSchemesHistory.value.length > MAX_CLOSED_HISTORY) {
        closedSchemesHistory.value.pop()
      }
    } catch (error) {
      console.error('Failed to save scheme snapshot:', error)
    }

    const index = schemes.value.findIndex((s) => s.id === schemeId)
    if (index === -1) return

    // 使用 filter 创建新数组以触发更新 (ShallowRef)
    const newSchemes = [...schemes.value]
    newSchemes.splice(index, 1)
    schemes.value = newSchemes
  }

  // 方案管理：更新方案信息（名称、文件路径）
  function updateSchemeInfo(schemeId: string, info: { name?: string; filePath?: string }) {
    const scheme = getSchemeById(schemeId)
    if (scheme) {
      if (info.name !== undefined) {
        scheme.name.value = info.name
        // 同步到 TabStore
        tabStore.updateSchemeTabName(schemeId, info.name)
      }

      if (info.filePath !== undefined) {
        scheme.filePath.value = info.filePath
      }
    }
  }

  // 方案管理：重命名方案（向后兼容）
  function renameScheme(schemeId: string, newName: string) {
    updateSchemeInfo(schemeId, { name: newName })
  }

  // 保存当前视图配置
  function saveCurrentViewConfig(config: { scale: number; x: number; y: number }) {
    if (!activeScheme.value) return
    activeScheme.value.currentViewConfig.value = config
  }

  // 获取保存的视图配置
  function getSavedViewConfig(): { scale: number; x: number; y: number } | null {
    if (!activeScheme.value) return null
    return activeScheme.value.currentViewConfig.value ?? null
  }

  // 清空数据
  function clearData() {
    schemes.value = []
    clipboardRef.value = createEmptyClipboardData()
    clearPendingTransactions()
  }

  // 重新打开已关闭的方案
  async function reopenClosedScheme(
    historyIndex: number = 0
  ): Promise<{ success: boolean; schemeId?: string; error?: string }> {
    const history = closedSchemesHistory.value[historyIndex]
    if (!history) return { success: false, error: 'No history found' }

    try {
      // 将 GameDataFile 转换为 JSON 字符串
      const fileContent = JSON.stringify(history.gameData, null, 2)

      // 复用现有的导入逻辑；沿用关闭时的 id，保证历史目录里仍是同一个文件
      const result = await importJSONAsScheme(
        fileContent,
        history.fileName || history.name,
        history.lastModified,
        { schemeId: history.id }
      )

      if (result.success && result.schemeId) {
        const restored = getSchemeById(result.schemeId)!
        restored.name.value = history.name
        tabStore.updateSchemeTabName(result.schemeId, history.name)

        const restoredBySignature = new Map<string, AppItem[]>()
        for (const item of restored.items.value) {
          const key = `${item.instanceId}:${item.gameId}:${item.groupId}`
          const bucket = restoredBySignature.get(key)
          if (bucket) bucket.push(item)
          else restoredBySignature.set(key, [item])
        }

        const itemIds = new Map<string, string>()
        for (const origin of history.collectionOriginItems ?? []) {
          const candidates = restoredBySignature.get(
            `${origin.instanceId}:${origin.gameId}:${origin.groupId}`
          )
          if (candidates?.length === 1) itemIds.set(origin.internalId, candidates[0]!.internalId)
        }
        const tree = remapCollectionOrigins(readCollectionTree(history.collectionTree), itemIds)
        Object.assign(
          restored,
          createGroupState(
            { collectionTree: reconcileCollectionOrigins(tree, restored.items.value) },
            history
          )
        )

        const restoredGroupOrigins = new Map<number, string>()
        for (const origin of history.groupOriginItems ?? []) {
          const candidates = restoredBySignature.get(
            `${origin.instanceId}:${origin.gameId}:${origin.groupId}`
          )
          if (candidates?.length === 1) {
            restoredGroupOrigins.set(origin.originGroupId, candidates[0]!.internalId)
          }
        }
        restored.groupOrigins.value = restoredGroupOrigins

        // 从历史记录中移除（避免重复恢复）
        closedSchemesHistory.value.splice(historyIndex, 1)
      }

      return result
    } catch (error) {
      console.error('Failed to reopen scheme:', error)
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      }
    }
  }

  // ========== 编辑操作 ==========

  /**
   * 更新当前方案中指定物品的 InstanceID。
   *
   * 规则：
   * - 仅接受正整数 InstanceID
   * - 当前被修改的物品优先保留目标 InstanceID
   * - 若目标 InstanceID 已被其他物品占用，则将所有冲突物品顺序重编号到新的唯一 ID
   * - 同步更新 maxInstanceId，并触发场景刷新
   *
   * @param internalId 目标物品的内部 ID
   * @param nextInstanceId 期望设置的 InstanceID
   * @returns 是否实际完成了更新
   */
  function setItemInstanceId(internalId: string, nextInstanceId: number): boolean {
    const scheme = activeScheme.value
    if (
      !scheme ||
      !isItemEditable(internalId) ||
      !Number.isInteger(nextInstanceId) ||
      nextInstanceId <= 0
    ) {
      return false
    }

    const targetItem = scheme.items.value.find((item) => item.internalId === internalId)
    if (!targetItem || targetItem.instanceId === nextInstanceId) {
      return false
    }

    let currentMaxInstanceId = Math.max(scheme.maxInstanceId.value, nextInstanceId)
    const conflictingItemIds = new Set(
      scheme.items.value
        .filter((item) => item.internalId !== internalId && item.instanceId === nextInstanceId)
        .map((item) => item.internalId)
    )

    // 编号冲突处理不能间接修改隐藏或锁定的家具。
    if ([...conflictingItemIds].some((id) => !isItemEditable(id))) return false

    const conflictRemap = new Map<string, number>()
    for (const itemId of conflictingItemIds) {
      currentMaxInstanceId++
      conflictRemap.set(itemId, currentMaxInstanceId)
    }

    scheme.items.value = scheme.items.value.map((item) => {
      if (item.internalId === internalId) {
        return {
          ...item,
          instanceId: nextInstanceId,
        }
      }

      const remappedInstanceId = conflictRemap.get(item.internalId)
      if (remappedInstanceId === undefined) {
        return item
      }

      return {
        ...item,
        instanceId: remappedInstanceId,
      }
    })

    scheme.maxInstanceId.value = currentMaxInstanceId
    triggerSceneUpdate()
    return true
  }

  /**
   * 批量更新物品的灯具状态机字段（state / X6StateMachineID），保留其余 extra 字段。
   * 仅修改可编辑（未隐藏、未锁定）的物品。
   */
  function setItemsLampState(updates: ReadonlyMap<string, number>): boolean {
    const scheme = activeScheme.value
    if (!scheme || updates.size === 0) return false

    let changed = false
    const nextItems = scheme.items.value.map((item) => {
      const targetState = updates.get(item.internalId)
      if (targetState === undefined || !isItemEditable(item.internalId)) return item
      const clampedState = Math.max(0, Math.trunc(targetState))
      const nextX6State = clampedState > 0 ? 1 : 0
      if (item.extra.state === clampedState && item.extra.X6StateMachineID === nextX6State) {
        return item
      }
      changed = true
      return {
        ...item,
        extra: {
          ...item.extra,
          state: clampedState,
          X6StateMachineID: nextX6State,
        },
      }
    })

    if (!changed) return false
    scheme.items.value = nextItems
    triggerSceneUpdate()
    return true
  }

  // Gizmo 模式切换（互斥逻辑）
  function setGizmoMode(mode: GizmoMode) {
    // 如果点击当前激活的模式，则关闭；否则切换到新模式
    if (gizmoMode.value === mode) {
      gizmoMode.value = null
    } else {
      gizmoMode.value = mode
    }
  }

  // ========== 组合工具函数 ==========

  /**
   * 检查当前选区是否完整选中了某个组的所有成员
   * @param selectedIds 选中的物品 ID 集合
   * @returns 组 ID，如果不是完整组选择则返回 null
   */
  function getGroupIdIfEntireGroupSelected(selectedIds: Set<string>): number | null {
    if (selectedIds.size === 0) return null

    // 收集选中物品的组 ID
    const groupIds = new Set<number>()
    selectedIds.forEach((id) => {
      const item = itemsMap.value.get(id)
      if (item && item.groupId > 0) {
        groupIds.add(item.groupId)
      }
    })

    // 必须所有选中物品都属于同一个组
    if (groupIds.size !== 1) return null

    const groupId = Array.from(groupIds)[0]!
    const groupMemberIds = groupsMap.value.get(groupId)

    // 检查是否选中了组的所有成员
    if (!groupMemberIds || groupMemberIds.size !== selectedIds.size) return null

    for (const memberId of groupMemberIds) {
      if (!selectedIds.has(memberId)) return null
    }

    return groupId
  }

  // ========== 云协同状态 getters（供 UI 组件复用） ==========

  const cloudPendingCount = computed(() => {
    transactionVersion.value // 显式依赖注册
    const schemeId = activeSchemeId.value
    if (!schemeId) return 0
    return pendingTransactions.value.filter((t) => t.schemeId === schemeId).length
  })

  const hasStaleUndo = computed(() => {
    historyVersion.value // 显式依赖注册
    const scheme = activeScheme.value
    if (!scheme || scheme.source.value !== 'cloud') return false
    const stack = scheme.history.value?.transactionUndoStack
    if (!stack?.length) return false
    const top = stack[stack.length - 1]
    return !!top && top.stale
  })

  watch(activeScheme, () => triggerSelectionUpdate(), { flush: 'sync' })

  return {
    // 多方案状态
    schemes,
    activeSchemeId,
    activeScheme,
    itemsMap,
    itemIndexById,
    furnitureCounts,
    groupsMap,
    ungroupedItemIds,
    collectionIndices,
    selectedItems,
    selectedCountByGroup,
    isItemEditable,
    getVisibleItems,
    getEditableItemIds,
    effectiveHiddenGroupIds,
    effectiveLockedGroupIds,
    setCollectionRestriction,
    isItemVisible,
    constrainSelectionToEditable,
    renderItemIds,
    hiddenGroupCount,
    hiddenItemCount,
    showOnly,
    setGroupHidden,
    setGroupLocked,
    showAllGroups,
    unlockAllGroups,
    clipboardList: clipboardRef,
    currentTool,
    selectionMode,
    selectionAction,
    autoExpandGroupSelection,
    selectionCategoryIds,
    gizmoMode,
    setGizmoMode,

    // 方案管理
    createScheme,
    importJSONAsScheme,
    openArchivedSchemeSnapshot,
    openCloudSchemeSnapshot,
    replaceSchemeSnapshot,
    setSchemeCloudMeta,
    closeScheme,
    getSchemeById,
    getCloudSchemeByRoomCode,
    normalizeSchemeAsCloudRoom,
    renameScheme,
    updateSchemeInfo,
    saveCurrentViewConfig,
    getSavedViewConfig,
    clearData,

    // 关闭方案历史
    closedSchemesHistory,
    reopenClosedScheme,

    // 手动触发更新 (Crucial for ShallowRef pattern)
    sceneVersion,
    workspaceVersion,
    getSchemeVersion,
    recordRenderTransaction,
    getRenderChanges,
    selectionVersion,
    historyVersion,
    transactionVersion,
    pendingTransactions,
    triggerSceneUpdate,
    triggerSelectionUpdate,
    triggerHistoryUpdate,
    enqueuePendingTransaction,
    peekPendingTransaction,
    acknowledgePendingTransaction,
    clearPendingTransactions,
    setItemInstanceId,
    setItemsLampState,

    // 云协同状态
    cloudPendingCount,
    hasStaleUndo,

    // 组合工具函数
    getGroupIdIfEntireGroupSelected,
  }
})
