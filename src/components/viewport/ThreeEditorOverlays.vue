<script setup lang="ts">
import { useInputStore } from '@/stores/inputStore'
import { computed, ref, watch, type CSSProperties, type Ref, type ShallowRef } from 'vue'
import { useMediaQuery, useWindowSize } from '@vueuse/core'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useI18n } from '@/composables/app/useI18n'
import { useSettingsStore } from '@/stores/settingsStore'
import { useUIStore } from '@/stores/uiStore'
import { useEditorStore } from '@/stores/editorStore'
import { Button } from '@/components/ui/button'
import type { ThreeTooltipData } from '@/composables/viewport/useThreeTooltip'
import {
  PanelBottomClose,
  PanelBottomOpen,
  PanelRightClose,
  PanelRightOpen,
  EyeOff,
} from 'lucide-vue-next'
import LoadingProgress from './LoadingProgress.vue'
import CanvasToolbar from './CanvasToolbar.vue'
import FurnitureLibrary from '@/components/panels/FurnitureLibrary.vue'
import RecentFurniturePanel from '@/components/panels/RecentFurniturePanel.vue'
import DyePanel from '@/components/panels/DyePanel.vue'
import LightingPanel from '@/components/panels/LightingPanel.vue'
import GroupPanel from '@/components/panels/GroupPanel.vue'
import { useCanvasPanels } from '@/composables/panels/useCanvasPanels'
import { useGroupPanelResize } from '@/composables/panels/useGroupPanelResize'
import DebugPanel from './DebugPanel.vue'
import FpsMonitor from './FpsMonitor.vue'

const input = useInputStore()
const { t } = useI18n()
const uiStore = useUIStore()
const editorStore = useEditorStore()

interface SelectionRect {
  x: number
  y: number
  width: number
  height: number
}

interface ContextMenuState {
  open: boolean
  x: number
  y: number
}

interface TooltipState {
  visible: Ref<boolean>
  data: ShallowRef<ThreeTooltipData | null>
  position: ShallowRef<{ x: number; y: number }>
}

interface SelectionState {
  rect: SelectionRect | null
  lasso: { x: number; y: number }[]
}

interface ViewInfo {
  isOrthographic: boolean
  controlMode: 'orbit' | 'flight'
  currentViewPreset: string | null
}

interface CameraDebugData {
  cameraPosition: [number, number, number]
  cameraLookAt: [number, number, number]
  controlMode: string
  currentViewPreset: string | null
  isOrthographic: boolean
  isViewFocused: boolean
  isNavKeyPressed: boolean
  cameraZoom: number
}

interface Props {
  contextMenu: ContextMenuState
  tooltip: TooltipState
  selection: SelectionState
  viewInfo: ViewInfo
  cameraDebugData?: CameraDebugData | null
  isDev?: boolean
  commandStore: any
}

const props = defineProps<Props>()
const tooltipElRef = ref<HTMLElement | null>(null)

function formatTooltipTransform(pos: { x: number; y: number }): string {
  return `translate3d(${pos.x + 12}px, ${pos.y - 10}px, 0) translateY(-100%)`
}

// Update tooltip position directly on the DOM node so pointer motion triggers zero Vue VDOM re-renders.
watch(
  () => props.tooltip.position.value,
  (pos) => {
    const el = tooltipElRef.value
    if (el) el.style.transform = formatTooltipTransform(pos)
  },
  { flush: 'sync' }
)
const {
  width: groupPanelWidth,
  minWidth: groupPanelMinWidth,
  maxWidth: groupPanelMaxWidth,
  panelStyle: groupPanelStyle,
  isResizing: isGroupPanelResizing,
  startResize,
  resize,
  finishResize,
  cancelPointerResize,
  resetWidth,
  resizeWithKeyboard,
} = useGroupPanelResize()
const { dyePanelStyle } = useCanvasPanels(props.commandStore, groupPanelWidth)

const emit = defineEmits<{
  'update:contextMenu': [value: ContextMenuState]
}>()

// 控制右键菜单
const contextMenuOpen = computed({
  get: () => props.contextMenu.open,
  set: (val) => {
    emit('update:contextMenu', { ...props.contextMenu, open: val })
  },
})

const settingsStore = useSettingsStore()

