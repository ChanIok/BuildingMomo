<script setup lang="ts">
import { computed, watch, ref } from 'vue'
import { useDateFormat } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { computeSpeciesTotalLoad } from '@/lib/scheme/homeLoad'
import { useGameDataStore } from '@/stores/gameDataStore'
import { useEditorStore } from '@/stores/editorStore'
import { useValidationStore } from '@/stores/validationStore'
import { useUIStore } from '@/stores/uiStore'
import { useCommandStore } from '@/stores/commandStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useCloudSchemeStore } from '@/stores/cloudSchemeStore'
import { joinOnlineDisplayNames } from '@/lib/scheme/cloudPresence'
import type { CloudPresenceUser } from '@/types/cloudScheme'
import { useI18n } from '@/composables/app/useI18n'
import { useNotification } from '@/composables/app/useNotification'
import { useCloudSchemeSync } from '@/composables/workspace/useCloudSchemeSync'
import {
  isAutoSavePausedByOtherTab,
  isTakingOverAutoSave,
  requestWorkspaceAutoSaveTakeover,
} from '@/composables/workspace/workspaceTabState'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import {
  CirclePause,
  Copy,
  AlertTriangle,
  Layers,
  EyeOff,
  Maximize2,
  RotateCw,
  Cloud,
  CloudAlert,
} from 'lucide-vue-next'
import { MAX_RENDER_INSTANCES } from '@/lib/viewport/renderInstanceBudget'
import SchemeSettingsDialog from '@/components/workspace/SchemeSettingsDialog.vue'

const settingsStore = useSettingsStore()
const editorStore = useEditorStore()
const gameDataStore = useGameDataStore()
const validationStore = useValidationStore()
const { hasDuplicate, duplicateItemCount, limitIssues } = storeToRefs(validationStore)

const {
  selectDuplicateItems,
  selectOutOfBoundsItems,
  selectOversizedGroupItems,
  selectInvalidScaleItems,
  selectInvalidRotationItems,
  selectColorIssueItems,
} = validationStore
const uiStore = useUIStore()
const commandStore = useCommandStore()
const cloudSchemeStore = useCloudSchemeStore()
const notification = useNotification()
const { reconnectActiveCloudScheme, getStoredDisplayName } = useCloudSchemeSync()
const { t } = useI18n()

// 方案设置对话框状态
const schemeSettingsOpen = ref(false)
const schemeSettingsId = ref('')

// Tooltip 控制（避免与对话框焦点恢复导致的 Tooltip 悬挂问题）
const isFileNameTooltipAllowed = ref(true)
const isCoordinateTooltipAllowed = ref(true)

// 方案设置对话框打开时，禁用文件名 Tooltip 内容
watch(schemeSettingsOpen, (open) => {
  if (open) {
    isFileNameTooltipAllowed.value = false
  }
})

// 工作坐标系对话框打开时，禁用坐标 Tooltip 内容
watch(
  () => commandStore.showCoordinateDialog,
  (open) => {
    if (open) {
      isCoordinateTooltipAllowed.value = false
    }
  }
)

// 方案信息
const fileName = computed(() => {
  return editorStore.activeScheme?.filePath.value?.replace(/\\/g, '/') || t('status.unnamed')
})

const currentIndex = computed(() => {
  const activeId = editorStore.activeSchemeId
  return editorStore.schemes.findIndex((s) => s.id === activeId) + 1
})

const schemeCount = computed(() => editorStore.schemes.length)

// 修改时间
const lastModified = computed(() => {
  return editorStore.activeScheme?.lastModified.value || 0
})

const shortTime = computed(() => {
  if (!lastModified.value) return ''
  return useDateFormat(lastModified.value, 'MM-DD HH:mm').value
})

const fullTimeTooltip = computed(() => {
  if (!lastModified.value) return ''
  return t('status.lastModified').replace(
    '{time}',
    useDateFormat(lastModified.value, 'YYYY-MM-DD HH:mm:ss').value
  )
})

