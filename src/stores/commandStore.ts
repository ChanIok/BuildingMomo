import { defineStore } from 'pinia'
import { ref, computed, watch } from 'vue'
import { useEditorStore } from './editorStore'
import { useEditorHistory } from '@/composables/editor/useEditorHistory'
import { useClipboard } from '@/composables/editor/useClipboard'
import { useEditorSelection } from '@/composables/editor/useEditorSelection'
import { useEditorGroups } from '@/composables/editor/useEditorGroups'
import { useEditorRemoval } from '@/composables/editor/useEditorRemoval'
import { useUIStore } from './uiStore'
import { useSettingsStore } from './settingsStore'
import { useFileOperations } from '@/composables/fileOps/useFileOperations'
import { useTabStore } from './tabStore'
import { useDesktopStore } from './desktopStore'
import { useI18n } from '@/composables/app/useI18n'
import { useNotification } from '@/composables/app/useNotification'
import { matrixTransform } from '@/lib/transform/matrixTransform'
import type { ViewPreset } from '@/types/editor'
import { useInputStore } from './inputStore'
import { isCommand } from '@/lib/input/bindings'

// 命令接口
export interface Command {
  id: string
  label: string
  shortcut?: string
  allowRepeat?: boolean
  category: CommandCategory
  enabled: () => boolean
  execute: () => void | Promise<void>
}

export type CommandCategory = 'file' | 'edit' | 'selection' | 'view' | 'help' | 'tool'

