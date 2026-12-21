import { computed, watch, type Ref } from 'vue'
import { useUIStore } from '@/stores/uiStore'

interface CanvasPanels {
  showFurnitureLibrary: boolean
  showDyePanel: boolean
  showLightingPanel?: boolean
}

const PANEL_MARGIN = 16
const PANEL_GAP = 12
// 染色面板的 192px 空状态内容，加两侧内边距和边框。
const MIN_DYE_PANEL_WIDTH = 226

/** 协调面板重叠，不改变画布大小。 */
export function useCanvasPanels(panels: CanvasPanels, groupPanelWidth: Readonly<Ref<number>>) {
  const uiStore = useUIStore()
  const dyePanelLeft = computed(() => PANEL_MARGIN + groupPanelWidth.value + PANEL_GAP)
  const canShowAlongside = computed(
    () =>
      uiStore.editorContainerRect.width >= dyePanelLeft.value + MIN_DYE_PANEL_WIDTH + PANEL_MARGIN
  )

  watch(
    () => uiStore.groupPanelOpen,
    (open) => {
      if (!open) return
      panels.showFurnitureLibrary = false
      if (!canShowAlongside.value) {
        panels.showDyePanel = false
        if ('showLightingPanel' in panels) panels.showLightingPanel = false
      }
    },
    { immediate: true, flush: 'sync' }
  )

  watch(
    () => panels.showFurnitureLibrary,
    (open) => {
      if (open) uiStore.groupPanelOpen = false
    },
    { immediate: true, flush: 'sync' }
  )

  watch(
    () => panels.showDyePanel,
    (open) => {
      if (open && !canShowAlongside.value) uiStore.groupPanelOpen = false
    },
    { immediate: true, flush: 'sync' }
  )

  watch(
    () => panels.showLightingPanel ?? false,
    (open) => {
      if (open && !canShowAlongside.value) uiStore.groupPanelOpen = false
    },
    { immediate: true, flush: 'sync' }
  )

  // 拖宽组面板或缩小画布时，保留组面板，避免打断正在进行的拖拽。
  watch(
    canShowAlongside,
    (alongside) => {
      if (!alongside && uiStore.groupPanelOpen) {
        panels.showDyePanel = false
        if ('showLightingPanel' in panels) panels.showLightingPanel = false
      }
    },
    { flush: 'sync' }
  )

  // 使用实际显示宽度（含拖拽预览），染色内容超出剩余空间时由自身滚动。
  const dyePanelStyle = computed(() =>
    uiStore.groupPanelOpen && canShowAlongside.value
      ? {
          left: `${dyePanelLeft.value}px`,
          maxWidth: `calc(100% - ${dyePanelLeft.value + PANEL_MARGIN}px)`,
        }
      : undefined
  )

  return { dyePanelStyle }
}