// 移动端（粗指针）仅显示“xx模式”，不显示操作提示
const isCoarsePointer = useMediaQuery('(pointer: coarse)')
const isCompactViewport = useMediaQuery('(max-height: 768px)')
const isNarrowWidth = useMediaQuery('(max-width: 1024px)')
const { width: viewportWidth, height: viewportHeight } = useWindowSize()

const MENU_SAFE_PADDING = 8
const TOUCH_MENU_Y_OFFSET = 12

const contextMenuCollisionPadding = {
  top: MENU_SAFE_PADDING,
  right: MENU_SAFE_PADDING,
  bottom: MENU_SAFE_PADDING,
  left: MENU_SAFE_PADDING,
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max)
}

const correctedContextMenuPoint = computed(() => {
  let x = props.contextMenu.x
  let y = props.contextMenu.y

  // 触屏轻微上移，减少手指遮挡；完整避让由 Popper collision 处理。
  if (isCoarsePointer.value) {
    y -= TOUCH_MENU_Y_OFFSET
  }

  const maxX = Math.max(MENU_SAFE_PADDING, viewportWidth.value - MENU_SAFE_PADDING)
  const maxY = Math.max(MENU_SAFE_PADDING, viewportHeight.value - MENU_SAFE_PADDING)

  x = clamp(x, MENU_SAFE_PADDING, maxX)
  y = clamp(y, MENU_SAFE_PADDING, maxY)

  return { x, y }
})

const showStatusBarToggle = computed(() => isCompactViewport.value)
const showSidebarToggle = computed(
  () => isNarrowWidth.value || isCoarsePointer.value || uiStore.sidebarCollapsed
)

const contextMenuTriggerStyle = computed<CSSProperties>(() => ({
  position: 'fixed',
  left: `${correctedContextMenuPoint.value.x}px`,
  top: `${correctedContextMenuPoint.value.y}px`,
  width: '1px',
  height: '1px',
  pointerEvents: 'none',
  opacity: 0,
}))

function getControlKeyName(key: 'orbitRotate' | 'flightLook') {
  const binding = input.bindings[key === 'orbitRotate' ? 'camera.orbitRotate' : 'camera.flightLook']
  return t(`settings.inputBindings.keysShort.${binding}`)
}

function handleViewInfoClick() {
  if (props.viewInfo.isOrthographic) return
  props.commandStore.executeCommand('view.toggleCameraMode')
}
</script>