export const useCommandStore = defineStore('command', () => {
  const editorStore = useEditorStore()
  const { undo, redo, canUndo, canRedo } = useEditorHistory()
  const {
    copy: copyCmd,
    cut: cutCmd,
    pasteItems,
    clipboard,
    canPaste,
    canCopy,
    canCut,
    buildClipboardDataFromSelection,
  } = useClipboard()
  const { selectAll, clearSelection, invertSelection, selectSameType } = useEditorSelection()
  const { requestGroup, canGroupSelection, ungroupSelected } = useEditorGroups()
  const { canRemove, remove } = useEditorRemoval()

  const uiStore = useUIStore()
  const settingsStore = useSettingsStore()
  const desktopStore = useDesktopStore()
  const { t } = useI18n()
  const notification = useNotification()

  // 视图函数引用（需要从外部设置）
  const fitToViewFn = ref<(() => void) | null>(null)
  const focusSelectionFn = ref<(() => void) | null>(null)
  const focusItemFn = ref<((internalId: string) => void) | null>(null)

  // 视图切换函数引用（3D视图专用）
  const setViewPresetFn = ref<((preset: ViewPreset) => void) | null>(null)

  // 相机模式切换函数引用（3D视图专用，透视模式下 orbit/flight 切换）
  const toggleCameraModeFn = ref<(() => void) | null>(null)

  function isFullscreenSupported() {
    if (typeof document === 'undefined') return false
    return (
      !!document.fullscreenEnabled &&
      typeof document.documentElement.requestFullscreen === 'function'
    )
  }

  type OrientationApi = {
    lock?: (orientation: string) => Promise<void>
    unlock?: () => void
  }

  function getOrientationApi(): OrientationApi | null {
    if (typeof screen === 'undefined') return null
    const screenWithOrientation = screen as unknown as { orientation?: OrientationApi }
    return screenWithOrientation.orientation ?? null
  }

  async function tryLockLandscapeOrientation() {
    const orientationApi = getOrientationApi()
    if (!orientationApi || typeof orientationApi.lock !== 'function') return
    try {
      await orientationApi.lock('landscape')
    } catch (error) {
      // 在不支持或系统拒绝时静默降级，不影响全屏行为
      console.debug('[Command] Lock landscape orientation failed:', error)
    }
  }

  function tryUnlockOrientation() {
    const orientationApi = getOrientationApi()
    if (!orientationApi || typeof orientationApi.unlock !== 'function') return
    try {
      orientationApi.unlock()
    } catch (error) {
      // 解锁失败同样不应影响退出全屏流程
      console.debug('[Command] Unlock orientation failed:', error)
    }
  }

  async function toggleFullscreen() {
    if (typeof document === 'undefined' || !isFullscreenSupported()) return

    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen()
        tryUnlockOrientation()
      } else {
        await document.documentElement.requestFullscreen()
        await tryLockLandscapeOrientation()
      }
    } catch (error) {
      console.warn('[Command] Toggle fullscreen failed:', error)
      notification.error(t('notification.fullscreen.toggleFailed'))
    }
  }

  // 工作坐标系对话框状态
  const showCoordinateDialog = ref(false)
  const showAdvancedPasteDialog = ref(false)

  // 背包面板显示状态
  const showFurnitureLibrary = ref(false)
  // 染色面板显示状态
  const showDyePanel = ref(false)
  // 光照面板显示状态
  const showLightingPanel = ref(false)

  watch(
    () =>
      editorStore.activeScheme !== null &&
      settingsStore.canUseExperimentalFeatures &&
      settingsStore.settings.lightingMode === 'home',
    (allowed) => {
      if (!allowed && showLightingPanel.value) {
        showLightingPanel.value = false
      }
    },
    { flush: 'sync' }
  )

  // 剪贴板和文件操作
  const fileOps = useFileOperations(editorStore)

  // 定义所有命令
  const input = useInputStore()
  const definitions = computed<Command[]>(() => [
    // ===== 文件菜单 =====
    {
      id: 'file.new',
      label: t('command.file.new'),
      category: 'file',
      enabled: () => true,
      execute: () => {
        console.log('[Command] 新建空白方案')
        editorStore.createScheme()
      },
    },
    {
      id: 'file.startWatchMode',
      label: fileOps.canRestoreWatchMode.value
        ? t('watchMode.chooseAnotherDirectory')
        : t('command.file.startWatchMode'),
      category: 'file',
      enabled: () =>
        fileOps.isFileSystemAccessSupported &&
        !fileOps.watchState.value.isActive &&
        !fileOps.isPickingWatchDirectory.value,
      execute: async () => {
        console.log('[Command] 启动监控模式')
        await fileOps.startWatchMode()
      },
    },
    {
      id: 'file.restoreWatchMode',
      label: t('watchMode.restorePermission'),
      category: 'file',
      enabled: () =>
        fileOps.canRestoreWatchMode.value &&
        !fileOps.isRestoringWatchMode.value &&
        !fileOps.isPickingWatchDirectory.value,
      execute: async () => {
        await fileOps.restoreWatchMode()
      },
    },
    {
      id: 'file.stopWatchMode',
      label: t('command.file.stopWatchMode'),
      category: 'file',
      enabled: () => fileOps.watchState.value.isActive,
      execute: async () => {
        console.log('[Command] 停止监控模式')
        await fileOps.stopWatchMode()
      },
    },
    {
      id: 'file.joinCloudScheme',
      label: t('command.file.joinCloudScheme'),
      category: 'file',
      enabled: () => settingsStore.canUseExperimentalFeatures,
      execute: () => {
        console.log('[Command] 加入云方案')
      },
    },
    {
      id: 'file.importFromCode',
      label: t('command.file.importFromCode'),
      category: 'file',
      enabled: () => settingsStore.canUseExperimentalFeatures,
      execute: () => {
        console.log('[Command] 从方案码导入')
        // 由 Toolbar 组件处理，打开对话框
      },
    },
    {
      id: 'file.reopenLastClosedScheme',
      label: t('command.file.reopenLastClosedScheme'),
      category: 'file',
      enabled: () => editorStore.closedSchemesHistory.length > 0,
      execute: async () => {
        console.log('[Command] 重新打开最近关闭的方案')
        // 不写方案历史：内容在关闭前已落盘，且恢复会复用原 id，重复写入只会刷新时间戳
        await editorStore.reopenClosedScheme(0)
      },
    },
    {
      id: 'file.import',
      label: t('command.file.import'),
      category: 'file',
      enabled: () => true,
      execute: async () => {
        console.log('[Command] 导入建造数据')
        await fileOps.importJSON()
      },
    },
    {
      id: 'file.export',
      label: t('command.file.export'),
      category: 'file',
      enabled: () => (editorStore.activeScheme?.items.value.length ?? 0) > 0,
      execute: async () => {
        console.log('[Command] 导出建造数据')
        await fileOps.exportJSON()
      },
    },
    {
      id: 'file.saveToGame',
      label: t('command.file.saveToGame'),
      category: 'file',
      enabled: () =>
        fileOps.watchState.value.isActive &&
        (editorStore.activeScheme?.items.value.length ?? 0) > 0,
      execute: async () => {
        console.log('[Command] 保存到游戏')
        await fileOps.saveToGame()
      },
    },

    // ===== 工具菜单 =====
    {
      id: 'tool.select',
      label: t('command.tool.select'),
      category: 'tool',
      enabled: () => true,
      execute: () => {
        console.log('[Command] 切换选择工具')
        editorStore.currentTool = 'select'
        editorStore.selectionMode = 'box'
      },
    },
    {
      id: 'tool.lasso',
      label: t('command.tool.lasso'),
      category: 'tool',
      enabled: () => true,
      execute: () => {
        console.log('[Command] 切换套索工具')
        editorStore.currentTool = 'select'
        editorStore.selectionMode = 'lasso'
      },
    },
    {
      id: 'tool.hand',
      label: t('command.tool.hand'),
      category: 'tool',
      enabled: () => true,
      execute: () => {
        console.log('[Command] 切换拖拽工具')
        editorStore.currentTool = 'hand'
      },
    },
    {
      id: 'tool.toggleTranslate',
      label: t('command.tool.toggleTranslate'),
      category: 'tool',
      enabled: () => uiStore.viewMode === '3d',
      execute: () => {
        console.log('[Command] 切换平移模式')
        editorStore.gizmoMode = editorStore.gizmoMode === 'translate' ? null : 'translate'
      },
    },
    {
      id: 'tool.toggleRotate',
      label: t('command.tool.toggleRotate'),
      category: 'tool',
      enabled: () => uiStore.viewMode === '3d',
      execute: () => {
        console.log('[Command] 切换旋转模式')
        editorStore.gizmoMode = editorStore.gizmoMode === 'rotate' ? null : 'rotate'
      },
    },
    // 缩放沿用工具命令总线，确保菜单、快捷键和画布按钮使用同一状态入口。
    {
      id: 'tool.toggleScale',
      label: t('command.tool.toggleScale'),
      category: 'tool',
      enabled: () => uiStore.viewMode === '3d',
      execute: () => {
        console.log('[Command] 切换缩放模式')
        editorStore.gizmoMode = editorStore.gizmoMode === 'scale' ? null : 'scale'
      },
    },
    {
      id: 'tool.toggleFurnitureLibrary',
      label: t('command.tool.toggleFurnitureLibrary'),
      category: 'tool',
      enabled: () => editorStore.activeScheme !== null,
      execute: () => {
        console.log('[Command] 切换家具背包')
        const shouldOpen = !showFurnitureLibrary.value
        showFurnitureLibrary.value = shouldOpen
        if (shouldOpen) {
          showDyePanel.value = false
          showLightingPanel.value = false
        }
      },
    },
    {
      id: 'tool.toggleDyePanel',
      label: t('command.tool.toggleDyePanel'),
      category: 'tool',
      enabled: () => editorStore.activeScheme !== null,
      execute: () => {
        console.log('[Command] 切换染色面板')
        const shouldOpen = !showDyePanel.value
        showDyePanel.value = shouldOpen
        if (shouldOpen) {
          showFurnitureLibrary.value = false
          showLightingPanel.value = false
        }
      },
    },
    {
      id: 'tool.toggleLightingPanel',
      label: t('command.tool.toggleLightingPanel'),
      category: 'tool',
      enabled: () =>
        editorStore.activeScheme !== null &&
        settingsStore.canUseExperimentalFeatures &&
        settingsStore.settings.lightingMode === 'home',
      execute: () => {
        console.log('[Command] 切换光照面板')
        const shouldOpen = !showLightingPanel.value
        showLightingPanel.value = shouldOpen
        if (shouldOpen) {
          showFurnitureLibrary.value = false
          showDyePanel.value = false
        }
      },
    },
    {
      id: 'tool.toggleGroupPanel',
      label: t('command.tool.toggleGroupPanel'),
      category: 'tool',
      enabled: () => editorStore.activeScheme !== null && uiStore.viewMode === '3d',
      execute: () => {
        uiStore.groupPanelOpen = !uiStore.groupPanelOpen
      },
    },
    {
      id: 'tool.quickAlign',
      label: t('command.tool.quickAlign'),
      category: 'tool',
      enabled: () =>
        uiStore.viewMode === '3d' &&
        (editorStore.activeScheme?.selectedItemIds.value.size ?? 0) > 0,
      execute: () => {
        console.log('[Command] 快速对齐模式')
        uiStore.setSelectingQuickAlignTarget(true)
      },
    },
    {
      id: 'tool.replaceFurniture',
      label: t('command.tool.replaceFurniture'),
      category: 'tool',
      enabled: () =>
        uiStore.viewMode === '3d' &&
        (editorStore.activeScheme?.selectedItemIds.value.size ?? 0) > 0,
      execute: () => {
        console.log('[Command] 替换家具：点选目标')
        uiStore.setSelectingReplaceTarget(true)
      },
    },

    // ===== 侧边栏菜单 =====
    {
      id: 'sidebar.showSelection',
      label: t('command.sidebar.showSelection'),
      category: 'view',
      enabled: () => true,
      execute: () => {
        console.log('[Command] 切换到选中列表面板')
        uiStore.setSidebarView('structure')
      },
    },
    {
      id: 'sidebar.showTransform',
      label: t('command.sidebar.showTransform'),
      category: 'view',
      enabled: () => true,
      execute: () => {
        console.log('[Command] 切换到变换面板')
        uiStore.setSidebarView('transform')
      },
    },
    {
      id: 'sidebar.showEditorSettings',
      label: t('command.sidebar.showEditorSettings'),
      category: 'view',
      enabled: () => true,
      execute: () => {
        console.log('[Command] 切换到编辑器设置面板')
        uiStore.setSidebarView('editorSettings')
      },
    },

    {
      id: 'sidebar.showDisplaySettings',
      label: t('command.sidebar.showDisplaySettings'),
      category: 'view',
      enabled: () => true,
      execute: () => uiStore.setSidebarView('displaySettings'),
    },
    {
      id: 'sidebar.showDesktopSettings',
      label: t('command.sidebar.showDesktopSettings'),
      category: 'view',
      enabled: () => desktopStore.isDesktop,
      execute: () => uiStore.setSidebarView('desktopSettings'),
    },
    {
      id: 'sidebar.showAI',
      label: t('command.sidebar.showAI'),
      category: 'view',
      enabled: () => settingsStore.canUseExperimentalFeatures,
      execute: () => {
        console.log('[Command] 切换到AI面板')
        uiStore.setSidebarView('ai')
      },
    },

    // ===== 编辑菜单 =====
    {
      id: 'edit.undo',
      allowRepeat: true,
      label: t('command.edit.undo'),
      category: 'edit',
      // 依赖 historyVersion，使 undo/redo 后（triggerHistoryUpdate）按钮 enabled 能重新计算
      enabled: () => (void editorStore.historyVersion, canUndo()),
      execute: () => {
        console.log('[Command] 撤销')
        undo()
      },
    },
    {
      id: 'edit.redo',
      allowRepeat: true,
      label: t('command.edit.redo'),
      category: 'edit',
      enabled: () => (void editorStore.historyVersion, canRedo()),
      execute: () => {
        console.log('[Command] 重做')
        redo()
      },
    },
    {
      id: 'edit.cut',
      label: t('command.edit.cut'),
      category: 'edit',
      enabled: () => canCut(),
      execute: () => {
        console.log('[Command] 剪切')
        cutCmd()
      },
    },
    {
      id: 'edit.copy',
      label: t('command.edit.copy'),
      category: 'edit',
      enabled: () => canCopy(),
      execute: () => {
        console.log('[Command] 复制')
        copyCmd()
      },
    },
    {
      id: 'edit.duplicate',
      label: t('command.edit.duplicate'),
      category: 'edit',
      enabled: () => (editorStore.activeScheme?.selectedItemIds.value.size ?? 0) > 0,
      execute: () => {
        console.log('[Command] 复制并粘贴')
        const scheme = editorStore.activeScheme
        if (!scheme || scheme.selectedItemIds.value.size === 0) return

        // 使用辅助函数构建包含组原点信息的临时剪贴板数据
        const clipboardData = buildClipboardDataFromSelection()

        // 原地粘贴（offset 0, 0），不影响全局剪贴板
        if (clipboardData.items.length > 0) {
          pasteItems(clipboardData, 0, 0)
        }
      },
    },
    {
      id: 'edit.paste',
      label: t('command.edit.paste'),
      category: 'edit',
      enabled: () => canPaste.value,
      execute: () => {
        console.log('[Command] 粘贴')
        pasteItems(clipboard.value, 0, 0)
      },
    },
    {
      id: 'edit.advancedPaste',
      label: t('command.edit.advancedPaste'),
      category: 'edit',
      enabled: () => canPaste.value,
      execute: () => {
        console.log('[Command] 打开高级粘贴')
        showAdvancedPasteDialog.value = true
      },
    },
    {
      id: 'edit.delete',
      allowRepeat: true,
      label: t('command.edit.delete'),
      category: 'edit',
      enabled: () => canRemove(),
      execute: () => {
        console.log('[Command] 删除')
        remove()
      },
    },
    {
      id: 'edit.selectAll',
      label: t('command.edit.selectAll'),
      category: 'selection',
      enabled: () => (editorStore.activeScheme?.items.value.length ?? 0) > 0,
      execute: () => {
        console.log('[Command] 全选')
        selectAll()
      },
    },
    {
      id: 'edit.deselectAll',
      label: t('command.edit.deselectAll'),
      category: 'selection',
      enabled: () => (editorStore.activeScheme?.selectedItemIds.value.size ?? 0) > 0,
      execute: () => {
        clearSelection()
      },
    },
    {
      id: 'edit.invertSelection',
      label: t('command.edit.invertSelection'),
      category: 'selection',
      enabled: () => (editorStore.activeScheme?.items.value.length ?? 0) > 0,
      execute: () => {
        console.log('[Command] 反选')
        invertSelection()
      },
    },
    {
      id: 'edit.selectSameType',
      label: t('command.edit.selectSameType'),
      category: 'selection',
      enabled: () => (editorStore.activeScheme?.selectedItemIds.value.size ?? 0) > 0,
      execute: () => {
        console.log('[Command] 选择同类')
        selectSameType()
      },
    },
    {
      id: 'selection.toggleAutoSelectGroup',
      label: t('command.selection.toggleAutoSelectGroup'),
      category: 'selection',
      enabled: () => true,
      execute: () => {
        editorStore.autoExpandGroupSelection = !editorStore.autoExpandGroupSelection
        notification.info(
          t(
            editorStore.autoExpandGroupSelection
              ? 'notification.autoSelectGroup.enabled'
              : 'notification.autoSelectGroup.disabled'
          )
        )
      },
    },
    {
      id: 'edit.group',
      label: t('command.edit.group'),
      category: 'edit',
      // 统一由组编辑入口决定静默成组，或在跨集合且组面板打开时询问目标。
      enabled: () => canGroupSelection(),
      execute: () => {
        console.log('[Command] 成组')
        requestGroup()
      },
    },
    {
      id: 'edit.ungroup',
      label: t('command.edit.ungroup'),
      category: 'edit',
      enabled: () => {
        // 检查选中物品是否有组
        const scheme = editorStore.activeScheme
        if (!scheme) return false
        const ids = scheme.selectedItemIds.value
        if (ids.size === 0) return false
        const itemsMap = editorStore.itemsMap
        for (const id of ids) {
          if ((itemsMap.get(id)?.groupId ?? 0) > 0) return true
        }
        return false
      },
      execute: () => {
        console.log('[Command] 取消组合')
        ungroupSelected()
      },
    },

    // ===== 视图菜单 =====
    {
      id: 'view.fitToView',
      label: t('command.view.fitToView'),
      category: 'view',
      enabled: () => fitToViewFn.value !== null,
      execute: () => {
        console.log('[Command] 重置视图（适配到视图）')
        fitToViewFn.value?.()
      },
    },
    {
      id: 'view.focusSelection',
      label: t('command.view.focusSelection'),
      category: 'view',
      enabled: () =>
        (editorStore.activeScheme?.selectedItemIds.value.size ?? 0) > 0 &&
        focusSelectionFn.value !== null,
      execute: () => {
        console.log('[Command] 聚焦选中物品')
        focusSelectionFn.value?.()
      },
    },
    {
      id: 'view.coordinateSystem',
      label: t('command.view.coordinateSystem'),
      category: 'view',
      enabled: () => true,
      execute: () => {
        console.log('[Command] 打开工作坐标系设置')
        showCoordinateDialog.value = true
      },
    },
    {
      id: 'view.toggleGizmoSpace',
      label: t('command.view.toggleGizmoSpace'),
      category: 'view',
      enabled: () => uiStore.viewMode === '3d' && editorStore.activeScheme !== null,
      execute: () => {
        console.log('[Command] 切换坐标系')
        uiStore.gizmoSpace = uiStore.gizmoSpace === 'world' ? 'local' : 'world'
      },
    },
    {
      id: 'view.toggleCameraMode',
      label: t('command.view.toggleCameraMode'),
      category: 'view',
      enabled: () => toggleCameraModeFn.value !== null,
      execute: () => {
        console.log('[Command] 切换相机模式 (Orbit/Flight)')
        toggleCameraModeFn.value?.()
      },
    },
    {
      id: 'view.toggleFullscreen',
      label: t('command.view.toggleFullscreen'),
      category: 'view',
      enabled: () => isFullscreenSupported(),
      execute: () => {
        console.log('[Command] 切换网页全屏')
        void toggleFullscreen()
      },
    },
    {
      id: 'view.setWorkingCoordinateFromSelection',
      label: t('command.view.setWorkingCoordinateFromSelection'),
      category: 'view',
      enabled: () => {
        const scheme = editorStore.activeScheme
        return scheme?.selectedItemIds.value.size === 1
      },
      execute: () => {
        console.log('[Command] 从选中物体设置工作坐标系')
        const scheme = editorStore.activeScheme
        if (!scheme) return

        const selectedIds = Array.from(scheme.selectedItemIds.value)
        const firstId = selectedIds[0]
        if (firstId !== undefined) {
          const item = editorStore.itemsMap.get(firstId)
          if (item) {
            uiStore.setWorkingCoordinateSystem(
              true,
              matrixTransform.dataRotationToVisual({
                x: item.rotation.x,
                y: item.rotation.y,
                z: item.rotation.z,
              })
            )
          }
        }
      },
    },
    {
      id: 'view.resetWorkingCoordinate',
      label: t('command.view.resetWorkingCoordinate'),
      category: 'view',
      enabled: () => uiStore.workingCoordinateSystem.enabled,
      execute: () => {
        console.log('[Command] 重置工作坐标系到全局坐标系')
        uiStore.setWorkingCoordinateSystem(false, {
          x: 0,
          y: 0,
          z: 0,
        })
      },
    },

    // ===== 3D视图预设 =====
    {
      id: 'view.setViewPerspective',
      label: t('command.view.setViewPerspective'),
      category: 'view',
      enabled: () => uiStore.viewMode === '3d' && setViewPresetFn.value !== null,
      execute: () => {
        console.log('[Command] 切换到透视视图')
        setViewPresetFn.value?.('perspective')
      },
    },
    {
      id: 'view.setViewTop',
      label: t('command.view.setViewTop'),
      category: 'view',
      enabled: () => uiStore.viewMode === '3d' && setViewPresetFn.value !== null,
      execute: () => {
        console.log('[Command] 切换到顶视图')
        setViewPresetFn.value?.('top')
      },
    },
    {
      id: 'view.setViewFront',
      label: t('command.view.setViewFront'),
      category: 'view',
      enabled: () => uiStore.viewMode === '3d' && setViewPresetFn.value !== null,
      execute: () => {
        console.log('[Command] 切换到前视图')
        setViewPresetFn.value?.('front')
      },
    },
    {
      id: 'view.setViewLeft',
      label: t('command.view.setViewLeft'),
      category: 'view',
      enabled: () => uiStore.viewMode === '3d' && setViewPresetFn.value !== null,
      execute: () => {
        console.log('[Command] 切换到左侧视图')
        setViewPresetFn.value?.('left')
      },
    },
    {
      id: 'view.setViewRight',
      label: t('command.view.setViewRight'),
      category: 'view',
      enabled: () => uiStore.viewMode === '3d' && setViewPresetFn.value !== null,
      execute: () => {
        console.log('[Command] 切换到右侧视图')
        setViewPresetFn.value?.('right')
      },
    },
    {
      id: 'view.setViewBack',
      label: t('command.view.setViewBack'),
      category: 'view',
      enabled: () => uiStore.viewMode === '3d' && setViewPresetFn.value !== null,
      execute: () => {
        console.log('[Command] 切换到后视图')
        setViewPresetFn.value?.('back')
      },
    },
    {
      id: 'view.setViewBottom',
      label: t('command.view.setViewBottom'),
      category: 'view',
      enabled: () => uiStore.viewMode === '3d' && setViewPresetFn.value !== null,
      execute: () => {
        console.log('[Command] 切换到底视图')
        setViewPresetFn.value?.('bottom')
      },
    },

    // ===== 帮助菜单 =====
    {
      id: 'help.openDocs',
      label: t('command.help.openDocs'),
      category: 'help',
      enabled: () => true,
      execute: () => {
        console.log('[Command] 打开帮助文档')
        const tabStore = useTabStore()
        tabStore.openDocTab('quickstart')
      },
    },
  ])

  const commands = computed(() =>
    definitions.value.map((cmd) => ({
      ...cmd,
      shortcut: isCommand(cmd.id) ? input.bindings[cmd.id] || undefined : undefined,
    }))
  )

  // 命令映射表
  const commandMap = computed(() => {
    const map = new Map<string, Command>()
    commands.value.forEach((cmd) => map.set(cmd.id, cmd))
    return map
  })

  // 按分类获取命令
  function getCommandsByCategory(category: CommandCategory): Command[] {
    return commands.value.filter((cmd) => cmd.category === category)
  }

  // 执行命令
  function executeCommand(commandId: string) {
    const command = commandMap.value.get(commandId)
    if (!command) {
      console.warn(`Command not found: ${commandId}`)
      return
    }

    if (!command.enabled()) {
      console.warn(`Command disabled: ${commandId}`)
      return
    }

    command.execute()
  }

  // 检查命令是否可用
  function isCommandEnabled(commandId: string): boolean {
    const command = commandMap.value.get(commandId)
    return command ? command.enabled() : false
  }

  // 设置视图函数（由编辑器调用）
  function setZoomFunctions(
    fitToView: (() => void) | null,
    focusSelection?: (() => void) | null,
    focusItem?: ((internalId: string) => void) | null
  ) {
    fitToViewFn.value = fitToView
    focusSelectionFn.value = focusSelection || null
    focusItemFn.value = focusItem || null
  }

  function focusItem(internalId: string) {
    focusItemFn.value?.(internalId)
  }

  // 设置视图切换函数（由 ThreeEditor 调用）
  function setViewPresetFunction(fn: ((preset: ViewPreset) => void) | null) {
    setViewPresetFn.value = fn
  }

  // 设置相机模式切换函数（由 ThreeEditor 调用）
  function setToggleCameraModeFunction(fn: (() => void) | null) {
    toggleCameraModeFn.value = fn
  }

  return {
    commands,
    commandMap,
    clipboard,
    fileOps,
    getCommandsByCategory,
    executeCommand,
    isCommandEnabled,
    setZoomFunctions,
    focusItem,
    setViewPresetFunction,
    setToggleCameraModeFunction,
    showCoordinateDialog,
    showAdvancedPasteDialog,
    showFurnitureLibrary,
    showDyePanel,
    showLightingPanel,
  }
})