// 统计信息
const stats = computed(() => {
  const scheme = editorStore.activeScheme
  return {
    total: scheme?.items.value.length ?? 0,
    selected: scheme?.selectedItemIds.value.size ?? 0,
    groupsCount: editorStore.groupsMap.size ?? 0,
  }
})

const schemeLoadLabel = computed(() => {
  if (!gameDataStore.isInitialized) return '—'
  let total = 0
  let incomplete = false
  for (const [gameId, count] of editorStore.furnitureCounts) {
    const load = gameDataStore.getFurniture(gameId)?.load
    if (load == null) incomplete = true
    else total += computeSpeciesTotalLoad(load, count)
  }
  return (incomplete ? '≥' : '') + total.toLocaleString()
})

const isRenderLimitExceeded = computed(() => stats.value.total > MAX_RENDER_INSTANCES)

// 获取当前坐标系显示标签
const currentCoordinateLabel = computed(() => {
  const scheme = editorStore.activeScheme
  const selectedCount = scheme?.selectedItemIds.value.size ?? 0

  if (uiStore.gizmoSpace === 'local') {
    if (selectedCount === 1) {
      return t('status.coordinate.local') // Local
    } else if (selectedCount > 1) {
      // 多选回退
      if (uiStore.workingCoordinateSystem.enabled) {
        return t('status.coordinate.working') // Working
      }
      return t('status.coordinate.world') // World
    }
  }

  // World 模式
  if (uiStore.workingCoordinateSystem.enabled) {
    return t('status.coordinate.working') // Working
  }

  return t('status.coordinate.world') // World
})

const coordinateTooltip = computed(() => {
  const scheme = editorStore.activeScheme
  const selectedCount = scheme?.selectedItemIds.value.size ?? 0

  // 格式化旋转值（保留2位小数，去除多余的0）
  const formatRotation = (value: number) => {
    const rounded = Math.round(value * 100) / 100
    return rounded.toFixed(2).replace(/\.?0+$/, '')
  }

  if (uiStore.gizmoSpace === 'local') {
    if (selectedCount === 1) {
      return t('status.coordinate.tooltipLocal')
    } else if (selectedCount > 1) {
      // 多选回退
      if (uiStore.workingCoordinateSystem.enabled) {
        const rot = uiStore.workingCoordinateSystem.rotation
        const rotationStr = `${formatRotation(rot.x)}°, ${formatRotation(rot.y)}°, ${formatRotation(rot.z)}°`
        const workingLabel = t('status.coordinate.working')
        const fallbackHint = t('status.coordinate.fallbackHint').replace('{mode}', workingLabel)
        return `${t('status.coordinate.tooltipWorking').replace('{rotation}', rotationStr)}\n${fallbackHint}`
      }
      const worldLabel = t('status.coordinate.world')
      const fallbackHint = t('status.coordinate.fallbackHint').replace('{mode}', worldLabel)
      return `${t('status.coordinate.tooltipWorld')}\n${fallbackHint}`
    }
  }

  // World 模式
  if (uiStore.workingCoordinateSystem.enabled) {
    const rot = uiStore.workingCoordinateSystem.rotation
    const rotationStr = `${formatRotation(rot.x)}°, ${formatRotation(rot.y)}°, ${formatRotation(rot.z)}°`
    return t('status.coordinate.tooltipWorking').replace('{rotation}', rotationStr)
  }

  return t('status.coordinate.tooltipWorld')
})

const handleCoordinateClick = () => {
  commandStore.executeCommand('view.coordinateSystem')
}

const handleFileNameClick = () => {
  if (editorStore.activeSchemeId) {
    schemeSettingsId.value = editorStore.activeSchemeId
    schemeSettingsOpen.value = true
  }
}

// 重复物品检测
const duplicateDetectionEnabled = computed(() => settingsStore.settings.enableDuplicateDetection)

