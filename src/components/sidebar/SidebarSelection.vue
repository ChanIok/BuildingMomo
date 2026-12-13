<script setup lang="ts">
import { useInputStore } from '@/stores/inputStore'
import { useEditorCollectionOrigins } from '@/composables/editor/useEditorCollectionOrigins'
import { getSelectedCollection } from '@/lib/scheme/selectionReference'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { Ruler, X } from 'lucide-vue-next'
import { useEditorStore } from '@/stores/editorStore'
import { useGameDataStore } from '@/stores/gameDataStore'
import { useUIStore } from '@/stores/uiStore'
import { useEditorGroups } from '@/composables/editor/useEditorGroups'
import { useEditorHistory } from '@/composables/editor/useEditorHistory'
import { useEditorSelection } from '@/composables/editor/useEditorSelection'
import { useI18n } from '@/composables/app/useI18n'
import SlidePathPointEditor from './SlidePathPointEditor.vue'
import { ScrollArea, ScrollBar } from '@/components/ui/scroll-area'
import { Button } from '@/components/ui/button'
import { Item, ItemActions, ItemContent, ItemMedia, ItemTitle } from '@/components/ui/item'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { SLIDE_PATH_GAME_ID } from '@/lib/geometry/slidePath'
import type { AppItem } from '@/types/editor'

const input = useInputStore()
const editorStore = useEditorStore()
const gameDataStore = useGameDataStore()
const uiStore = useUIStore()
const { getGroupItems, requestGroup, canGroupSelection, ungroupSelected, clearGroupOrigin } =
  useEditorGroups()
const { recordTransaction } = useEditorHistory()
const { deselectItems } = useEditorSelection()
const { t, locale } = useI18n()

// 从选区中移除指定类型（gameId）的所有物品
function removeTypeFromSelection(gameId: number, event: Event) {
  event.stopPropagation()
  const scheme = editorStore.activeScheme
  if (!scheme) return
  if (uiStore.sidebarHoveredGameId === gameId) {
    uiStore.setSidebarHoveredGameId(null)
  }
  const toRemove = scheme.items.value
    .filter((item) => scheme.selectedItemIds.value.has(item.internalId) && item.gameId === gameId)
    .map((item) => item.internalId)
  if (toRemove.length > 0) {
    deselectItems(toRemove, { skipGroupExpansion: true, ignoreSelectionFilter: true })
  }
}

function setHoveredType(gameId: number) {
  uiStore.setSidebarHoveredGameId(gameId)
}

function clearHoveredType() {
  if (uiStore.sidebarHoveredGameId !== null) {
    uiStore.setSidebarHoveredGameId(null)
  }
}

// 辅助函数：根据语言获取名称
function getFurnitureName(furniture: any, fallbackId: number) {
  if (!furniture) return t('sidebar.itemDefaultName', { id: fallbackId })
  if (locale.value === 'zh') return furniture.name_cn
  return furniture.name_en || furniture.name_cn
}

function getItemDisplayName(item: AppItem, furniture: any) {
  if (item.gameId === SLIDE_PATH_GAME_ID) return t('sidebar.slidePathName')
  return getFurnitureName(furniture, item.gameId)
}

function getItemIconUrl(itemId: number, hasFurniture: boolean) {
  if (itemId === SLIDE_PATH_GAME_ID || !hasFurniture) return null
  return gameDataStore.getIconUrl(itemId)
}

// 计算属性:选中物品列表
const selectedItems = computed(() => {
  const scheme = editorStore.activeScheme
  if (!scheme) return []
  const ids = scheme.selectedItemIds.value
  if (ids.size === 0) return []
  return scheme.items.value.filter((item) => ids.has(item.internalId))
})

const selectedSingleItem = computed(() => {
  if (selectedItems.value.length !== 1) return null
  return selectedItems.value[0] ?? null
})

