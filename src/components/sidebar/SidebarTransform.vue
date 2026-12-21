<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useEditorStore } from '@/stores/editorStore'
import { useEditorManipulation } from '@/composables/editor/useEditorManipulation'
import { useUIStore } from '@/stores/uiStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useI18n } from '@/composables/app/useI18n'
import { useTransformSelection, fmt } from '@/composables/panels/useTransformSelection'
import TransformAxisInputs from './TransformAxisInputs.vue'
import TransformRotationSection from './TransformRotationSection.vue'
import TransformAlignSection from './TransformAlignSection.vue'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Switch } from '@/components/ui/switch'

const editorStore = useEditorStore()
const uiStore = useUIStore()
const settingsStore = useSettingsStore()
const { t } = useI18n()
const {
  translateSelectedItems,
  setSelectedPosition,
  scaleSelectedItemsRelative,
  setSelectedScale,
  mirrorSelectedItems,
} = useEditorManipulation()

// 使用抽取的 composable
const {
  selectionInfo,
  isScaleAllowed,
  alignReferenceItemName,
  isRotationXAllowed,
  isRotationYAllowed,
} = useTransformSelection()

// 位置和缩放默认为绝对模式 (false)
const isPositionRelative = ref(false)
const isScaleRelative = ref(false)

// 范围模式：pivot（轴点范围）或 bbox（包围盒范围）
// box/model 显示模式下默认使用包围盒范围
function isVolumeDisplayMode(mode: 'box' | 'icon' | 'simple-box' | 'model') {
  return mode === 'box' || mode === 'model'
}

const rangeMode = ref<'pivot' | 'bbox'>(
  isVolumeDisplayMode(settingsStore.settings.threeDisplayMode) ? 'bbox' : 'pivot'
)

watch(
  () => settingsStore.settings.threeDisplayMode,
  (mode, prev) => {
    if (!isVolumeDisplayMode(mode)) return
    if (prev === undefined || !isVolumeDisplayMode(prev)) {
      rangeMode.value = 'bbox'
    }
  },
  { immediate: true }
)

// 定点旋转状态（提升到父组件，防止子组件卸载时丢失）
const customPivotEnabled = ref(false)

// 位置相对输入的临时状态
const positionState = ref({ x: 0, y: 0, z: 0 })
// 缩放输入的临时状态（相对模式默认为 1，因为是乘法）
const scaleState = ref({ x: 1, y: 1, z: 1 })

// Tabs 绑定的计算属性
const positionMode = computed({
  get: () => (isPositionRelative.value ? 'relative' : 'absolute'),
  set: (val) => {
    isPositionRelative.value = val === 'relative'
  },
})

const scaleMode = computed({
  get: () => (isScaleRelative.value ? 'relative' : 'absolute'),
  set: (val) => {
    isScaleRelative.value = val === 'relative'
  },
})

function formatWorkingRotation() {
  const { rotation } = uiStore.workingCoordinateSystem
  return `${fmt(rotation.x)}°, ${fmt(rotation.y)}°, ${fmt(rotation.z)}°`
}

// 监听选择变化以重置输入
watch(
  [
    () => editorStore.activeSchemeId,
    () => editorStore.activeScheme?.selectedItemIds.value,
    () => editorStore.selectionVersion,
  ],
  () => {
    positionState.value = { x: 0, y: 0, z: 0 }
    scaleState.value = { x: 1, y: 1, z: 1 }
  }
)

// 位置值（根据模式）
const positionValue = computed(() => {
  if (!selectionInfo.value) return { x: 0, y: 0, z: 0 }
  if (isPositionRelative.value) {
    return positionState.value
  } else {
    return selectionInfo.value.center
  }
})

// 缩放值（根据模式）
// 与视口局部 X/Y 对齐：存档 Scale.X↔局部 Y、Scale.Y↔局部 X（见 matrixTransform），故 UI 的 x/y 与 Scale.X/Y 交叉绑定
const scaleValue = computed(() => {
  if (!selectionInfo.value) return { x: 1, y: 1, z: 1 }
  if (isScaleRelative.value) {
    return scaleState.value
  }
  const s = selectionInfo.value.scale
  return { x: s.y, y: s.x, z: s.z }
})

