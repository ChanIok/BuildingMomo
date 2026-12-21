<script setup lang="ts">
import { computed, watch } from 'vue'
import { useEditorStore } from '@/stores/editorStore'
import { useCommandStore } from '@/stores/commandStore'
import { useInputStore } from '@/stores/inputStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useUIStore } from '@/stores/uiStore'
import { useI18n } from '@/composables/app/useI18n'
import { Button } from '@/components/ui/button'
import { Toggle } from '@/components/ui/toggle'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import Kbd from '@/components/ui/kbd/Kbd.vue'
import {
  SquareMousePointer,
  Lasso,
  Hand,
  Move,
  RotateCw,
  Scaling,
  ChevronDown,
  Package,
  Palette,
  SunMedium,
  FolderTree,
} from 'lucide-vue-next'
import IconSelectionNew from '@/components/icons/IconSelectionNew.vue'
import IconSelectionAdd from '@/components/icons/IconSelectionAdd.vue'
import IconSelectionSubtract from '@/components/icons/IconSelectionSubtract.vue'
import IconSelectionIntersect from '@/components/icons/IconSelectionIntersect.vue'
import IconSelectionToggle from '@/components/icons/IconSelectionToggle.vue'

const editorStore = useEditorStore()
const commandStore = useCommandStore()
const input = useInputStore()
const settingsStore = useSettingsStore()
const uiStore = useUIStore()
const { t } = useI18n()

// 选择工具配置
const selectionTools = computed(() => [
  {
    id: 'box',
    icon: SquareMousePointer,
    label: t('command.tool.select'),
    shortcut: input.bindings['tool.select'],
    isActive: editorStore.currentTool === 'select' && editorStore.selectionMode === 'box',
    action: () => {
      editorStore.currentTool = 'select'
      editorStore.selectionMode = 'box'
    },
  },
  {
    id: 'lasso',
    icon: Lasso,
    label: t('command.tool.lasso'),
    shortcut: input.bindings['tool.lasso'],
    isActive: editorStore.currentTool === 'select' && editorStore.selectionMode === 'lasso',
    action: () => {
      editorStore.currentTool = 'select'
      editorStore.selectionMode = 'lasso'
    },
  },
  {
    id: 'hand',
    icon: Hand,
    label: t('command.tool.hand'),
    shortcut: input.bindings['tool.hand'],
    isActive: editorStore.currentTool === 'hand',
    action: () => {
      editorStore.currentTool = 'hand'
    },
  },
])

// 选择模式配置
const selectionActions = computed(() => [
  {
    id: 'new',
    icon: IconSelectionNew,
    label: t('command.selectionAction.new'),
    shortcut: '',
  },
  {
    id: 'add',
    icon: IconSelectionAdd,
    label: t('command.selectionAction.add'),
    shortcut: input.bindings['selection.add'],
  },
  {
    id: 'subtract',
    icon: IconSelectionSubtract,
    label: t('command.selectionAction.subtract'),
    shortcut: input.bindings['selection.subtract'],
  },
  {
    id: 'intersect',
    icon: IconSelectionIntersect,
    label: t('command.selectionAction.intersect'),
    shortcut: input.bindings['selection.intersect'],
  },
  {
    id: 'toggle',
    icon: IconSelectionToggle,
    label: t('command.selectionAction.toggle'),
    shortcut: input.bindings['selection.toggleIndividual'],
  },
])

// 当前激活的选择模式
const activeSelectionAction = computed(() => {
  return selectionActions.value.find((a) => a.id === editorStore.selectionAction)
})

// 背包状态
const showFurnitureLibrary = computed({
  get: () => commandStore.showFurnitureLibrary,
  set: (val) => {
    if (val !== commandStore.showFurnitureLibrary) {
      commandStore.executeCommand('tool.toggleFurnitureLibrary')
    }
  },
})

// 染色面板状态
const showDyePanel = computed({
  get: () => commandStore.showDyePanel,
  set: (val) => {
    if (val !== commandStore.showDyePanel) {
      commandStore.executeCommand('tool.toggleDyePanel')
    }
  },
})

// 光照面板入口（仅开启家园模拟光照时显示）
const showLightingEntry = computed(
  () => settingsStore.canUseExperimentalFeatures && settingsStore.settings.lightingMode === 'home'
)

watch(showLightingEntry, (visible) => {
  if (!visible && commandStore.showLightingPanel) {
    commandStore.showLightingPanel = false
  }
})

const showLightingPanel = computed({
  get: () => commandStore.showLightingPanel,
  set: (val) => {
    if (val !== commandStore.showLightingPanel) {
      commandStore.executeCommand('tool.toggleLightingPanel')
    }
  },
})