// 计算属性:选中物品的组信息
const selectedGroupInfo = computed(() => {
  const items = selectedItems.value
  if (items.length === 0) return null

  const groupIds = new Set(items.map((item) => item.groupId))

  // 如果所有选中物品都是无组
  if (groupIds.size === 1 && groupIds.has(0)) {
    return { type: 'none' as const, count: items.length }
  }

  // 如果所有选中物品都属于同一组
  if (groupIds.size === 1) {
    const groupId = Array.from(groupIds)[0]!
    const groupItems = getGroupItems(groupId)
    return {
      type: 'single' as const,
      groupId,
      selectedCount: items.length,
      totalCount: groupItems.length,
    }
  }

  // 如果选中了多个组(或混合)
  const groupCount = Array.from(groupIds).filter((id) => id > 0).length
  return {
    type: 'multiple' as const,
    groupCount,
    selectedCount: items.length,
  }
})

// 计算属性:选中物品详情
const selectedItemDetails = computed(() => {
  const selected = selectedItems.value
  if (selected.length === 0) return null

  // 单个物品
  if (selected.length === 1) {
    const item = selectedSingleItem.value
    if (!item) return null

    const furniture = gameDataStore.getFurniture(item.gameId)

    // 计算尺寸字符串
    let dimensions = null
    if (furniture) {
      const size = furniture.size
      const scale = item.extra.Scale
      const l = parseFloat((size[0] * scale.X).toFixed(1))
      const w = parseFloat((size[1] * scale.Y).toFixed(1))
      const h = parseFloat((size[2] * scale.Z).toFixed(1))
      dimensions = `${l}x${w}x${h} cm`
    }
    return {
      type: 'single' as const,
      internalId: item.internalId,
      name: getItemDisplayName(item, furniture),
      icon: getItemIconUrl(item.gameId, !!furniture),
      hideIcon: item.gameId === SLIDE_PATH_GAME_ID,
      itemId: item.gameId,
      instanceId: item.instanceId,
      dimensions,
      x: item.x,
      y: item.y,
      z: item.z,
    }
  }

  // 多个物品 - 聚合统计
  const itemStats = new Map<
    number,
    {
      itemId: number
      name: string
      icon: string | null
      hideIcon: boolean
      count: number
    }
  >()

  selected.forEach((item) => {
    const existing = itemStats.get(item.gameId)
    if (existing) {
      existing.count++
    } else {
      const furniture = gameDataStore.getFurniture(item.gameId)
      itemStats.set(item.gameId, {
        itemId: item.gameId,
        name: getItemDisplayName(item, furniture),
        icon: getItemIconUrl(item.gameId, !!furniture),
        hideIcon: item.gameId === SLIDE_PATH_GAME_ID,
        count: 1,
      })
    }
  })

  // 按数量降序排序
  const items = Array.from(itemStats.values()).sort((a, b) => b.count - a.count)

  return {
    type: 'multiple' as const,
    totalCount: selected.length,
    items,
  }
})

const instanceIdInput = ref('')

watch(
  selectedSingleItem,
  (item) => {
    instanceIdInput.value = item ? String(item.instanceId) : ''
  },
  { immediate: true }
)

function applyInstanceIdChange() {
  const item = selectedSingleItem.value
  if (!item) {
    instanceIdInput.value = ''
    return
  }

  const nextInstanceId = Number(instanceIdInput.value)
  if (!Number.isInteger(nextInstanceId) || nextInstanceId <= 0) {
    instanceIdInput.value = String(item.instanceId)
    return
  }

  if (nextInstanceId === item.instanceId) {
    instanceIdInput.value = String(item.instanceId)
    return
  }

  let changed = false
  recordTransaction('item.instance_id.set', () => {
    changed = editorStore.setItemInstanceId(item.internalId, nextInstanceId)
  })
  instanceIdInput.value = String(changed ? nextInstanceId : item.instanceId)
}

// 分帧渲染逻辑
const renderLimit = ref(30)

const visibleItems = computed(() => {
  const details = selectedItemDetails.value
  if (details?.type !== 'multiple') return []
  return details.items.slice(0, renderLimit.value)
})