const duplicateTooltip = computed(() => {
  if (!duplicateDetectionEnabled.value) return ''
  if (!hasDuplicate.value) return ''
  return t('status.duplicate.found').replace('{count}', String(duplicateItemCount.value))
})

const handleDuplicateClick = () => {
  if (hasDuplicate.value) {
    selectDuplicateItems()
  }
}

const isCloudSchemeActive = computed(() => editorStore.activeScheme?.source.value === 'cloud')

const currentCloudStatus = computed(() => {
  if (!isCloudSchemeActive.value) {
    return 'disconnected'
  }

  return cloudSchemeStore.schemeId === editorStore.activeSchemeId
    ? cloudSchemeStore.status
    : 'disconnected'
})

const currentCloudUserCount = computed(() =>
  cloudSchemeStore.schemeId === editorStore.activeSchemeId ? cloudSchemeStore.activeUserCount : 0
)

const cloudPendingTransactionCount = computed(() => editorStore.cloudPendingCount)
const cloudUndoStale = computed(() => editorStore.hasStaleUndo)

const cloudStatusLabel = computed(() => {
  return t(`cloudScheme.status.${currentCloudStatus.value}`)
})

const showCloudOnlineSummary = computed(() => currentCloudStatus.value !== 'disconnected')

const isCloudLiveConnected = computed(
  () => cloudSchemeStore.schemeId === editorStore.activeSchemeId && cloudSchemeStore.isConnected
)

const cloudStatusShowPending = computed(
  () => cloudPendingTransactionCount.value > 0 && !isCloudLiveConnected.value
)

const cloudStatusTooltip = computed(() => {
  const isActiveRoom = cloudSchemeStore.schemeId === editorStore.activeSchemeId
  const users: CloudPresenceUser[] = isActiveRoom ? cloudSchemeStore.users : []
  const lines: string[] = []

  if (currentCloudStatus.value === 'disconnected') {
    lines.push(t('cloudScheme.statusBarClickReconnect'))
  }

  if (showCloudOnlineSummary.value) {
    if (users.length === 0) {
      lines.push(t('cloudScheme.noOnlineUsers'))
    } else {
      const names = joinOnlineDisplayNames(
        users,
        cloudSchemeStore.clientId,
        t('cloudScheme.onlineMembersSeparator')
      )
      lines.push(t('cloudScheme.onlineMembersLine', { names }))
    }
  }

  if (cloudStatusShowPending.value) {
    lines.push(t('cloudScheme.pendingTransactions', { n: cloudPendingTransactionCount.value }))
  }

  if (cloudUndoStale.value) {
    lines.push(t('cloudScheme.undoStale'))
  }

  return lines.join('\n')
})

async function handleCloudStatusClick() {
  if (currentCloudStatus.value !== 'disconnected') return

  const scheme = editorStore.activeScheme
  if (!scheme || scheme.source.value !== 'cloud') return

  const roomCode = (scheme.cloudRoomCode.value || '').trim()
  if (!roomCode) {
    notification.error(t('cloudScheme.error.invalidRoomCode'))
    return
  }
  if (!getStoredDisplayName().trim()) {
    notification.error(t('cloudScheme.error.invalidDisplayName'))
    return
  }

  const ok = await reconnectActiveCloudScheme()
  if (!ok) {
    notification.error(t('cloudScheme.error.connectFailed'))
  }
}

function handleMultiTabTakeoverClick() {
  void requestWorkspaceAutoSaveTakeover()
}
</script>