const showGroupPanel = computed({
  get: () => uiStore.groupPanelOpen,
  set: (val) => {
    if (val !== uiStore.groupPanelOpen) {
      commandStore.executeCommand('tool.toggleGroupPanel')
    }
  },
})
</script>

<template>
  <div
    class="canvas-toolbar flex h-11 items-center gap-1.5 rounded-lg border bg-background/90 px-2 shadow-md backdrop-blur-sm"
  >
    <TooltipProvider :delay-duration="1000" :skip-delay-duration="300">
      <!-- 1. 选择工具 Toggle 组 -->
      <Tooltip v-for="tool in selectionTools" :key="tool.id">
        <TooltipTrigger as-child>
          <div class="inline-flex">
            <Toggle
              size="sm"
              :model-value="tool.isActive"
              @update:model-value="(v) => v && tool.action()"
            >
              <component :is="tool.icon" class="h-4 w-4" />
            </Toggle>
          </div>
        </TooltipTrigger>
        <TooltipContent side="top" class="text-xs">
          {{ tool.label }}
          <Kbd v-if="tool.shortcut" class="ml-1">{{ tool.shortcut }}</Kbd>
        </TooltipContent>
      </Tooltip>

      <!-- 2. 选择模式下拉菜单 -->
      <DropdownMenu>
        <DropdownMenuTrigger as-child>
          <Button variant="ghost" size="sm" class="h-8 gap-1 px-1.5">
            <Tooltip>
              <TooltipTrigger as-child>
                <div class="flex items-center gap-1">
                  <component :is="activeSelectionAction?.icon" class="h-4 w-4" />
                  <ChevronDown class="h-3 w-3" />
                </div>
              </TooltipTrigger>
              <TooltipContent side="top" class="text-xs">
                {{ activeSelectionAction?.label }}
                <Kbd v-if="activeSelectionAction?.shortcut" class="ml-1">{{
                  activeSelectionAction.shortcut
                }}</Kbd>
              </TooltipContent>
            </Tooltip>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="start">
          <DropdownMenuItem
            v-for="action in selectionActions"
            :key="action.id"
            @select="editorStore.selectionAction = action.id as any"
            class="flex items-center justify-between gap-4"
          >
            <div class="flex items-center gap-2">
              <component :is="action.icon" class="h-4 w-4" />
              <span>{{ action.label }}</span>
            </div>
            <DropdownMenuShortcut v-if="action.shortcut">
              {{ action.shortcut }}
            </DropdownMenuShortcut>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <!-- 3. 移动 Gizmo Toggle -->
      <Tooltip>
        <TooltipTrigger as-child>
          <div class="inline-flex">
            <Toggle
              size="sm"
              :model-value="editorStore.gizmoMode === 'translate'"
              @update:model-value="
                (v) => {
                  editorStore.gizmoMode = v ? 'translate' : null
                }
              "
            >
              <Move class="h-4 w-4" />
            </Toggle>
          </div>
        </TooltipTrigger>
        <TooltipContent side="top" class="text-xs">
          {{ t('command.tool.toggleTranslate') }}
          <Kbd v-if="input.bindings['tool.toggleTranslate']" class="ml-1">{{
            input.bindings['tool.toggleTranslate']
          }}</Kbd>
        </TooltipContent>
      </Tooltip>

      <!-- 4. 旋转 Gizmo Toggle -->
      <Tooltip>
        <TooltipTrigger as-child>
          <div class="inline-flex">
            <Toggle
              size="sm"
              :model-value="editorStore.gizmoMode === 'rotate'"
              @update:model-value="
                (v) => {
                  editorStore.gizmoMode = v ? 'rotate' : null
                }
              "
            >
              <RotateCw class="h-4 w-4" />
            </Toggle>
          </div>
        </TooltipTrigger>
        <TooltipContent side="top" class="text-xs">
          {{ t('command.tool.toggleRotate') }}
          <Kbd v-if="input.bindings['tool.toggleRotate']" class="ml-1">{{
            input.bindings['tool.toggleRotate']
          }}</Kbd>
        </TooltipContent>
      </Tooltip>

      <!-- 5. 缩放 Gizmo Toggle -->
      <Tooltip>
        <TooltipTrigger as-child>
          <div class="inline-flex">
            <Toggle
              size="sm"
              :model-value="editorStore.gizmoMode === 'scale'"
              @update:model-value="
                (v) => {
                  editorStore.gizmoMode = v ? 'scale' : null
                }
              "
            >
              <Scaling class="h-4 w-4" />
            </Toggle>
          </div>
        </TooltipTrigger>
        <TooltipContent side="top" class="text-xs">
          <div>
            {{ t('command.tool.toggleScale') }}
            <Kbd v-if="input.bindings['tool.toggleScale']" class="ml-1">{{
              input.bindings['tool.toggleScale']
            }}</Kbd>
          </div>
          <!-- 极简 Gizmo 不显示独立等比手柄，因此在工具提示中公开等比缩放键。 -->
          <div class="mt-1 text-muted-foreground">
            {{ t('command.tool.scaleUniformHint', { key: input.bindings['transform.uniform'] }) }}
          </div>
        </TooltipContent>
      </Tooltip>

      <!-- 分割线 -->
      <div class="h-6 w-px bg-border"></div>

      <!-- 6. 家具背包 Toggle -->
      <Tooltip>
        <TooltipTrigger as-child>
          <div class="inline-flex">
            <Toggle size="sm" v-model="showFurnitureLibrary">
              <Package class="h-4 w-4" />
            </Toggle>
          </div>
        </TooltipTrigger>
        <TooltipContent side="top" class="text-xs">
          {{ t('command.tool.toggleFurnitureLibrary') }}
          <Kbd v-if="input.bindings['tool.toggleFurnitureLibrary']" class="ml-1">{{
            input.bindings['tool.toggleFurnitureLibrary']
          }}</Kbd>
        </TooltipContent>
      </Tooltip>

      <!-- 7. 染色面板 Toggle -->
      <Tooltip>
        <TooltipTrigger as-child>
          <div class="inline-flex">
            <Toggle size="sm" v-model="showDyePanel">
              <Palette class="h-4 w-4" />
            </Toggle>
          </div>
        </TooltipTrigger>
        <TooltipContent side="top" class="text-xs">
          {{ t('command.tool.toggleDyePanel') }}
          <Kbd v-if="input.bindings['tool.toggleDyePanel']" class="ml-1">{{
            input.bindings['tool.toggleDyePanel']
          }}</Kbd>
        </TooltipContent>
      </Tooltip>

      <!-- 光照面板 Toggle（仅在模拟光照启用时显示） -->
      <Tooltip v-if="showLightingEntry">
        <TooltipTrigger as-child>
          <div class="inline-flex">
            <Toggle
              size="sm"
              v-model="showLightingPanel"
              data-lighting-panel-toggle
              :aria-label="t('command.tool.toggleLightingPanel')"
              :aria-expanded="commandStore.showLightingPanel"
            >
              <SunMedium class="h-4 w-4" />
            </Toggle>
          </div>
        </TooltipTrigger>
        <TooltipContent side="top" class="text-xs">
          {{ t('command.tool.toggleLightingPanel') }}
        </TooltipContent>
      </Tooltip>

      <!-- 8. 组面板开关 -->
      <Tooltip>
        <TooltipTrigger as-child>
          <div class="inline-flex">
            <Toggle
              size="sm"
              v-model="showGroupPanel"
              data-group-panel-toggle
              :aria-label="t('command.tool.toggleGroupPanel')"
              :aria-expanded="uiStore.groupPanelOpen"
              aria-controls="canvas-group-panel"
              :aria-keyshortcuts="input.bindings['tool.toggleGroupPanel'] || undefined"
            >
              <FolderTree class="h-4 w-4" />
            </Toggle>
          </div>
        </TooltipTrigger>
        <TooltipContent side="top" class="text-xs">
          {{ t('command.tool.toggleGroupPanel') }}
          <Kbd v-if="input.bindings['tool.toggleGroupPanel']" class="ml-1">{{
            input.bindings['tool.toggleGroupPanel']
          }}</Kbd>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  </div>
</template>

<style scoped>
.canvas-toolbar {
  --accent: color-mix(in srgb, var(--primary) 20%, transparent);
  --accent-foreground: var(--primary);
  --muted: color-mix(in srgb, var(--primary) 20%, transparent);
  --muted-foreground: var(--primary);
}

/* Toggle 选中状态使用完整的 primary 色 */
.canvas-toolbar :deep([data-slot='toggle'][data-state='on']) {
  background: var(--primary);
  color: var(--primary-foreground);
}

/* Button hover 在暗色模式下统一使用 20% 透明，覆盖默认的 50% */
.canvas-toolbar :deep([data-slot='button']:hover),
.canvas-toolbar :deep([data-slot='dropdown-menu-trigger']:hover) {
  background: var(--accent) !important;
}
</style>