watch(
  () => selectedItemDetails.value,
  (newVal) => {
    // 重置显示数量，确保首屏快速响应
    renderLimit.value = 30

    // 清理无效的结构面板 hover 状态，防止画布残留高亮
    if (newVal?.type !== 'multiple') {
      clearHoveredType()
    } else if (
      uiStore.sidebarHoveredGameId !== null &&
      !newVal.items.some((entry) => entry.itemId === uiStore.sidebarHoveredGameId)
    ) {
      clearHoveredType()
    }

    // 如果列表较长，启动分帧加载
    if (newVal?.type === 'multiple' && newVal.items.length > 30) {
      const animate = () => {
        // 再次检查状态，防止在异步过程中数据已变化
        if (!selectedItemDetails.value || selectedItemDetails.value.type !== 'multiple') return

        // 如果已全部显示，停止
        if (renderLimit.value >= selectedItemDetails.value.items.length) return

        // 每一帧多渲染 20 个，既保持流畅又快速加载完
        renderLimit.value += 20

        requestAnimationFrame(animate)
      }
      requestAnimationFrame(animate)
    }
  },
  { immediate: true }
)

// ========== 组合原点相关逻辑 ==========

// 检查是否完整选中了一个组
const isEntireGroupSelected = computed(() => {
  if (!selectedGroupInfo.value || selectedGroupInfo.value.type !== 'single') return false
  const info = selectedGroupInfo.value
  return info.selectedCount === info.totalCount
})

// 当前选中组的 groupId
const currentGroupId = computed(() => {
  if (!isEntireGroupSelected.value || !selectedGroupInfo.value) return null
  if (selectedGroupInfo.value.type !== 'single') return null
  return selectedGroupInfo.value.groupId
})

// 成组入口同时负责“合并到已有组”，可用性统一由组编辑入口判定。
const canGroup = computed(() => canGroupSelection())

const { canEditCollectionOrigin, clearCollectionOrigin } = useEditorCollectionOrigins()
const collectionSelection = computed(() =>
  editorStore.activeScheme ? getSelectedCollection(editorStore.activeScheme) : null
)
const currentCollection = computed(() => collectionSelection.value?.node ?? null)
const collectionFullySelected = computed(() => collectionSelection.value?.complete ?? false)

// 当前原点物品
const currentOriginItem = computed(() => {
  const scheme = editorStore.activeScheme
  const groupId = currentGroupId.value
  if (!scheme) return null
  const originItemId = currentCollection.value
    ? currentCollection.value.originItemId
    : typeof groupId === 'number'
      ? scheme.groupOrigins.value.get(groupId)
      : undefined
  if (!originItemId) return null

  return editorStore.itemsMap.get(originItemId) || null
})

// 当前原点物品名称
const currentOriginItemName = computed(() => {
  const item = currentOriginItem.value
  if (!item) return ''

  const furniture = gameDataStore.getFurniture(item.gameId)
  return getItemDisplayName(item, furniture)
})

// 开始选择原点
function startSelectingOrigin() {
  if (currentCollection.value) {
    uiStore.setSelectingOrigin({
      schemeId: editorStore.activeScheme!.id,
      kind: 'collection',
      id: currentCollection.value.id,
    })
    return
  }
  const groupId = currentGroupId.value
  if (groupId === null) return

  uiStore.setSelectingOrigin({ schemeId: editorStore.activeScheme!.id, kind: 'group', id: groupId })
}

// 清除原点
function clearOrigin() {
  if (currentCollection.value) {
    clearCollectionOrigin(currentCollection.value.id)
    return
  }
  const groupId = currentGroupId.value
  if (typeof groupId !== 'number') return

  clearGroupOrigin(groupId)
}

// 监听方案切换，自动清除选择状态
watch(
  () => editorStore.activeSchemeId,
  () => {
    clearHoveredType()
    if (uiStore.isSelectingOrigin) {
      uiStore.setSelectingOrigin(null)
    }
  }
)

onBeforeUnmount(() => {
  clearHoveredType()
})

// 计算组信息文本标签
const groupBadgeText = computed(() => {
  const info = selectedGroupInfo.value
  if (!info) return null

  if (info.type === 'single') {
    return t('sidebar.groupMultiple', { count: 1 })
  } else if (info.type === 'multiple') {
    return t('sidebar.groupMultiple', { count: info.groupCount ?? 0 })
  }
  return null
})

function handleIconError(e: Event) {
  ;(e.target as HTMLImageElement).style.display = 'none'
}
</script>