// 更新位置
function updatePosition(axis: 'x' | 'y' | 'z', value: number) {
  if (!selectionInfo.value) return
  if (!editorStore.activeScheme) return

  if (isPositionRelative.value) {
    // 相对模式：值为增量
    const delta = value
    if (delta === 0) return

    // 构造工作坐标系下的增量向量
    const workingDelta = { x: 0, y: 0, z: 0 }
    workingDelta[axis] = delta

    // 使用 uiStore 统一转换：工作坐标系增量 -> 数据空间增量
    const dataDelta = uiStore.workingDeltaToData(workingDelta)

    // 通过明确的平移入口提交数据空间增量。
    translateSelectedItems(dataDelta)

    // 重置输入为0
    positionState.value[axis] = 0
  } else {
    // 绝对模式
    // 用户输入的是工作坐标系下的目标值
    // 结合其他两个轴的当前值，构造完整的坐标点，然后转回数据空间
    const currentWorking = selectionInfo.value.center
    const newWorkingPos = { ...currentWorking, [axis]: value }

    // 使用 uiStore 统一转换：工作坐标系 -> 数据空间
    const newDataPos = uiStore.workingToData(newWorkingPos)

    // 绝对位置入口负责把目标参考点转换为整组选中物品的位移。
    setSelectedPosition(newDataPos)
  }
}

// 更新缩放：组件始终传递视觉轴，存档轴映射集中在共享缩放模块内。
function updateScale(axis: 'x' | 'y' | 'z', value: number) {
  if (!selectionInfo.value) return

  if (isScaleRelative.value) {
    // 相对模式：值为乘数（例如 1.5 表示放大到 1.5 倍）
    const multiplier = value
    if (multiplier === 1) return // 乘以 1 无变化

    // 相对缩放与 Gizmo 共用 Pivot、工作坐标系和纯计算函数。
    scaleSelectedItemsRelative(axis, multiplier)

    // 重置输入为1
    scaleState.value[axis] = 1
  } else {
    // 绝对模式只设置指定视觉轴的自身 Scale，不改变选择内的相对位置。
    setSelectedScale(axis, value)
  }
}

// 更新范围
function updateBounds(axis: 'x' | 'y' | 'z', type: 'min' | 'max', value: number) {
  if (!editorStore.activeScheme) return

  // 根据当前范围模式选择对应的 bounds
  const currentBounds =
    rangeMode.value === 'pivot' ? selectionInfo.value?.bounds : selectionInfo.value?.bboxBounds
  if (!currentBounds) return

  const currentVal = currentBounds[type][axis]
  const delta = value - currentVal

  if (delta === 0) return

  // 构造工作坐标系下的位移向量
  const workingDelta = { x: 0, y: 0, z: 0 }
  workingDelta[axis] = delta

  // 使用 uiStore 统一转换：工作坐标系增量 -> 数据空间增量
  const dataDelta = uiStore.workingDeltaToData(workingDelta)

  // 范围输入最终也是一次明确的数据空间平移。
  translateSelectedItems(dataDelta)
}
</script>

