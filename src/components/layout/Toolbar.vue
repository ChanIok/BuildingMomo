<script setup lang="ts">
import { computed, ref, nextTick, onMounted, watch, onUnmounted } from 'vue'
import { useEventListener, useMediaQuery } from '@vueuse/core'
import {
  Menubar,
  MenubarContent,
  MenubarItem,
  MenubarMenu,
  MenubarSeparator,
  MenubarShortcut,
  MenubarTrigger,
  MenubarSub,
  MenubarSubContent,
  MenubarSubTrigger,
} from '@/components/ui/menubar'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
import { Button } from '@/components/ui/button'
import { ScrollArea, ScrollBar } from '@/components/ui/scroll-area'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { AnchoredHint } from '@/components/ui/anchored-hint'
import type { SchemeHistorySlot } from '@/types/schemeHistory'
import { useCommandStore } from '@/stores/commandStore'
import { useEditorStore } from '@/stores/editorStore'
import { useTabStore } from '@/stores/tabStore'
import { useI18n } from '@/composables/app/useI18n'
import {
  X,
  Archive as ArchiveIcon,
  Cloud,
  CloudAlert,
  Settings,
  BookOpen,
  FolderSearch,
  FolderKey,
  History,
  ChevronDown,
  ChevronLeft,
  Download,
  Trash2,
  CopyPlus,
  Undo2,
  Redo2,
  Focus,
} from 'lucide-vue-next'
import SettingsDialog from '@/components/dialogs/SettingsDialog.vue'
import SchemeSettingsDialog from '@/components/workspace/SchemeSettingsDialog.vue'
import ImportCodeDialog from '@/components/workspace/ImportCodeDialog.vue'
import ArchivePopover from '@/components/workspace/ArchivePopover.vue'
import CloudSchemePopover from '@/components/workspace/CloudSchemePopover.vue'
import CloudSchemeDialog from '@/components/workspace/CloudSchemeDialog.vue'
import { useSettingsStore } from '@/stores/settingsStore'
import { useNotificationStore } from '@/stores/notificationStore'
import { useNotification } from '@/composables/app/useNotification'
import { useCloudSchemeStore } from '@/stores/cloudSchemeStore'

// 使用命令系統 Store
const commandStore = useCommandStore()
const editorStore = useEditorStore()
const tabStore = useTabStore()
const settingsStore = useSettingsStore()
const notificationStore = useNotificationStore()
const notification = useNotification()
const cloudSchemeStore = useCloudSchemeStore()
const { t } = useI18n()

const isActiveCloudStatusDisconnected = computed(() => {
  const activeId = editorStore.activeSchemeId
  const scheme = editorStore.activeScheme
  if (!scheme || scheme.source.value !== 'cloud' || !activeId) return false
  const status = cloudSchemeStore.schemeId === activeId ? cloudSchemeStore.status : 'disconnected'
  return status === 'disconnected'
})

// 粗指针（触屏等）：右侧显示复制并粘贴 / 撤销 / 重做，不显示选择游戏目录与监控
const isCoarsePointer = useMediaQuery('(pointer: coarse)')

// 按分类获取命令（添加过滤）
const fileCommands = computed(() => {
  const cmds = commandStore.getCommandsByCategory('file')

  return cmds.filter((cmd) => {
    if (cmd.id === 'file.restoreWatchMode') {
      return commandStore.fileOps.canRestoreWatchMode
    }
    if (cmd.id === 'file.importFromCode' || cmd.id === 'file.joinCloudScheme') {
      return settingsStore.canUseExperimentalFeatures
    }
    return true
  })
})
const editCommands = computed(() => commandStore.getCommandsByCategory('edit'))
const selectionCommands = computed(() => commandStore.getCommandsByCategory('selection'))
const viewCommands = computed(() => commandStore.getCommandsByCategory('view'))
const quickAlignCommand = computed(() => commandStore.commandMap.get('tool.quickAlign'))
const replaceFurnitureCommand = computed(() => commandStore.commandMap.get('tool.replaceFurniture'))

// 视图预设命令（透视 + 正交六视图）
const VIEW_PRESET_IDS = [
  'view.setViewPerspective',
  'view.setViewTop',
  'view.setViewBottom',
  'view.setViewFront',
  'view.setViewBack',
  'view.setViewRight',
  'view.setViewLeft',
]

// 分组命令 ID
const NAVIGATION_CMD_IDS = ['view.focusSelection', 'view.fitToView']
const CAMERA_MODE_CMD_ID = 'view.toggleCameraMode'
const FULLSCREEN_CMD_ID = 'view.toggleFullscreen'
const COORDINATE_CMD_ID = 'view.coordinateSystem'
const TOGGLE_GIZMO_SPACE_CMD_ID = 'view.toggleGizmoSpace'
const WORKING_COORD_CMD_IDS = [
  'view.setWorkingCoordinateFromSelection',
  'view.resetWorkingCoordinate',
]

// 导航组命令（聚焦、重置视图）
const navigationCommands = computed(() =>
  viewCommands.value.filter((cmd) => NAVIGATION_CMD_IDS.includes(cmd.id))
)

// 相机模式命令
const cameraModeCommand = computed(() =>
  viewCommands.value.find((cmd) => cmd.id === CAMERA_MODE_CMD_ID)
)

// 全屏命令
const fullscreenCommand = computed(() =>
  viewCommands.value.find((cmd) => cmd.id === FULLSCREEN_CMD_ID)
)

// 坐标系命令
const coordinateCommand = computed(() =>
  viewCommands.value.find((cmd) => cmd.id === COORDINATE_CMD_ID)
)

// 切换坐标系命令
const toggleGizmoSpaceCommand = computed(() =>
  viewCommands.value.find((cmd) => cmd.id === TOGGLE_GIZMO_SPACE_CMD_ID)
)

// 工作坐标系操作命令
const workingCoordCommands = computed(() =>
  viewCommands.value.filter((cmd) => WORKING_COORD_CMD_IDS.includes(cmd.id))
)

// 视图预设命令，保持在 commandStore 中定义的顺序
const viewPresetCommands = computed(() =>
  viewCommands.value.filter((cmd) => VIEW_PRESET_IDS.includes(cmd.id))
)