<template>
  <div
    v-if="selectedItemDetails"
    class="flex h-full flex-col items-stretch overflow-hidden p-4 pr-0"
  >
    <!-- 标题栏 -->
    <div class="flex shrink-0 items-center justify-between pr-2">
      <div class="flex items-center gap-2">
        <h2 class="text-sm font-semibold">{{ t('sidebar.selectionList') }}</h2>
        <span class="font-semibold text-blue-500 dark:text-blue-400/90">{{
          editorStore.activeScheme?.selectedItemIds.value.size ?? 0
        }}</span>
      </div>
      <!-- 组信息徽章 -->
      <div v-if="groupBadgeText" class="flex items-center gap-1">
        <span
          :class="[
            'rounded-full px-2 py-0.5 text-xs font-medium',
            isEntireGroupSelected || selectedGroupInfo?.type === 'multiple'
              ? 'bg-purple-100 text-purple-700 dark:bg-purple-500/20 dark:text-purple-300'
              : 'bg-gray-100 text-gray-600 dark:bg-secondary dark:text-muted-foreground',
          ]"
        >
          {{ groupBadgeText }}
        </span>
      </div>
    </div>

    <!-- 物品详情内容 -->
    <div class="mt-2 flex min-h-0 flex-1 flex-col">
      <ScrollArea class="min-h-0 flex-1">
        <!-- 单个物品 -->
        <div v-if="selectedItemDetails.type === 'single'" class="space-y-3 pr-2">
          <div class="flex flex-col gap-3">
            <!-- 大图标展示区 -->
            <div
              v-if="!selectedItemDetails.hideIcon"
              class="flex h-[150px] w-full items-center justify-center rounded-md bg-secondary p-4"
            >
              <img
                v-if="selectedItemDetails.icon"
                :src="selectedItemDetails.icon"
                :alt="selectedItemDetails.name"
                class="h-full w-full object-contain transition-transform hover:scale-105"
                @error="handleIconError"
              />
              <div v-else class="text-sm text-muted-foreground">{{ t('sidebar.noIcon') }}</div>
            </div>

            <!-- 物品信息 -->
            <div class="space-y-2">
              <div class="font-medium text-foreground">
                {{ selectedItemDetails.name }}
              </div>
              <div
                v-if="selectedItemDetails.dimensions"
                class="flex items-center gap-1 text-xs text-muted-foreground"
              >
                <Ruler class="mr-1 h-3 w-3" />
                {{ selectedItemDetails.dimensions }}
              </div>
            </div>

            <SlidePathPointEditor />
          </div>
        </div>

        <!-- 多个物品 - 聚合统计 -->
        <div v-else-if="selectedItemDetails.type === 'multiple'" class="space-y-2 pr-2">
          <Item
            v-for="item in visibleItems"
            :key="item.itemId"
            variant="muted"
            class="group gap-2 bg-muted/50 p-2"
            @mouseenter="setHoveredType(item.itemId)"
            @mouseleave="clearHoveredType"
          >
            <ItemMedia
              v-if="item.icon && !item.hideIcon"
              variant="image"
              class="size-8 rounded border border-border"
            >
              <img :src="item.icon" :alt="item.name" @error="handleIconError" />
            </ItemMedia>
            <ItemMedia
              v-else-if="!item.hideIcon"
              class="flex size-8 shrink-0 items-center justify-center rounded border border-border bg-card text-xs text-muted-foreground"
            >
              ?
            </ItemMedia>
            <ItemContent>
              <ItemTitle class="text-sm font-medium text-foreground">{{ item.name }}</ItemTitle>
            </ItemContent>
            <ItemActions>
              <div class="relative ml-auto flex items-center justify-end">
                <span
                  class="pr-1 text-sm font-semibold text-blue-500 transition-opacity group-hover:opacity-0 dark:text-blue-400/90"
                >
                  ×{{ item.count }}
                </span>
                <TooltipProvider>
                  <Tooltip :delay-duration="1000">
                    <TooltipTrigger as-child>
                      <Button
                        variant="ghost"
                        size="icon"
                        class="absolute right-0 h-5 w-5 cursor-pointer rounded-sm opacity-0 transition-all group-hover:opacity-100 hover:bg-accent"
                        @click="removeTypeFromSelection(item.itemId, $event)"
                      >
                        <X class="h-3 w-3" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent class="text-xs" variant="light">
                      {{ t('sidebar.removeFromSelection') }}
                    </TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              </div>
            </ItemActions>
          </Item>
        </div>
        <ScrollBar orientation="vertical" class="!w-1.5" />
      </ScrollArea>
    </div>

    <div
      v-if="selectedItemDetails.type === 'single'"
      class="flex items-center justify-between gap-2 pt-3 pr-2"
    >
      <label class="text-xs text-muted-foreground">{{ t('sidebar.instanceId') }}</label>
      <input
        v-model="instanceIdInput"
        type="number"
        step="1"
        @change="applyInstanceIdChange"
        class="w-16 min-w-0 [appearance:textfield] rounded-md bg-sidebar-accent px-2 py-1 text-center text-xs text-sidebar-foreground ring-1 ring-transparent transition-all outline-none hover:bg-accent focus:bg-background focus:ring-ring [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
      />
    </div>

    <!-- 显式集合或完整单组的原点设置 -->
    <div v-if="currentCollection || isEntireGroupSelected" class="flex flex-col gap-2 pt-3 pr-2">
      <div class="flex items-center justify-between gap-2">
        <TooltipProvider>
          <Tooltip :delay-duration="300">
            <TooltipTrigger as-child>
              <label class="cursor-help text-xs text-sidebar-foreground hover:text-foreground">
                {{ t(currentCollection ? 'groups.collectionOrigin' : 'sidebar.groupOrigin') }}
              </label>
            </TooltipTrigger>
            <TooltipContent class="text-xs" variant="light">
              {{ t(currentCollection ? 'groups.collectionOriginHint' : 'sidebar.groupOriginHint') }}
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>

        <div class="flex items-center gap-1.5">
          <!-- 选择物品按钮 -->
          <button
            v-if="!uiStore.isSelectingOrigin"
            @click="startSelectingOrigin"
            :disabled="!!currentCollection && !canEditCollectionOrigin(currentCollection.id)"
            class="h-6 rounded-md bg-sidebar-accent px-2 text-[10px] font-medium text-sidebar-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
          >
            {{ t('sidebar.selectItem') }}
          </button>
          <button
            v-else
            @click="uiStore.setSelectingOrigin(null)"
            class="h-6 rounded-md bg-primary px-2 text-[10px] font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            {{ t('sidebar.cancelSelecting') }}
          </button>

          <!-- 清除按钮 -->
          <button
            v-if="currentOriginItem"
            @click="clearOrigin"
            :disabled="!!currentCollection && !canEditCollectionOrigin(currentCollection.id)"
            class="flex h-6 w-6 items-center justify-center rounded p-0.5 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
            :title="t('sidebar.clearOrigin')"
          >
            <X :size="12" />
          </button>
        </div>
      </div>

      <p v-if="currentCollection && !collectionFullySelected" class="text-xs text-muted-foreground">
        {{ t('groups.partialTransform') }}
      </p>
      <!-- 当前原点显示 -->
      <div
        v-if="currentOriginItem"
        class="flex items-center gap-2 rounded-md bg-primary/10 px-2 py-1.5"
      >
        <span class="text-[10px] text-muted-foreground">{{ t('sidebar.current') }}:</span>
        <TooltipProvider>
          <Tooltip :delay-duration="300">
            <TooltipTrigger as-child>
              <span class="flex-1 cursor-help truncate text-xs font-medium text-sidebar-foreground">
                {{ currentOriginItemName }}
              </span>
            </TooltipTrigger>
            <TooltipContent class="text-xs" variant="light">
              {{ currentOriginItemName }}
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </div>
    </div>

    <!-- 成组/取消组合按钮 -->
    <div class="flex gap-2 pt-2 pr-2">
      <Button
        @click="requestGroup()"
        :disabled="!canGroup"
        class="flex-1"
        size="sm"
        :title="input.bindings['edit.group']"
      >
        {{ t('sidebar.group') }}
      </Button>
      <Button
        @click="ungroupSelected()"
        :disabled="!selectedItems.some((item) => item.groupId > 0)"
        variant="secondary"
        class="flex-1"
        size="sm"
        :title="input.bindings['edit.ungroup']"
      >
        {{ t('sidebar.ungroup') }}
      </Button>
    </div>
  </div>
</template>