<template>
  <div
    v-if="uiStore.isSelectingOrigin"
    class="absolute top-14 left-1/2 z-50 flex max-w-[80%] -translate-x-1/2 items-center gap-3 rounded-lg border bg-background/95 px-3 py-2 text-sm shadow-md"
    role="status"
    @pointerdown.stop
    @pointerup.stop
  >
    <span>{{
      t(
        uiStore.selectingOriginTarget?.kind === 'collection'
          ? 'groups.pickCollectionOrigin'
          : 'groups.pickGroupOrigin'
      )
    }}</span>
    <Button size="sm" variant="ghost" @click="uiStore.setSelectingOrigin(null)">{{
      t('sidebar.cancelSelecting')
    }}</Button>
  </div>
  <div
    v-if="editorStore.hiddenItemCount && !uiStore.groupPanelOpen"
    role="status"
    class="absolute bottom-18 left-4 z-30 flex h-8 max-w-[calc(100%-2rem)] items-center gap-2 rounded-md border bg-background/90 px-2.5 text-xs shadow-xs backdrop-blur-sm"
    @pointerdown.stop
    @pointerup.stop
    @dblclick.stop
  >
    <EyeOff class="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
    <span>{{ t('groups.hiddenItemCount', { count: editorStore.hiddenItemCount }) }}</span>
    <Button
      type="button"
      variant="ghost"
      size="sm"
      class="h-6 px-1.5 text-xs"
      @click.stop="editorStore.showAllGroups()"
    >
      {{ t('groups.showAll') }}
    </Button>
  </div>
  <!-- 右上角状态信息组（禁止选中文本，避免拖拽/点击时误选；容器本身透传指针事件，避免左侧空白区域遮挡画布） -->
  <div
    class="pointer-events-none absolute top-4 right-4 z-30 flex max-h-[calc(100%-5.5rem)] flex-col items-end gap-2 select-none"
  >
    <!-- 视图信息和侧边栏控制按钮（同一行） -->
    <div class="flex shrink-0 items-center gap-2">
      <!-- 视图信息 -->
      <div
        class="pointer-events-auto flex items-baseline rounded-md border bg-background/90 px-3 py-2 text-xs shadow-xs backdrop-blur-sm"
      >
        <div class="flex items-baseline gap-2">
          <div
            class="font-medium transition-colors"
            :class="{
              'cursor-pointer hover:text-primary': !viewInfo.isOrthographic && !isCoarsePointer,
              'cursor-default': viewInfo.isOrthographic || isCoarsePointer,
            }"
            @click.stop="handleViewInfoClick"
          >
            <template v-if="viewInfo.isOrthographic">
              {{ t('editor.viewMode.orthographic') }}
            </template>
            <template v-else>
              {{
                viewInfo.controlMode === 'flight'
                  ? t('editor.viewMode.flight')
                  : t('editor.viewMode.orbit')
              }}
              <span
                v-if="!isCoarsePointer && input.bindings['view.toggleCameraMode']"
                class="ml-1 text-[10px]"
                >·
                {{
                  t('editor.controls.tabSwitch', { key: input.bindings['view.toggleCameraMode'] })
                }}</span
              >
            </template>
          </div>
          <div v-if="!isCoarsePointer" class="text-[10px] text-muted-foreground">
            <template v-if="viewInfo.isOrthographic">
              {{
                t('editor.controls.ortho', {
                  pan: getControlKeyName('orbitRotate'),
                })
              }}
            </template>
            <template v-else-if="viewInfo.controlMode === 'orbit'">
              {{
                t('editor.controls.orbit', {
                  rotate: getControlKeyName('orbitRotate'),
                })
              }}
              <template v-if="input.bindings['view.focusSelection']">
                · {{ t('editor.controls.focus', { key: input.bindings['view.focusSelection'] }) }}
              </template>
            </template>
            <template v-else>
              {{
                t('editor.controls.flight', {
                  look: getControlKeyName('flightLook'),
                  up: input.bindings['camera.up'],
                  down: input.bindings['camera.down'],
                })
              }}
            </template>
          </div>
        </div>
      </div>

      <!-- 侧边栏折叠切换（宽度≤640px或移动端时显示） -->
      <button
        v-if="showSidebarToggle"
        type="button"
        class="pointer-events-auto flex h-8 w-8 items-center justify-center rounded-md border bg-background/90 text-xs shadow-xs backdrop-blur-sm hover:bg-accent"
        @click.stop="uiStore.toggleSidebar()"
      >
        <!-- 侧边栏展开时显示"关闭右侧面板"图标，折叠时显示"打开右侧面板"图标 -->
        <PanelRightClose v-if="!uiStore.sidebarCollapsed" class="h-4 w-4" />
        <PanelRightOpen v-else class="h-4 w-4" />
      </button>
    </div>

    <div
      v-if="uiStore.isSelectingQuickAlignTarget"
      class="flex items-center gap-2 rounded-md border bg-background/90 px-3 py-2 text-xs shadow-xs backdrop-blur-sm"
    >
      <span class="font-medium">{{ t('editor.quickAlign.hint') }}</span>
    </div>

    <div
      v-if="uiStore.isSelectingReplaceTarget"
      class="flex items-center gap-2 rounded-md border bg-background/90 px-3 py-2 text-xs shadow-xs backdrop-blur-sm"
    >
      <span class="font-medium">{{ t('editor.replace.hint') }}</span>
    </div>

    <!-- 加载进度显示（右上角） -->
    <LoadingProgress />

    <RecentFurniturePanel />
  </div>

  <!-- 画布工具栏（底部居中） -->
  <div class="absolute bottom-4 left-1/2 z-20 -translate-x-1/2">
    <CanvasToolbar />
  </div>

  <!-- 状态栏折叠切换（右下角，紧凑视口高度≤600px） -->
  <div v-if="showStatusBarToggle" class="absolute right-4 bottom-4 z-20">
    <button
      type="button"
      class="flex h-8 w-8 items-center justify-center rounded-md border bg-background/90 text-xs shadow-xs backdrop-blur-sm hover:bg-accent"
      @click.stop="uiStore.toggleStatusBar()"
    >
      <!-- 状态栏展开时显示“关闭底部面板”图标，折叠时显示“打开底部面板”图标 -->
      <PanelBottomClose v-if="!uiStore.statusBarCollapsed" class="h-4 w-4" />
      <PanelBottomOpen v-else class="h-4 w-4" />
    </button>
  </div>

  <!-- 左侧面板 -->
  <FurnitureLibrary v-model:open="commandStore.showFurnitureLibrary" />
  <!-- 关闭时保留面板挂载，以保持搜索和滚动位置。 -->
  <div
    v-show="uiStore.groupPanelOpen"
    id="canvas-group-panel"
    class="absolute top-4 bottom-18 left-4 z-40 max-w-[calc(100%-2rem)]"
    :style="groupPanelStyle"
    @pointerdown.stop
    @pointerup.stop
    @dblclick.stop
    @contextmenu.stop
  >
    <!-- 外观和裁剪由同一层处理，右侧拖拽手柄留在裁剪区域外。 -->
    <div class="h-full overflow-hidden rounded-md border border-border shadow-2xl backdrop-blur-sm">
      <GroupPanel />
    </div>
    <div
      role="separator"
      tabindex="0"
      aria-orientation="vertical"
      aria-controls="canvas-group-panel"
      :aria-label="t('groups.resize')"
      :aria-valuemin="groupPanelMinWidth"
      :aria-valuemax="groupPanelMaxWidth"
      :aria-valuenow="groupPanelWidth"
      :title="t('groups.resizeHint')"
      class="group absolute inset-y-1 -right-2 z-10 w-2 cursor-ew-resize touch-none outline-none select-none focus-visible:ring-1 focus-visible:ring-ring"
      @pointerdown.stop="startResize"
      @pointermove.stop="resize"
      @pointerup.stop="finishResize"
      @pointercancel.stop="cancelPointerResize"
      @lostpointercapture="cancelPointerResize"
      @dblclick.stop.prevent="resetWidth"
      @keydown="resizeWithKeyboard"
      @click.stop
      @contextmenu.stop.prevent
    >
      <span
        class="pointer-events-none absolute inset-y-0 left-0 w-px rounded-full transition-colors group-hover:bg-primary/50 group-focus-visible:bg-primary/50"
        :class="isGroupPanelResizing ? 'bg-primary/70' : 'bg-transparent'"
      />
    </div>
  </div>
  <DyePanel v-model:open="commandStore.showDyePanel" :style="dyePanelStyle" />
  <LightingPanel v-model:open="commandStore.showLightingPanel" :style="dyePanelStyle" />

  <!-- 右键菜单 -->
  <DropdownMenu v-model:open="contextMenuOpen" :modal="false">
    <!-- 虚拟触发器：不可见但存在于 DOM 中，动态定位到鼠标位置 -->
    <DropdownMenuTrigger as-child>
      <div :style="contextMenuTriggerStyle" />
    </DropdownMenuTrigger>

    <!-- 菜单内容 -->
    <DropdownMenuContent
      :side="'bottom'"
      :align="'start'"
      :side-offset="0"
      :align-offset="0"
      :prioritize-position="isCoarsePointer"
      :sticky="isCoarsePointer ? 'always' : 'partial'"
      :collision-padding="isCoarsePointer ? contextMenuCollisionPadding : 0"
      :update-position-strategy="isCoarsePointer ? 'always' : 'optimized'"
      @contextmenu.prevent.stop
      @escape-key-down="contextMenuOpen = false"
      @pointer-down-outside="contextMenuOpen = false"
    >
      <DropdownMenuItem
        :disabled="!commandStore.isCommandEnabled('edit.cut')"
        @select="commandStore.executeCommand('edit.cut')"
      >
        <span>{{ t('command.edit.cut') }}</span>
        <DropdownMenuShortcut>{{ input.bindings['edit.cut'] }}</DropdownMenuShortcut>
      </DropdownMenuItem>
      <DropdownMenuItem
        :disabled="!commandStore.isCommandEnabled('edit.copy')"
        @select="commandStore.executeCommand('edit.copy')"
      >
        <span>{{ t('command.edit.copy') }}</span>
        <DropdownMenuShortcut>{{ input.bindings['edit.copy'] }}</DropdownMenuShortcut>
      </DropdownMenuItem>
      <DropdownMenuItem
        :disabled="!commandStore.isCommandEnabled('edit.paste')"
        @select="commandStore.executeCommand('edit.paste')"
      >
        <span>{{ t('command.edit.paste') }}</span>
        <DropdownMenuShortcut>{{ input.bindings['edit.paste'] }}</DropdownMenuShortcut>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        :disabled="!commandStore.isCommandEnabled('edit.group')"
        @select="commandStore.executeCommand('edit.group')"
      >
        <span>{{ t('command.edit.group') }}</span>
        <DropdownMenuShortcut>{{ input.bindings['edit.group'] }}</DropdownMenuShortcut>
      </DropdownMenuItem>
      <DropdownMenuItem
        :disabled="!commandStore.isCommandEnabled('edit.ungroup')"
        @select="commandStore.executeCommand('edit.ungroup')"
      >
        <span>{{ t('command.edit.ungroup') }}</span>
        <DropdownMenuShortcut>{{ input.bindings['edit.ungroup'] }}</DropdownMenuShortcut>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        :disabled="!commandStore.isCommandEnabled('view.focusSelection')"
        @select="commandStore.executeCommand('view.focusSelection')"
      >
        <span>{{ t('command.view.focusSelection') }}</span>
        <DropdownMenuShortcut v-if="input.bindings['view.focusSelection']">{{
          input.bindings['view.focusSelection']
        }}</DropdownMenuShortcut>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        :disabled="!commandStore.isCommandEnabled('edit.delete')"
        @select="commandStore.executeCommand('edit.delete')"
        variant="destructive"
      >
        <span>{{ t('command.edit.delete') }}</span>
        <DropdownMenuShortcut>{{ input.bindings['edit.delete'] }}</DropdownMenuShortcut>
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>

  <!-- 3D 框选矩形 -->
  <div
    v-if="selection.rect"
    class="pointer-events-none absolute border border-blue-400/80 bg-blue-500/10"
    :style="{
      left: selection.rect.x + 'px',
      top: selection.rect.y + 'px',
      width: selection.rect.width + 'px',
      height: selection.rect.height + 'px',
    }"
  ></div>

  <!-- 3D 套索路径 -->
  <svg
    v-if="selection.lasso && selection.lasso.length > 0"
    class="pointer-events-none absolute inset-0 z-10 overflow-visible"
    style="width: 100%; height: 100%"
  >
    <polygon
      :points="selection.lasso.map((p) => `${p.x},${p.y}`).join(' ')"
      fill="rgba(59, 130, 246, 0.1)"
      stroke="rgba(96, 165, 250, 0.8)"
      stroke-width="1"
      stroke-linejoin="round"
      fill-rule="evenodd"
    />
  </svg>

  <!-- 3D Tooltip -->
  <div
    v-if="tooltip.visible.value && tooltip.data.value"
    ref="tooltipElRef"
    class="pointer-events-none absolute top-0 left-0 z-50 min-w-max rounded border bg-background/90 p-1 shadow-xl backdrop-blur-sm will-change-transform"
    :style="{
      transform: formatTooltipTransform(tooltip.data.value.position),
    }"
  >
    <div class="flex items-center gap-2 text-sm">
      <img
        v-if="tooltip.data.value.icon"
        :src="tooltip.data.value.icon"
        class="h-12 w-12 rounded"
        :alt="tooltip.data.value.name"
        @error="(e) => ((e.target as HTMLImageElement).style.display = 'none')"
      />
      <div class="flex-shrink-0 px-1">
        <div class="font-medium">{{ tooltip.data.value.name }}</div>
      </div>
      <div
        v-if="isDev"
        class="ml-1 flex flex-col border-l pl-2 font-mono text-[12px] leading-tight text-muted-foreground"
      >
        <span>ID: {{ tooltip.data.value.gameId }}</span>
        <span>INS: {{ tooltip.data.value.instanceId }}</span>
      </div>
    </div>
  </div>

  <!-- 调试面板 (开发模式) -->
  <DebugPanel v-if="isDev" :camera-data="cameraDebugData" />

  <!-- FPS 监视器 -->
  <div
    v-if="settingsStore.settings.showFpsMonitor"
    class="pointer-events-none absolute top-4 left-4 z-30 rounded-lg bg-black/65 px-2.5 py-2 backdrop-blur-sm"
  >
    <FpsMonitor />
  </div>
</template>