// 监控状态
const watchState = computed(() => commandStore.fileOps.watchState)
const canRestoreWatchMode = computed(() => commandStore.fileOps.canRestoreWatchMode)
const watchStartCommandId = computed(() =>
  canRestoreWatchMode.value ? 'file.restoreWatchMode' : 'file.startWatchMode'
)
const schemeHistory = computed(() => {
  const openTabs = new Map<string, string>()
  for (const tab of tabStore.tabs) {
    if (tab.type === 'scheme' && tab.schemeId) openTabs.set(tab.schemeId, tab.id)
  }
  return commandStore.fileOps.schemeHistoryState.map((record) => {
    const tabId = openTabs.get(record.schemeId)
    const current = !!tabId && tabId === tabStore.activeTabId
    const status = current
      ? t('watchMode.history.current')
      : tabId
        ? t('watchMode.history.open')
        : ''
    return { record, tabId, current, status }
  })
})
const backupSchemeId = ref<string>()
const backupScheme = computed(() =>
  schemeHistory.value.find(({ record }) => record.schemeId === backupSchemeId.value)
)
const backupBackButton = ref<HTMLButtonElement>()
let backupTrigger: HTMLElement | null = null

async function showBackups(schemeId: string, event: MouseEvent) {
  backupTrigger = event.currentTarget as HTMLElement
  backupSchemeId.value = schemeId
  await nextTick()
  backupBackButton.value?.focus()
}

async function hideBackups() {
  backupSchemeId.value = undefined
  await nextTick()
  backupTrigger?.focus()
}

async function openBackup(slot: SchemeHistorySlot) {
  watchHistoryOpen.value = false
  await commandStore.fileOps.openSchemeHistory(slot.fileName, slot.updatedAt)
}