<template>
  <div v-if="selectionInfo" class="p-4">
    <div class="flex flex-col items-stretch gap-3">
      <p v-if="selectionInfo.originCollectionName" class="text-xs text-primary">
        {{ t('groups.collectionOriginReference', { name: selectionInfo.originCollectionName }) }}
      </p>
      <p v-else-if="selectionInfo.partialCollection" class="text-xs text-muted-foreground">
        {{ t('groups.partialTransform') }}
      </p>
      <!-- 位置 -->
      <div class="flex flex-col items-stretch gap-2">
        <div class="flex flex-wrap items-center justify-between gap-y-2">
          <div class="flex items-center gap-1">
            <label class="text-xs font-semibold text-sidebar-foreground">{{
              t('transform.position')
            }}</label>
            <!-- Local 模式提示 (单选时显示) -->
            <TooltipProvider v-if="uiStore.gizmoSpace === 'local' && selectionInfo?.count === 1">
              <Tooltip :delay-duration="300">
                <TooltipTrigger as-child>
                  <span class="cursor-help text-[10px] text-primary">{{
                    t('transform.localCoord')
                  }}</span>
                </TooltipTrigger>
                <TooltipContent class="text-xs" variant="light">
                  {{ t('transform.localCoordTip') }}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
            <!-- 工作坐标系提示 -->
            <TooltipProvider v-else-if="uiStore.workingCoordinateSystem.enabled">
              <Tooltip :delay-duration="300">
                <TooltipTrigger as-child>
                  <span class="cursor-help text-[10px] text-primary">{{
                    t('transform.workingCoord')
                  }}</span>
                </TooltipTrigger>
                <TooltipContent class="text-xs" variant="light">
                  <div
                    v-html="
                      t('transform.workingCoordTip', {
                        angle: formatWorkingRotation(),
                      })
                    "
                  ></div>
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </div>
          <Tabs v-model="positionMode" class="w-auto">
            <TabsList class="h-6 p-0.5">
              <TabsTrigger
                value="absolute"
                class="h-full px-2 text-[10px] data-[state=active]:bg-background data-[state=active]:shadow-sm"
              >
                {{ t('transform.absolute') }}
              </TabsTrigger>
              <TabsTrigger
                value="relative"
                class="h-full px-2 text-[10px] data-[state=active]:bg-background data-[state=active]:shadow-sm"
              >
                {{ t('transform.relative') }}
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        <TransformAxisInputs
          :model-value="positionValue"
          :mode="positionMode"
          :formatter="fmt"
          @update:x="updatePosition('x', $event)"
          @update:y="updatePosition('y', $event)"
          @update:z="updatePosition('z', $event)"
        />
      </div>

      <!-- 旋转 -->
      <TransformRotationSection
        :selection-info="selectionInfo"
        :is-rotation-x-allowed="isRotationXAllowed"
        :is-rotation-y-allowed="isRotationYAllowed"
        v-model:custom-pivot-enabled="customPivotEnabled"
      />

      <!-- 缩放 -->
      <div v-if="isScaleAllowed" class="flex flex-col items-stretch gap-2">
        <div class="flex flex-wrap items-center justify-between gap-y-2">
          <label class="text-xs font-semibold text-sidebar-foreground">{{
            t('transform.scale')
          }}</label>
          <Tabs v-model="scaleMode" class="w-auto">
            <TabsList class="h-6 p-0.5">
              <TabsTrigger
                value="absolute"
                class="h-full px-2 text-[10px] data-[state=active]:bg-background data-[state=active]:shadow-sm"
              >
                {{ t('transform.absolute') }}
              </TabsTrigger>
              <TabsTrigger
                value="relative"
                class="h-full px-2 text-[10px] data-[state=active]:bg-background data-[state=active]:shadow-sm"
              >
                {{ t('transform.relative') }}
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        <TransformAxisInputs
          :model-value="scaleValue"
          :mode="scaleMode"
          :default-value="1"
          :formatter="fmt"
          @update:x="updateScale('x', $event)"
          @update:y="updateScale('y', $event)"
          @update:z="updateScale('z', $event)"
        />
      </div>

      <!-- 对齐与分布 -->
      <TransformAlignSection
        :selection-info="selectionInfo"
        :align-reference-item-name="alignReferenceItemName"
      />

      <!-- 镜像 -->
      <div v-if="isScaleAllowed" class="flex flex-col items-stretch gap-2">
        <div class="flex flex-wrap items-center justify-between gap-y-2">
          <div class="flex items-center gap-1">
            <label class="text-xs font-semibold text-sidebar-foreground">{{
              t('transform.mirror')
            }}</label>
            <TooltipProvider v-if="uiStore.workingCoordinateSystem.enabled">
              <Tooltip :delay-duration="300">
                <TooltipTrigger as-child>
                  <span class="cursor-help text-[10px] text-primary">{{
                    t('transform.workingCoord')
                  }}</span>
                </TooltipTrigger>
                <TooltipContent class="text-xs" variant="light">
                  <div
                    v-html="
                      t('transform.workingCoordTip', {
                        angle: formatWorkingRotation(),
                      })
                    "
                  ></div>
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </div>
        </div>
        <!-- 镜像旋转开关 -->
        <div class="flex items-center justify-between gap-2">
          <TooltipProvider>
            <Tooltip :delay-duration="300">
              <TooltipTrigger as-child>
                <label
                  for="mirror-rotation-toggle"
                  class="cursor-pointer text-xs text-sidebar-foreground hover:text-foreground"
                >
                  {{ t('transform.mirrorWithRotation') }}
                </label>
              </TooltipTrigger>
              <TooltipContent class="text-xs" variant="light">
                {{ t('transform.mirrorWithRotationHint') }}
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
          <Switch id="mirror-rotation-toggle" v-model="settingsStore.settings.mirrorWithRotation" />
        </div>
        <div class="grid grid-cols-3 gap-2">
          <button
            @click="mirrorSelectedItems('x')"
            class="flex items-center justify-center gap-1.5 rounded-md bg-sidebar-accent px-3 py-2 text-xs font-medium text-sidebar-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
          >
            <span class="text-[10px] font-bold text-red-500 dark:text-red-500/90">X</span>
          </button>
          <button
            @click="mirrorSelectedItems('y')"
            class="flex items-center justify-center gap-1.5 rounded-md bg-sidebar-accent px-3 py-2 text-xs font-medium text-sidebar-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
          >
            <span class="text-[10px] font-bold text-green-500 dark:text-green-500/90">Y</span>
          </button>
          <button
            @click="mirrorSelectedItems('z')"
            class="flex items-center justify-center gap-1.5 rounded-md bg-sidebar-accent px-3 py-2 text-xs font-medium text-sidebar-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
          >
            <span class="text-[10px] font-bold text-blue-500 dark:text-blue-500/90">Z</span>
          </button>
        </div>
      </div>
    </div>

    <!-- 范围 -->
    <div
      v-if="selectionInfo.bounds"
      class="mt-3 flex flex-col gap-3 border-t border-sidebar-border pt-3"
    >
      <div class="flex flex-col gap-2">
        <div class="flex items-center justify-between">
          <div class="flex items-center gap-2">
            <span class="text-xs text-secondary-foreground">{{ t('transform.range') }}</span>
            <TooltipProvider v-if="uiStore.workingCoordinateSystem.enabled">
              <Tooltip :delay-duration="300">
                <TooltipTrigger as-child>
                  <span class="cursor-help text-[10px] text-primary">{{
                    t('transform.workingCoord')
                  }}</span>
                </TooltipTrigger>
                <TooltipContent class="text-xs" variant="light">
                  <div
                    v-html="
                      t('transform.rangeTip', {
                        angle: formatWorkingRotation(),
                      })
                    "
                  ></div>
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </div>
          <Tabs v-model="rangeMode" class="w-auto">
            <TabsList class="h-6 p-0.5">
              <TabsTrigger
                value="pivot"
                class="h-full px-2 text-[10px] data-[state=active]:bg-background data-[state=active]:shadow-sm"
              >
                {{ t('transform.rangeModePivot') }}
              </TabsTrigger>
              <TabsTrigger
                value="bbox"
                :disabled="rangeMode === 'bbox' ? !selectionInfo.bboxBounds : !selectionInfo.bounds"
                class="h-full px-2 text-[10px] data-[state=active]:bg-background data-[state=active]:shadow-sm"
              >
                {{ t('transform.rangeModeBBox') }}
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        <!-- X Axis -->
        <div class="flex items-center gap-2">
          <span class="w-3 text-[10px] font-bold text-red-500 select-none dark:text-red-500/90"
            >X</span
          >
          <div class="flex flex-1 items-center gap-2">
            <input
              type="number"
              step="any"
              :value="
                fmt(
                  (rangeMode === 'pivot' ? selectionInfo.bounds : selectionInfo.bboxBounds)?.min
                    .x ?? 0
                )
              "
              @change="
                (e) => updateBounds('x', 'min', Number((e.target as HTMLInputElement).value))
              "
              class="w-full min-w-0 flex-1 [appearance:textfield] rounded-md bg-sidebar-accent px-2 py-1 text-right text-xs text-sidebar-foreground ring-1 ring-transparent transition-all outline-none hover:bg-accent focus:bg-background focus:ring-ring [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
            />
            <span class="text-[10px] text-muted-foreground">~</span>
            <input
              type="number"
              step="any"
              :value="
                fmt(
                  (rangeMode === 'pivot' ? selectionInfo.bounds : selectionInfo.bboxBounds)?.max
                    .x ?? 0
                )
              "
              @change="
                (e) => updateBounds('x', 'max', Number((e.target as HTMLInputElement).value))
              "
              class="w-full min-w-0 flex-1 [appearance:textfield] rounded-md bg-sidebar-accent px-2 py-1 text-right text-xs text-sidebar-foreground ring-1 ring-transparent transition-all outline-none hover:bg-accent focus:bg-background focus:ring-ring [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
            />
          </div>
        </div>

        <!-- Y Axis -->
        <div class="flex items-center gap-2">
          <span class="w-3 text-[10px] font-bold text-green-500 select-none dark:text-green-500/90"
            >Y</span
          >
          <div class="flex flex-1 items-center gap-2">
            <input
              type="number"
              step="any"
              :value="
                fmt(
                  (rangeMode === 'pivot' ? selectionInfo.bounds : selectionInfo.bboxBounds)?.min
                    .y ?? 0
                )
              "
              @change="
                (e) => updateBounds('y', 'min', Number((e.target as HTMLInputElement).value))
              "
              class="w-full min-w-0 flex-1 [appearance:textfield] rounded-md bg-sidebar-accent px-2 py-1 text-right text-xs text-sidebar-foreground ring-1 ring-transparent transition-all outline-none hover:bg-accent focus:bg-background focus:ring-ring [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
            />
            <span class="text-[10px] text-muted-foreground">~</span>
            <input
              type="number"
              step="any"
              :value="
                fmt(
                  (rangeMode === 'pivot' ? selectionInfo.bounds : selectionInfo.bboxBounds)?.max
                    .y ?? 0
                )
              "
              @change="
                (e) => updateBounds('y', 'max', Number((e.target as HTMLInputElement).value))
              "
              class="w-full min-w-0 flex-1 [appearance:textfield] rounded-md bg-sidebar-accent px-2 py-1 text-right text-xs text-sidebar-foreground ring-1 ring-transparent transition-all outline-none hover:bg-accent focus:bg-background focus:ring-ring [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
            />
          </div>
        </div>

        <!-- Z Axis -->
        <div class="flex items-center gap-2">
          <span class="w-3 text-[10px] font-bold text-blue-500 select-none dark:text-blue-500/90"
            >Z</span
          >
          <div class="flex flex-1 items-center gap-2">
            <input
              type="number"
              step="any"
              :value="
                fmt(
                  (rangeMode === 'pivot' ? selectionInfo.bounds : selectionInfo.bboxBounds)?.min
                    .z ?? 0
                )
              "
              @change="
                (e) => updateBounds('z', 'min', Number((e.target as HTMLInputElement).value))
              "
              class="w-full min-w-0 flex-1 [appearance:textfield] rounded-md bg-sidebar-accent px-2 py-1 text-right text-xs text-sidebar-foreground ring-1 ring-transparent transition-all outline-none hover:bg-accent focus:bg-background focus:ring-ring [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
            />
            <span class="text-[10px] text-muted-foreground">~</span>
            <input
              type="number"
              step="any"
              :value="
                fmt(
                  (rangeMode === 'pivot' ? selectionInfo.bounds : selectionInfo.bboxBounds)?.max
                    .z ?? 0
                )
              "
              @change="
                (e) => updateBounds('z', 'max', Number((e.target as HTMLInputElement).value))
              "
              class="w-full min-w-0 flex-1 [appearance:textfield] rounded-md bg-sidebar-accent px-2 py-1 text-right text-xs text-sidebar-foreground ring-1 ring-transparent transition-all outline-none hover:bg-accent focus:bg-background focus:ring-ring [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
            />
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