<template>
  <div class="h-6 bg-statusbar text-statusbar-foreground">
    <div
      class="flex h-full items-center justify-between gap-4 px-3 pb-2 text-sm"
      v-if="schemeCount > 0 || isAutoSavePausedByOtherTab"
    >
      <!-- 左: 方案信息 -->
      <div v-if="schemeCount > 0" class="flex min-w-0 items-center gap-2 text-muted-foreground">
        <span v-if="schemeCount > 1" class="shrink-0 text-xs text-muted-foreground">
          [{{ currentIndex }}/{{ schemeCount }}]
        </span>
        <Tooltip>
          <TooltipTrigger as-child @mouseenter="isFileNameTooltipAllowed = true">
            <span
              class="min-w-0 cursor-pointer truncate rounded px-1.5 py-0.5 text-xs text-foreground transition-colors hover:bg-accent"
              @click="handleFileNameClick"
            >
              {{ fileName }}
            </span>
          </TooltipTrigger>
          <TooltipContent v-if="isFileNameTooltipAllowed">
            {{ t('status.rename').replace('{name}', fileName) }}
          </TooltipContent>
        </Tooltip>
        <Tooltip v-if="shortTime">
          <TooltipTrigger as-child>
            <span class="shrink-0 text-xs text-muted-foreground"> • {{ shortTime }} </span>
          </TooltipTrigger>
          <TooltipContent>
            {{ fullTimeTooltip }}
          </TooltipContent>
        </Tooltip>
      </div>
      <div v-else />

      <!-- 右: 统计信息、组信息、工作坐标系 -->
      <div class="flex shrink-0 items-center gap-4">
        <!-- 多标签页自动保存暂停提示 -->
        <Tooltip v-if="isAutoSavePausedByOtherTab">
          <TooltipTrigger as-child>
            <button
              type="button"
              class="flex shrink-0 cursor-pointer items-center gap-1 rounded px-2 py-0.5 font-medium text-amber-600 transition-colors hover:bg-amber-500/10 disabled:cursor-wait disabled:opacity-60 dark:text-amber-400"
              :disabled="isTakingOverAutoSave"
              @click="handleMultiTabTakeoverClick"
            >
              <CirclePause :size="14" />
              <span class="text-xs">{{
                isTakingOverAutoSave ? t('status.multiTab.takingOver') : t('status.multiTab.paused')
              }}</span>
            </button>
          </TooltipTrigger>
          <TooltipContent>
            {{ t('status.multiTab.pausedTip') }}
          </TooltipContent>
        </Tooltip>

        <template v-if="schemeCount > 0">
          <Tooltip v-if="isCloudSchemeActive">
            <TooltipTrigger as-child>
              <div
                class="flex shrink-0 items-center gap-1 rounded px-2 py-0.5 text-xs"
                :class="
                  currentCloudStatus === 'disconnected'
                    ? 'cursor-pointer text-destructive hover:bg-accent'
                    : 'text-muted-foreground'
                "
                @click="handleCloudStatusClick"
              >
                <CloudAlert v-if="currentCloudStatus === 'disconnected'" :size="14" />
                <Cloud v-else :size="14" />
                <span>{{ cloudStatusLabel }}</span>
                <template v-if="showCloudOnlineSummary">
                  <span>·</span>
                  <span>{{ t('cloudScheme.onlineUsers', { n: currentCloudUserCount }) }}</span>
                </template>
                <template v-if="cloudStatusShowPending">
                  <span>·</span>
                  <span>{{
                    t('cloudScheme.pendingTransactionsShort', { n: cloudPendingTransactionCount })
                  }}</span>
                </template>
                <template v-if="cloudUndoStale">
                  <span>·</span>
                  <span class="text-amber-600 dark:text-amber-400">{{
                    t('cloudScheme.undoStaleShort')
                  }}</span>
                </template>
              </div>
            </TooltipTrigger>
            <TooltipContent class="max-w-sm whitespace-pre-line">
              {{ cloudStatusTooltip }}
            </TooltipContent>
          </Tooltip>

          <!-- 限制警告：坐标超限 -->
          <Tooltip v-if="limitIssues.outOfBoundsItemIds.length > 0">
            <TooltipTrigger as-child>
              <div
                class="flex shrink-0 cursor-pointer items-center gap-1 rounded px-2 py-0.5 font-medium text-red-600 transition-colors hover:bg-red-500/10 dark:text-red-500/90"
                @click="selectOutOfBoundsItems()"
              >
                <AlertTriangle :size="14" />
                <span class="text-xs">{{
                  t('status.limit.outOfBounds').replace(
                    '{count}',
                    String(limitIssues.outOfBoundsItemIds.length)
                  )
                }}</span>
              </div>
            </TooltipTrigger>
            <TooltipContent>
              {{
                t('status.limit.outOfBoundsTip').replace(
                  '{count}',
                  String(limitIssues.outOfBoundsItemIds.length)
                )
              }}
            </TooltipContent>
          </Tooltip>

          <!-- 限制警告：缩放超限 -->
          <Tooltip v-if="limitIssues.invalidScaleItemIds.length > 0">
            <TooltipTrigger as-child>
              <div
                class="flex shrink-0 cursor-pointer items-center gap-1 rounded px-2 py-0.5 font-medium text-red-600 transition-colors hover:bg-red-500/10 dark:text-red-500/90"
                @click="selectInvalidScaleItems()"
              >
                <Maximize2 :size="14" />
                <span class="text-xs">{{
                  t('status.limit.invalidScale').replace(
                    '{count}',
                    String(limitIssues.invalidScaleItemIds.length)
                  )
                }}</span>
              </div>
            </TooltipTrigger>
            <TooltipContent>
              {{
                t('status.limit.invalidScaleTip').replace(
                  '{count}',
                  String(limitIssues.invalidScaleItemIds.length)
                )
              }}
            </TooltipContent>
          </Tooltip>

          <!-- 限制警告：旋转违规 -->
          <Tooltip v-if="limitIssues.invalidRotationItemIds.length > 0">
            <TooltipTrigger as-child>
              <div
                class="flex shrink-0 cursor-pointer items-center gap-1 rounded px-2 py-0.5 font-medium text-orange-600 transition-colors hover:bg-orange-500/10 dark:text-orange-500/90"
                @click="selectInvalidRotationItems()"
              >
                <RotateCw :size="14" />
                <span class="text-xs">{{
                  t('status.limit.invalidRotation').replace(
                    '{count}',
                    String(limitIssues.invalidRotationItemIds.length)
                  )
                }}</span>
              </div>
            </TooltipTrigger>
            <TooltipContent>
              {{
                t('status.limit.invalidRotationTip').replace(
                  '{count}',
                  String(limitIssues.invalidRotationItemIds.length)
                )
              }}
            </TooltipContent>
          </Tooltip>

          <template v-for="issue in ['invalidColor', 'conflictingColor'] as const" :key="issue">
            <Tooltip v-if="limitIssues[`${issue}ItemIds`].length > 0">
              <TooltipTrigger as-child>
                <div
                  class="flex shrink-0 cursor-pointer items-center gap-1 rounded px-2 py-0.5 font-medium text-red-600 transition-colors hover:bg-red-500/10 dark:text-red-500/90"
                  @click="selectColorIssueItems(`${issue}ItemIds`)"
                >
                  <AlertTriangle :size="14" />
                  <span class="text-xs">{{
                    t(`status.limit.${issue}`, { count: limitIssues[`${issue}ItemIds`].length })
                  }}</span>
                </div>
              </TooltipTrigger>
              <TooltipContent>{{
                t(`status.limit.${issue}Tip`, { count: limitIssues[`${issue}ItemIds`].length })
              }}</TooltipContent>
            </Tooltip>
          </template>

          <!-- 限制警告：组超限 -->
          <Tooltip v-if="limitIssues.oversizedGroups.length > 0">
            <TooltipTrigger as-child>
              <div
                class="flex shrink-0 cursor-pointer items-center gap-1 rounded px-2 py-0.5 font-medium text-orange-600 transition-colors hover:bg-orange-500/10 dark:text-orange-500/90"
                @click="selectOversizedGroupItems()"
              >
                <Layers :size="14" />
                <span class="text-xs">{{
                  t('status.limit.oversized').replace(
                    '{count}',
                    String(limitIssues.oversizedGroups.length)
                  )
                }}</span>
              </div>
            </TooltipTrigger>
            <TooltipContent>
              {{
                t('status.limit.oversizedTip').replace(
                  '{count}',
                  String(limitIssues.oversizedGroups.length)
                )
              }}
            </TooltipContent>
          </Tooltip>

          <!-- 重复物品检测 -->
          <Tooltip v-if="duplicateDetectionEnabled && hasDuplicate">
            <TooltipTrigger as-child>
              <div
                class="flex shrink-0 cursor-pointer items-center gap-1 rounded px-2 py-0.5 font-medium text-amber-600 transition-colors hover:bg-amber-500/10 dark:text-amber-500/90"
                @click="handleDuplicateClick"
              >
                <Copy :size="14" />
                <span class="text-xs">{{
                  t('status.duplicate.label').replace('{count}', String(duplicateItemCount))
                }}</span>
              </div>
            </TooltipTrigger>
            <TooltipContent>
              {{ duplicateTooltip }}
            </TooltipContent>
          </Tooltip>

          <!-- 渲染限制警告 -->
          <Tooltip v-if="isRenderLimitExceeded">
            <TooltipTrigger as-child>
              <div
                class="flex shrink-0 cursor-pointer items-center gap-1 rounded px-2 py-0.5 font-medium text-destructive transition-colors hover:bg-destructive/10"
              >
                <EyeOff :size="14" />
                <span class="text-xs">{{ t('status.render.limited') }}</span>
              </div>
            </TooltipTrigger>
            <TooltipContent>
              {{
                t('status.render.limitedTip')
                  .replace('{total}', String(stats.total))
                  .replace('{max}', String(MAX_RENDER_INSTANCES))
              }}
            </TooltipContent>
          </Tooltip>

          <!-- 统计信息 -->
          <div class="flex shrink-0 items-center gap-3 text-muted-foreground">
            <span v-if="editorStore.activeScheme" class="text-xs">{{
              t('status.stats.load', { count: schemeLoadLabel })
            }}</span>
            <span class="text-xs">{{
              t('status.stats.total').replace('{count}', String(stats.total))
            }}</span>
            <span class="text-border">|</span>
            <span
              class="text-xs"
              :class="
                stats.selected > 0 ? 'text-blue-500 dark:text-blue-400/90' : 'text-muted-foreground'
              "
            >
              {{ t('status.stats.selected').replace('{count}', String(stats.selected)) }}
            </span>
          </div>

          <!-- 组信息 -->
          <div class="flex shrink-0 items-center gap-1 text-purple-600 dark:text-purple-400">
            <span class="text-xs">{{
              t('status.stats.groups').replace('{count}', String(stats.groupsCount))
            }}</span>
          </div>

          <!-- 坐标系显示 -->
          <Tooltip>
            <TooltipTrigger as-child @mouseenter="isCoordinateTooltipAllowed = true">
              <div
                class="flex shrink-0 cursor-pointer items-center gap-1 rounded px-2 py-0.5 text-muted-foreground transition-colors hover:bg-accent"
                @click="handleCoordinateClick"
              >
                <RotateCw :size="14" />
                <span class="text-xs">{{ currentCoordinateLabel }}</span>
              </div>
            </TooltipTrigger>
            <TooltipContent v-if="isCoordinateTooltipAllowed">
              {{ coordinateTooltip }}
            </TooltipContent>
          </Tooltip>
        </template>
      </div>
    </div>

    <!-- 方案设置对话框 -->
    <SchemeSettingsDialog
      v-if="schemeSettingsOpen"
      v-model:open="schemeSettingsOpen"
      :scheme-id="schemeSettingsId"
    />
  </div>
</template>