function formatBackupTime(timestamp: number) {
  const date = new Date(timestamp)
  const pad = (n: number) => String(n).padStart(2, '0')
  const day = [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-')
  return `${day}  ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

const schemeHistoryLoading = computed(() => commandStore.fileOps.schemeHistoryLoading)
const schemeHistoryAvailable = computed(() => commandStore.fileOps.schemeHistoryAvailable)
const showWatchButton = computed(
  () => !!editorStore.activeScheme || watchState.value.isActive || canRestoreWatchMode.value
)
const showArchiveButton = computed(() => watchState.value.isActive)
const showCloudButton = computed(() => editorStore.activeScheme?.source.value === 'cloud')
const hasWatchedFiles = computed(() => watchState.value.fileIndex.size > 0)

// Popover 触发器的 hover 提示（AnchoredHint：手控显隐 + Teleport，避免 Reka Tooltip/Popover 冲突）
const isWatchTooltipVisible = ref(false)
const isArchiveTooltipVisible = ref(false)
const isCloudTooltipVisible = ref(false)
const watchButtonRef = ref<HTMLElement | null>(null)
const archiveButtonRef = ref<HTMLElement | null>(null)
const cloudButtonRef = ref<HTMLElement | null>(null)

// 标签容器引用
const tabsContainer = ref<HTMLElement | null>(null)
const scrollAreaRef = ref<HTMLElement | null>(null)

// 设置对话框状态
const globalSettingsOpen = ref(false)
const schemeSettingsOpen = ref(false)
const schemeSettingsTargetId = ref('')
const importCodeDialogOpen = ref(false)
const cloudSchemeDialogOpen = ref(false)
const importCodeDialogRef = ref<InstanceType<typeof ImportCodeDialog> | null>(null)
const watchHistoryOpen = ref(false)
const archivePopoverOpen = ref(false)
const archivePopoverRef = ref<InstanceType<typeof ArchivePopover> | null>(null)
const cloudPopoverOpen = ref(false)
const isToolbarPopoverOpen = computed(
  () => watchHistoryOpen.value || archivePopoverOpen.value || cloudPopoverOpen.value
)

function handlePopoverInteractOutside(event: Event) {
  if (notificationStore.currentAlert) {
    event.preventDefault()
  }
}

// 设置按钮 Tooltip 控制（避免与对话框冲突）
const isSettingsTooltipAllowed = ref(true)

// 当设置对话框打开/关闭时，控制 Tooltip 是否渲染
watch(globalSettingsOpen, (open) => {
  // 对话框打开时禁用 Tooltip 内容
  if (open) {
    isSettingsTooltipAllowed.value = false
  }
})

watch(isToolbarPopoverOpen, (open) => {
  if (open) {
    isWatchTooltipVisible.value = false
    isArchiveTooltipVisible.value = false
    isCloudTooltipVisible.value = false
  }
})

// 打开面板时才读取磁盘上的方案历史
watch(watchHistoryOpen, (open) => {
  if (open) {
    void commandStore.fileOps.loadSchemeHistory()
  } else {
    backupSchemeId.value = undefined
    backupTrigger = null
  }
})

// 执行命令
function handleCommand(commandId: string) {
  // 特殊处理：从方案码导入命令打开对话框
  if (commandId === 'file.importFromCode') {
    importCodeDialogOpen.value = true
    return
  }

  if (commandId === 'file.joinCloudScheme') {
    cloudSchemeDialogOpen.value = true
    return
  }

  commandStore.executeCommand(commandId)
}

// 粗指针（触屏）按钮点击时触发短震动再执行命令
function handleCommandWithHaptic(commandId: string) {
  navigator.vibrate?.(10)
  handleCommand(commandId)
}

// 检查命令是否可用
function isEnabled(commandId: string): boolean {
  return commandStore.isCommandEnabled(commandId)
}

// 处理从方案码导入
async function handleImportFromCode(code: string) {
  // 设置加载状态
  importCodeDialogRef.value?.setLoading(true)

  try {
    // 调用 fileOps 的导入方法
    await commandStore.fileOps.importFromCode(code)
    // 成功后关闭对话框
    importCodeDialogOpen.value = false
  } finally {
    // 无论成功失败，都重置加载状态
    importCodeDialogRef.value?.setLoading(false)
  }
}

// 读取最新方案
async function handleImportLatest() {
  watchHistoryOpen.value = false
  await commandStore.fileOps.importFromWatchedFile()
}

async function handleOpenFromHistory(fileName: string, tabId?: string) {
  watchHistoryOpen.value = false
  if (tabId) {
    switchTab(tabId)
    return
  }
  await commandStore.fileOps.openSchemeHistory(fileName)
}

function formatRelativeTime(timestamp: number): string {
  const now = Date.now()
  const diffMs = now - timestamp
  if (diffMs < 0) {
    return t('watchMode.history.justNow')
  }

  const minutes = Math.floor(diffMs / 60000)
  if (minutes < 1) return t('watchMode.history.justNow')
  if (minutes < 60) return t('watchMode.history.minutesAgo', { n: minutes })

  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t('watchMode.history.hoursAgo', { n: hours })

  const days = Math.floor(hours / 24)
  return t('watchMode.history.daysAgo', { n: days })
}

function handleStartWatchMode() {
  handleCommand(watchStartCommandId.value)
}

async function handleClearHistory() {
  const confirmed = await notification.confirm({
    title: t('watchMode.history.clearTitle'),
    description: t('watchMode.history.clearDesc'),
    confirmText: t('common.delete'),
    cancelText: t('common.cancel'),
  })
  if (!confirmed) return
  await commandStore.fileOps.clearSchemeHistory()
}

async function handleArchiveTab(tab: { type: string; schemeId?: string }) {
  if (tab.type !== 'scheme' || !tab.schemeId) return
  await commandStore.fileOps.archiveScheme(tab.schemeId)
}

// --- 拖拽逻辑 (Pointer Events) ---

const draggingTabId = ref<string | null>(null)
const pressedTabId = ref<string | null>(null)
const pressedTabEl = ref<HTMLElement | null>(null)
const dragOffset = ref(0)
const dragStartX = ref(0)
const initialTabX = ref(0)

// 启动拖拽
function handlePointerDown(tabId: string, event: PointerEvent) {
  // 忽略非左键点击
  if (event.button !== 0) return

  // 忽略点击关闭按钮的情况
  const target = event.target as HTMLElement
  if (target.closest('button')?.getAttribute('title')?.startsWith('关闭')) {
    return
  }

  const tabEl = event.currentTarget as HTMLElement
  if (!tabEl) return

  // 记录初始状态，但不立即捕获或设置拖拽状态
  pressedTabId.value = tabId
  pressedTabEl.value = tabEl
  dragStartX.value = event.clientX
  // 记录初始位置相对视口的 x 坐标，用于后续计算回弹
  initialTabX.value = tabEl.getBoundingClientRect().x
  dragOffset.value = 0

  // 添加全局移动和释放监听
  window.addEventListener('pointermove', handlePointerMove)
  window.addEventListener('pointerup', handlePointerUp)
  window.addEventListener('pointercancel', handlePointerUp)
}

function handlePointerMove(event: PointerEvent) {
  // 如果正在拖拽
  if (draggingTabId.value) {
    // 计算偏移量
    const currentX = event.clientX
    const deltaX = currentX - dragStartX.value
    dragOffset.value = deltaX

    // --- 核心交换逻辑 ---
    // 只有移动距离超过一定阈值（防止抖动）才开始检测
    if (Math.abs(deltaX) > 10) {
      checkSwap(currentX)
    }
    return
  }

  // 如果处于待机状态（按下但未开始拖拽）
  if (pressedTabId.value) {
    const currentX = event.clientX
    const moveDist = Math.abs(currentX - dragStartX.value)

    // 移动超过阈值，开始拖拽
    if (moveDist > 5) {
      draggingTabId.value = pressedTabId.value

      // 捕获指针
      if (pressedTabEl.value) {
        try {
          pressedTabEl.value.setPointerCapture(event.pointerId)
        } catch (e) {
          // 忽略捕获失败
        }
      }

      // 更新初始偏移
      dragOffset.value = currentX - dragStartX.value
    }
  }
}

function checkSwap(cursorX: number) {
  if (!draggingTabId.value) return

  const currentIndex = tabStore.tabs.findIndex((t) => t.id === draggingTabId.value)
  if (currentIndex === -1) return

  // 获取所有标签元素
  const container = (tabsContainer.value as any)?.$el || tabsContainer.value
  if (!container) return

  const tabElements = Array.from(container.children) as HTMLElement[]

  // 检查前一个
  if (currentIndex > 0) {
    const prevEl = tabElements[currentIndex - 1]
    if (!prevEl) return

    const prevRect = prevEl.getBoundingClientRect()
    const prevCenter = prevRect.x + prevRect.width / 2

    // 如果鼠标（或者当前拖拽元素的左边缘）跨过了前一个元素的中心
    if (cursorX < prevCenter) {
      // 交换数据
      tabStore.moveTab(currentIndex, currentIndex - 1)

      // 修正 dragStartX：因为 DOM 元素位置变了，如果不修正，deltaX 会突变
      dragStartX.value -= prevRect.width // 向左换了，DOM位置变小，为了保持视觉位置，Offset需要变大，所以Start要变小
      dragOffset.value = cursorX - dragStartX.value
      return
    }
  }

  // 检查后一个
  if (currentIndex < tabStore.tabs.length - 1) {
    const nextEl = tabElements[currentIndex + 1]
    if (!nextEl) return

    const nextRect = nextEl.getBoundingClientRect()
    const nextCenter = nextRect.x + nextRect.width / 2

    if (cursorX > nextCenter) {
      tabStore.moveTab(currentIndex, currentIndex + 1)
      dragStartX.value += nextRect.width // 向右换了，DOM位置变大，为了保持视觉位置，Offset需要变小，所以Start要变大
      dragOffset.value = cursorX - dragStartX.value
    }
  }
}

function handlePointerUp() {
  // 清理状态
  draggingTabId.value = null
  pressedTabId.value = null
  pressedTabEl.value = null
  dragOffset.value = 0

  // 移除监听
  window.removeEventListener('pointermove', handlePointerMove)
  window.removeEventListener('pointerup', handlePointerUp)
  window.removeEventListener('pointercancel', handlePointerUp)
}

onUnmounted(() => {
  window.removeEventListener('pointermove', handlePointerMove)
  window.removeEventListener('pointerup', handlePointerUp)
  window.removeEventListener('pointercancel', handlePointerUp)
})

// 滚动到激活的标签
function scrollToActiveTab() {
  nextTick(() => {
    // 兼容 TransitionGroup 组件引用
    const containerEl = (tabsContainer.value as any)?.$el || tabsContainer.value
    const activeTab = containerEl?.querySelector('[data-tab-active="true"]')
    activeTab?.scrollIntoView({
      behavior: 'smooth',
      block: 'nearest',
      inline: 'center',
    })
  })
}

// 切换标签
function switchTab(tabId: string) {
  // 如果正在拖拽中且位移较大，不要触发切换（避免误触）
  if (draggingTabId.value && Math.abs(dragOffset.value) > 5) return

  tabStore.setActiveTab(tabId)

  // 复用滚动逻辑
  scrollToActiveTab()
}

// 核心关闭逻辑
function performCloseTab(tabId: string) {
  const tab = tabStore.tabs.find((t) => t.id === tabId)
  if (!tab) return

  tabStore.closeTab(tabId)

  // 如果是方案标签，同时删除对应方案数据
  if (tab.type === 'scheme' && tab.schemeId) {
    editorStore.closeScheme(tab.schemeId)
  }
}

// 关闭标签（点击 X 按钮或鼠标中键）
function handleCloseTabClick(tabId: string, event: Event) {
  event.stopPropagation()
  performCloseTab(tabId)
}

// 关闭其他标签
function closeOtherTabs(keepTabId: string) {
  // 创建副本以避免在遍历时修改数组导致的问题
  const tabsToClose = tabStore.tabs.filter((t) => t.id !== keepTabId)
  tabsToClose.forEach((t) => performCloseTab(t.id))
}

// 关闭所有标签
function closeAllTabs() {
  const tabsToClose = [...tabStore.tabs]
  tabsToClose.forEach((t) => performCloseTab(t.id))
}

// 重命名标签
function handleRenameTab(tab: any) {
  if (tab.type === 'scheme' && tab.schemeId) {
    schemeSettingsTargetId.value = tab.schemeId
    schemeSettingsOpen.value = true
  }
}

// 打开全局设置（顶部按钮）
function openGlobalSettings() {
  globalSettingsOpen.value = true
}

// 自定义滚轮事件：将垂直滚动转换为横向滚动
function handleWheel(event: WheelEvent) {
  // 如果按下 Shift 键，使用浏览器默认的横向滚动行为
  if (event.shiftKey) return

  if (!scrollAreaRef.value) return

  // 获取 ScrollArea 组件的根 DOM 元素
  const scrollAreaElement = (scrollAreaRef.value as any).$el as HTMLElement
  if (!scrollAreaElement) return

  // 查找 ScrollArea 的 viewport 元素
  const viewport = scrollAreaElement.querySelector(
    '[data-slot="scroll-area-viewport"]'
  ) as HTMLElement
  if (!viewport) return

  // 阻止默认的垂直滚动
  event.preventDefault()

  // 将垂直滚动量转换为横向滚动
  viewport.scrollLeft += event.deltaY
}

// 使用 VueUse 的 useEventListener 监听滚轮事件
onMounted(() => {
  nextTick(() => {
    if (scrollAreaRef.value) {
      const scrollAreaElement = (scrollAreaRef.value as any).$el as HTMLElement
      if (scrollAreaElement) {
        // 使用 capture: true 捕获阶段监听，确保在子元素消费事件前处理
        useEventListener(scrollAreaElement, 'wheel', handleWheel, { passive: false, capture: true })
      }
    }
  })
})

// 监听激活标签变化，自动滚动到新激活的标签
watch(
  () => tabStore.activeTabId,
  (newTabId, oldTabId) => {
    // 只在标签真正改变时滚动（覆盖导入、新建等所有场景）
    if (newTabId && newTabId !== oldTabId) {
      scrollToActiveTab()
    }
  }
)
</script>

<template>
  <div
    class="flex h-10 items-center gap-2 bg-header px-2 pt-2 text-header-foreground"
    style="--accent: var(--header-accent); --accent-foreground: var(--header-accent-foreground)"
  >
    <!-- 左侧：Menubar 菜单栏 -->
    <Menubar class="flex-none border-none bg-transparent pr-0 shadow-none">
      <!-- 文件菜单 -->
      <MenubarMenu>
        <MenubarTrigger class="text-sm font-medium">{{ t('menu.file') }}</MenubarTrigger>
        <MenubarContent :sideOffset="10">
          <template v-for="cmd in fileCommands" :key="cmd.id">
            <!-- 在"保存到游戏"、"选择游戏目录"、"从方案码导入"之前添加分隔线 -->
            <MenubarSeparator
              v-if="
                cmd.id === 'file.joinCloudScheme' ||
                cmd.id === 'file.reopenLastClosedScheme' ||
                cmd.id === 'file.import' ||
                cmd.id === 'file.saveToGame' ||
                cmd.id === 'file.startWatchMode'
              "
            />
            <MenubarItem :disabled="!isEnabled(cmd.id)" @click="handleCommand(cmd.id)">
              {{ cmd.label }}
              <MenubarShortcut v-if="cmd.shortcut">{{ cmd.shortcut }}</MenubarShortcut>
            </MenubarItem>
          </template>
        </MenubarContent>
      </MenubarMenu>

      <!-- 编辑菜单 -->
      <MenubarMenu>
        <MenubarTrigger class="text-sm font-medium">{{ t('menu.edit') }}</MenubarTrigger>
        <MenubarContent :sideOffset="10">
          <template v-for="cmd in editCommands" :key="cmd.id">
            <!-- 在"剪切 "、"移动"、"删除"、"全选"、"成组"之前添加分隔线 -->
            <MenubarSeparator
              v-if="
                cmd.id === 'edit.cut' ||
                cmd.id === 'edit.move' ||
                cmd.id === 'edit.delete' ||
                cmd.id === 'edit.group'
              "
            />
            <MenubarItem :disabled="!isEnabled(cmd.id)" @click="handleCommand(cmd.id)">
              {{ cmd.label }}
              <MenubarShortcut v-if="cmd.shortcut">{{ cmd.shortcut }}</MenubarShortcut>
            </MenubarItem>
          </template>
          <MenubarSeparator v-if="quickAlignCommand || replaceFurnitureCommand" />
          <MenubarItem
            v-if="replaceFurnitureCommand"
            :disabled="!isEnabled(replaceFurnitureCommand.id)"
            @click="handleCommand(replaceFurnitureCommand.id)"
          >
            {{ replaceFurnitureCommand.label }}
            <MenubarShortcut v-if="replaceFurnitureCommand.shortcut">{{
              replaceFurnitureCommand.shortcut
            }}</MenubarShortcut>
          </MenubarItem>
          <MenubarItem
            v-if="quickAlignCommand"
            :disabled="!isEnabled(quickAlignCommand.id)"
            @click="handleCommand(quickAlignCommand.id)"
          >
            {{ quickAlignCommand.label }}
            <MenubarShortcut v-if="quickAlignCommand.shortcut">{{
              quickAlignCommand.shortcut
            }}</MenubarShortcut>
          </MenubarItem>
        </MenubarContent>
      </MenubarMenu>

      <!-- 选择菜单（全选 / 取消 / 反选 / 同类） -->
      <MenubarMenu>
        <MenubarTrigger class="text-sm font-medium">{{ t('menu.selection') }}</MenubarTrigger>
        <MenubarContent :sideOffset="10">
          <template v-for="cmd in selectionCommands" :key="cmd.id">
            <MenubarSeparator v-if="cmd.id === 'selection.toggleAutoSelectGroup'" />
            <MenubarItem :disabled="!isEnabled(cmd.id)" @click="handleCommand(cmd.id)">
              {{ cmd.label }}
              <MenubarShortcut v-if="cmd.shortcut">{{ cmd.shortcut }}</MenubarShortcut>
            </MenubarItem>
          </template>
        </MenubarContent>
      </MenubarMenu>

      <!-- 视图菜单 -->
      <MenubarMenu>
        <MenubarTrigger class="text-sm font-medium">{{ t('menu.view') }}</MenubarTrigger>
        <MenubarContent :sideOffset="10">
          <!-- 组 1: 导航组命令（聚焦、重置视图） -->
          <template v-for="cmd in navigationCommands" :key="cmd.id">
            <MenubarItem :disabled="!isEnabled(cmd.id)" @click="handleCommand(cmd.id)">
              {{ cmd.label }}
              <MenubarShortcut v-if="cmd.shortcut">{{ cmd.shortcut }}</MenubarShortcut>
            </MenubarItem>
          </template>

          <!-- 组 1 与组 2 的分隔线 -->
          <MenubarSeparator />

          <!-- 组 2: 相机控制组令（切换相机模式） -->
          <MenubarItem
            v-if="cameraModeCommand"
            :disabled="!isEnabled(cameraModeCommand.id)"
            @click="handleCommand(cameraModeCommand.id)"
          >
            {{ cameraModeCommand.label }}
            <MenubarShortcut v-if="cameraModeCommand.shortcut">{{
              cameraModeCommand.shortcut
            }}</MenubarShortcut>
          </MenubarItem>

          <!-- 组 2 与组 3 的分隔线 -->
          <MenubarSeparator />

          <!-- 组 3: 全屏命令（独立分组） -->
          <MenubarItem
            v-if="fullscreenCommand"
            :disabled="!isEnabled(fullscreenCommand.id)"
            @click="handleCommand(fullscreenCommand.id)"
          >
            {{ fullscreenCommand.label }}
            <MenubarShortcut v-if="fullscreenCommand.shortcut">{{
              fullscreenCommand.shortcut
            }}</MenubarShortcut>
          </MenubarItem>

          <!-- 组 3 与组 4 的分隔线 -->
          <MenubarSeparator />

          <!-- 组 4: 系统设置组令（坐标系） -->
          <MenubarItem
            v-if="coordinateCommand"
            :disabled="!isEnabled(coordinateCommand.id)"
            @click="handleCommand(coordinateCommand.id)"
          >
            {{ coordinateCommand.label }}
            <MenubarShortcut v-if="coordinateCommand.shortcut">{{
              coordinateCommand.shortcut
            }}</MenubarShortcut>
          </MenubarItem>

          <!-- 组 5: 切换坐标系命令 -->
          <MenubarItem
            v-if="toggleGizmoSpaceCommand"
            :disabled="!isEnabled(toggleGizmoSpaceCommand.id)"
            @click="handleCommand(toggleGizmoSpaceCommand.id)"
          >
            {{ toggleGizmoSpaceCommand.label }}
            <MenubarShortcut v-if="toggleGizmoSpaceCommand.shortcut">{{
              toggleGizmoSpaceCommand.shortcut
            }}</MenubarShortcut>
          </MenubarItem>

          <!-- 组 6: 工作坐标系操作命令 -->
          <template v-for="cmd in workingCoordCommands" :key="cmd.id">
            <MenubarItem :disabled="!isEnabled(cmd.id)" @click="handleCommand(cmd.id)">
              {{ cmd.label }}
              <MenubarShortcut v-if="cmd.shortcut">{{ cmd.shortcut }}</MenubarShortcut>
            </MenubarItem>
          </template>

          <!-- 组 6 与视图预设之间的分隔线 -->
          <MenubarSeparator />

          <!-- 视图预设子菜单：透视视图 + 正交六视图 -->
          <MenubarSub>
            <MenubarSubTrigger>{{ t('command.view.viewPreset') }}</MenubarSubTrigger>
            <MenubarSubContent>
              <template v-for="cmd in viewPresetCommands" :key="cmd.id">
                <!-- 在"顶视图"之前添加分隔线，将透视视图与正交视图分组 -->
                <MenubarSeparator v-if="cmd.id === 'view.setViewTop'" />
                <MenubarItem :disabled="!isEnabled(cmd.id)" @click="handleCommand(cmd.id)">
                  {{ cmd.label }}
                  <MenubarShortcut v-if="cmd.shortcut">{{ cmd.shortcut }}</MenubarShortcut>
                </MenubarItem>
              </template>
            </MenubarSubContent>
          </MenubarSub>
        </MenubarContent>
      </MenubarMenu>

      <!-- 帮助菜单 -->
      <MenubarMenu>
        <MenubarTrigger class="text-sm font-medium">{{ t('menu.help') }}</MenubarTrigger>
        <MenubarContent :sideOffset="10">
          <MenubarItem @click="tabStore.openDocTab()">
            {{ t('command.help.openDocs') }}
            <MenubarShortcut>{{
              commandStore.commandMap.get('help.openDocs')?.shortcut
            }}</MenubarShortcut>
          </MenubarItem>
        </MenubarContent>
      </MenubarMenu>
    </Menubar>

    <!-- 中间：标签栏（可滚动） -->
    <ScrollArea v-show="tabStore.tabs.length > 0" ref="scrollAreaRef" class="min-w-0 flex-1">
      <TransitionGroup ref="tabsContainer" tag="div" name="tab-list" class="flex w-max gap-1 pl-1">
        <div
          v-for="tab in tabStore.tabs"
          :key="tab.id"
          @pointerdown="handlePointerDown(tab.id, $event)"
          class="flex-none touch-none"
          :style="{
            transform: draggingTabId === tab.id ? `translateX(${dragOffset}px)` : '',
            zIndex: draggingTabId === tab.id ? 50 : 'auto',
            position: 'relative',
          }"
          :class="{
            'cursor-grabbing': draggingTabId === tab.id,
            'cursor-pointer': !draggingTabId,
          }"
        >
          <ContextMenu>
            <ContextMenuTrigger as-child>
              <button
                :data-tab-active="tabStore.activeTabId === tab.id"
                @click="switchTab(tab.id)"
                @mousedown.middle.prevent
                @auxclick.middle.prevent="handleCloseTabClick(tab.id, $event)"
                class="group relative my-2 flex flex-none items-center gap-3 rounded-sm border py-1 pr-2 pl-3 text-sm font-medium shadow-xs transition-all"
                :class="
                  tabStore.activeTabId === tab.id
                    ? 'border-border bg-background text-foreground'
                    : 'border-border/60 bg-secondary/40 text-muted-foreground hover:border-border hover:bg-secondary/80'
                "
              >
                <!-- 文档标签图标 -->
                <BookOpen v-if="tab.type === 'doc'" class="h-3 w-3" />
                <Cloud
                  v-else-if="
                    tab.type === 'scheme' &&
                    tab.schemeId &&
                    editorStore.getSchemeById(tab.schemeId)?.source.value === 'cloud'
                  "
                  class="h-3 w-3"
                />

                <span class="max-w-[150px] truncate">
                  {{ tab.title }}
                </span>
                <Button
                  @click="handleCloseTabClick(tab.id, $event)"
                  variant="ghost"
                  size="icon"
                  :class="[
                    'h-4 w-4 flex-shrink-0 transition-opacity',
                    tabStore.activeTabId === tab.id
                      ? 'opacity-100'
                      : 'opacity-0 group-hover:opacity-100',
                  ]"
                  :title="`关闭 ${tab.title}`"
                >
                  <X class="h-3 w-3" />
                </Button>
              </button>
            </ContextMenuTrigger>
            <ContextMenuContent>
              <template v-if="tab.type === 'scheme'">
                <ContextMenuItem @click="handleRenameTab(tab)">
                  {{ t('common.rename') }}
                </ContextMenuItem>
                <ContextMenuSeparator />
                <ContextMenuItem
                  @click="tab.schemeId && commandStore.fileOps.duplicateScheme(tab.schemeId)"
                >
                  {{ t('scheme.duplicate') }}
                </ContextMenuItem>
                <ContextMenuItem :disabled="!watchState.isActive" @click="handleArchiveTab(tab)">
                  {{ t('archive.archiveToSet') }}
                </ContextMenuItem>
                <ContextMenuSeparator />
              </template>
              <ContextMenuItem @click="performCloseTab(tab.id)">
                {{ t('common.close') }}
              </ContextMenuItem>
              <ContextMenuItem @click="closeOtherTabs(tab.id)">
                {{ t('common.closeOthers') }}
              </ContextMenuItem>
              <ContextMenuSeparator />
              <ContextMenuItem @click="closeAllTabs()">
                {{ t('common.closeAll') }}
              </ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
        </div>
      </TransitionGroup>
      <ScrollBar orientation="horizontal" class="h-1.5" />
    </ScrollArea>

    <!-- 右侧：粗指针时显示聚焦选中/复制并粘贴/撤销/重做，否则显示监控状态 + 设置按钮 -->
    <div class="ml-auto flex flex-none items-center gap-2">
      <!-- 粗指针（触屏）：聚焦选中、复制并粘贴、撤销、重做 -->
      <template v-if="isCoarsePointer && editorStore.activeScheme">
        <Button
          variant="outline"
          size="sm"
          class="h-8 w-11 p-0"
          :disabled="!isEnabled('view.focusSelection')"
          @click="handleCommandWithHaptic('view.focusSelection')"
          :aria-label="t('command.view.focusSelection')"
        >
          <Focus class="h-4 w-4" />
        </Button>
        <Button
          variant="outline"
          size="sm"
          class="h-8 w-11 p-0"
          :disabled="!isEnabled('edit.duplicate')"
          @click="handleCommandWithHaptic('edit.duplicate')"
          :aria-label="t('command.edit.duplicate')"
        >
          <CopyPlus class="h-4 w-4" />
        </Button>
        <Button
          variant="outline"
          size="sm"
          class="h-8 w-11 p-0"
          :disabled="!isEnabled('edit.undo')"
          @click="handleCommandWithHaptic('edit.undo')"
          :aria-label="t('command.edit.undo')"
        >
          <Undo2 class="h-4 w-4" />
        </Button>
        <Button
          variant="outline"
          size="sm"
          class="h-8 w-11 p-0"
          :disabled="!isEnabled('edit.redo')"
          @click="handleCommandWithHaptic('edit.redo')"
          :aria-label="t('command.edit.redo')"
        >
          <Redo2 class="h-4 w-4" />
        </Button>
      </template>

      <!-- 非粗指针：目录授权与方案历史 -->
      <template v-else-if="showWatchButton">
        <!-- 未监控状态：提示选择游戏目录 -->
        <Tooltip v-if="!watchState.isActive">
          <TooltipTrigger as-child>
            <Button
              variant="outline"
              size="sm"
              class="flex items-center gap-2"
              :class="
                canRestoreWatchMode && 'border-amber-400/60 text-amber-700 dark:text-amber-400'
              "
              :disabled="!isEnabled(watchStartCommandId)"
              @click="handleStartWatchMode"
            >
              <FolderKey v-if="canRestoreWatchMode" class="size-3.5" />
              <FolderSearch v-else class="size-3.5" />
              <span class="text-xs">{{
                t(canRestoreWatchMode ? 'watchMode.restorePermission' : 'watchMode.clickToStart')
              }}</span>
            </Button>
          </TooltipTrigger>
          <TooltipContent :side-offset="-6">{{
            t(canRestoreWatchMode ? 'watchMode.restorePermissionTip' : 'watchMode.clickToStartTip')
          }}</TooltipContent>
        </Tooltip>

        <!-- 已监控状态：显示历史 Popover -->
        <Popover v-else v-model:open="watchHistoryOpen">
          <PopoverTrigger as-child>
            <Button
              ref="watchButtonRef"
              variant="outline"
              size="sm"
              class="cursor-default text-xs data-[state=open]:bg-accent"
              @mouseenter="isWatchTooltipVisible = true"
              @mouseleave="isWatchTooltipVisible = false"
            >
              <History class="size-3.5" />
              {{ t('watchMode.history.title') }}
              <ChevronDown class="-ml-1 size-3 text-muted-foreground" />
            </Button>
          </PopoverTrigger>
          <AnchoredHint
            :visible="isWatchTooltipVisible && !isToolbarPopoverOpen"
            :anchor="watchButtonRef"
          >
            {{ t('watchMode.history.tooltipMonitoringButton') }}
          </AnchoredHint>
          <PopoverContent class="w-80 max-w-[calc(100vw-1rem)] p-0" align="end" :side-offset="10">
            <div v-if="backupScheme" class="p-2">
              <button
                ref="backupBackButton"
                class="flex w-full cursor-default items-center gap-1 rounded-md px-1.5 py-2 text-xs font-medium hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                :aria-label="t('watchMode.history.back')"
                @click="hideBackups"
              >
                <ChevronLeft class="size-4 shrink-0 text-muted-foreground" />
                <span class="truncate">{{ backupScheme.record.name || t('scheme.unnamed') }}</span>
              </button>
              <button
                class="flex w-full cursor-default items-center justify-between rounded-md px-2 py-2 text-xs hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                @click="handleOpenFromHistory(backupScheme.record.fileName, backupScheme.tabId)"
              >
                <span class="flex items-center gap-2">
                  <span v-if="backupScheme.tabId" class="size-1.5 rounded-full bg-emerald-500" />
                  {{ t('watchMode.history.latest') }}
                </span>
                <span class="text-muted-foreground">
                  {{ t('watchMode.history.itemCount', { n: backupScheme.record.itemCount }) }}
                </span>
              </button>
              <div class="mx-2 mt-1 border-t pt-3 pb-1 text-xs text-muted-foreground">
                {{ t('watchMode.history.backups') }} · {{ t('watchMode.history.openCopy') }}
              </div>
              <button
                v-for="slot in backupScheme.record.backups"
                :key="slot.fileName"
                class="flex w-full cursor-default items-center justify-between rounded-md px-2 py-2 text-xs tabular-nums hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                @click="openBackup(slot)"
              >
                <span class="whitespace-pre">{{ formatBackupTime(slot.updatedAt) }}</span>
                <span class="text-muted-foreground">
                  {{ t('watchMode.history.itemCount', { n: slot.itemCount }) }}
                </span>
              </button>
            </div>
            <div v-show="!backupScheme" class="flex flex-col">
              <!-- 顶部操作栏 -->
              <div class="flex items-center justify-between gap-2 p-3 pb-0">
                <Button
                  size="sm"
                  class="h-8 cursor-default text-xs"
                  :disabled="!hasWatchedFiles"
                  @click="handleImportLatest"
                >
                  <Download class="mr-1.5 h-3.5 w-3.5" />
                  {{ t('watchMode.history.loadLatest') }}
                </Button>
                <Button
                  variant="outline"
                  size="icon"
                  class="h-8 w-8 flex-none cursor-default text-muted-foreground hover:text-foreground"
                  :disabled="schemeHistory.length === 0"
                  @click="handleClearHistory"
                  :title="t('watchMode.history.clear')"
                >
                  <Trash2 class="h-4 w-4" />
                </Button>
              </div>

              <p v-if="!hasWatchedFiles" class="px-3 pt-2 text-xs text-muted-foreground">
                {{ t('watchMode.history.noFiles') }}
              </p>

              <!-- 方案历史列表 -->
              <ScrollArea class="my-2 max-h-64">
                <div class="px-2">
                  <div
                    v-if="schemeHistoryLoading && schemeHistory.length === 0"
                    class="px-4 py-8 text-center text-xs text-muted-foreground"
                  >
                    {{ t('watchMode.history.loading') }}
                  </div>
                  <div
                    v-else-if="!schemeHistoryAvailable"
                    class="px-4 py-8 text-center text-xs text-muted-foreground"
                  >
                    {{ t('watchMode.history.backupPaused') }}
                  </div>
                  <div
                    v-else-if="schemeHistory.length === 0"
                    class="px-4 py-8 text-center text-xs text-muted-foreground"
                  >
                    {{ t('watchMode.history.noHistory') }}
                  </div>
                  <div
                    v-for="{ record, tabId, current, status } in schemeHistory"
                    :key="record.schemeId"
                    class="group relative rounded-md"
                    :class="
                      current
                        ? 'bg-emerald-500/10 dark:bg-emerald-400/15'
                        : 'focus-within:bg-accent hover:bg-accent'
                    "
                  >
                    <button
                      class="flex w-full cursor-default items-center gap-1.5 rounded-md px-2 py-2 text-left text-xs focus-visible:ring-2 focus-visible:ring-ring"
                      :aria-current="current ? 'true' : undefined"
                      :title="status || undefined"
                      @click="handleOpenFromHistory(record.fileName, tabId)"
                    >
                      <span class="flex w-3 shrink-0 justify-center">
                        <span v-if="tabId" class="size-1.5 rounded-full bg-emerald-500" />
                        <span v-if="status" class="sr-only">{{ status }}</span>
                      </span>
                      <span class="min-w-0 flex-1 truncate" :class="{ 'font-semibold': current }">
                        {{ record.name || t('scheme.unnamed') }}
                      </span>
                      <span class="shrink-0 text-muted-foreground">
                        {{ t('watchMode.history.itemCount', { n: record.itemCount }) }}
                      </span>
                      <span
                        class="min-w-6 shrink-0 text-right text-muted-foreground group-focus-within:opacity-0 group-hover:opacity-0"
                        :class="{ 'min-w-12': record.backups.length }"
                      >
                        · {{ formatRelativeTime(record.updatedAt) }}
                      </span>
                    </button>
                    <div
                      class="pointer-events-none absolute top-1/2 right-1 flex -translate-y-1/2 text-muted-foreground opacity-0 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100"
                    >
                      <Button
                        v-if="record.backups.length"
                        variant="ghost"
                        size="icon"
                        class="size-6 cursor-default"
                        :title="t('watchMode.history.backups')"
                        :aria-label="t('watchMode.history.backups') + ' ' + record.name"
                        @click="showBackups(record.schemeId, $event)"
                      >
                        <History class="size-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        class="size-6 cursor-default hover:text-destructive"
                        :title="t('common.delete')"
                        :aria-label="
                          t('common.delete') + ' ' + (record.name || t('scheme.unnamed'))
                        "
                        @click="commandStore.fileOps.deleteSchemeHistory(record.schemeId)"
                      >
                        <X class="size-3.5" />
                      </Button>
                    </div>
                  </div>
                </div>
                <ScrollBar orientation="vertical" />
              </ScrollArea>
            </div>
          </PopoverContent>
        </Popover>
      </template>

      <Popover v-if="showArchiveButton" v-model:open="archivePopoverOpen">
        <PopoverTrigger as-child>
          <Button
            ref="archiveButtonRef"
            variant="ghost"
            size="sm"
            class="w-8 flex-none"
            :aria-label="t('archive.title')"
            @mouseenter="isArchiveTooltipVisible = true"
            @mouseleave="isArchiveTooltipVisible = false"
          >
            <ArchiveIcon class="h-4 w-4" />
          </Button>
        </PopoverTrigger>
        <AnchoredHint
          :visible="isArchiveTooltipVisible && !isToolbarPopoverOpen"
          :anchor="archiveButtonRef"
        >
          {{ t('archive.title') }}
        </AnchoredHint>
        <PopoverContent
          class="w-[600px] max-w-[calc(100vw-1rem)] overflow-hidden bg-accent/95 p-0 backdrop-blur-md dark:bg-muted/95"
          align="end"
          sticky="always"
          :side-offset="8"
          :collision-padding="8"
          @escape-key-down="archivePopoverRef?.handleEscape($event)"
          @pointer-down-outside="handlePopoverInteractOutside"
          @focus-outside="handlePopoverInteractOutside"
        >
          <ArchivePopover ref="archivePopoverRef" v-model:open="archivePopoverOpen" />
        </PopoverContent>
      </Popover>

      <Popover v-if="showCloudButton" v-model:open="cloudPopoverOpen">
        <PopoverTrigger as-child>
          <Button
            ref="cloudButtonRef"
            variant="ghost"
            size="sm"
            class="w-8 flex-none"
            :class="
              isActiveCloudStatusDisconnected ? 'text-destructive hover:text-destructive' : ''
            "
            :aria-label="t('cloudScheme.title')"
            @mouseenter="isCloudTooltipVisible = true"
            @mouseleave="isCloudTooltipVisible = false"
          >
            <CloudAlert v-if="isActiveCloudStatusDisconnected" class="h-4 w-4" />
            <Cloud v-else class="h-4 w-4" />
          </Button>
        </PopoverTrigger>
        <AnchoredHint
          :visible="isCloudTooltipVisible && !isToolbarPopoverOpen"
          :anchor="cloudButtonRef"
        >
          {{ t('cloudScheme.title') }}
        </AnchoredHint>
        <PopoverContent
          class="w-64 p-0"
          align="end"
          :side-offset="8"
          @open-auto-focus="(e) => e.preventDefault()"
          @pointer-down-outside="handlePopoverInteractOutside"
          @focus-outside="handlePopoverInteractOutside"
        >
          <CloudSchemePopover v-model:open="cloudPopoverOpen" />
        </PopoverContent>
      </Popover>

      <!-- 设置按钮 -->
      <Tooltip>
        <TooltipTrigger as-child @mouseenter="isSettingsTooltipAllowed = true">
          <Button
            variant="ghost"
            size="sm"
            @click="openGlobalSettings"
            class="w-8 flex-none"
            :aria-label="t('settings.title')"
          >
            <Settings class="h-4 w-4" />
          </Button>
        </TooltipTrigger>
        <TooltipContent v-if="isSettingsTooltipAllowed" :side-offset="-6">
          {{ t('settings.title') }}
        </TooltipContent>
      </Tooltip>
    </div>

    <!-- 设置对话框 -->
    <SettingsDialog v-model:open="globalSettingsOpen" />
    <SchemeSettingsDialog
      v-if="schemeSettingsOpen"
      v-model:open="schemeSettingsOpen"
      :scheme-id="schemeSettingsTargetId"
    />
    <ImportCodeDialog
      ref="importCodeDialogRef"
      v-model:open="importCodeDialogOpen"
      @confirm="handleImportFromCode"
    />
    <CloudSchemeDialog v-model:open="cloudSchemeDialogOpen" />
  </div>
</template>

<style scoped>
/* 组件样式已在各自组件中定义 */
.tab-list-move {
  transition: transform 0.2s ease;
}
/* 正在被拖拽的元素不应该有过渡动画，否则会感觉迟滞 */
.tab-list-move.cursor-grabbing {
  transition: none;
}
</style>
