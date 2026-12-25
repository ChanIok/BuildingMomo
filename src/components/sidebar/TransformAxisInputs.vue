<script setup lang="ts">
import SidebarNumberInput from './SidebarNumberInput.vue'
import { computed } from 'vue'

interface Props {
  modelValue: { x: number; y: number; z: number }
  mode: 'absolute' | 'relative'
  defaultValue?: number // 相对模式的默认值（位置=0，缩放=1）
  min?: number // 可选输入下限；缩放输入（defaultValue > 0）默认强制 0.01
  axes?: ('x' | 'y' | 'z')[] // 可选显示哪些轴
  disabled?: Partial<Record<'x' | 'y' | 'z', boolean>>
  cols?: 2 | 3 // 列数布局
  formatter?: (value: number) => number | string // 显示格式化
}

const props = withDefaults(defineProps<Props>(), {
  defaultValue: 0,
  axes: () => ['x', 'y', 'z'],
  disabled: () => ({}),
  cols: 2,
  formatter: (v: number) => v,
})

const emit = defineEmits<{
  (e: 'update:x', value: number): void
  (e: 'update:y', value: number): void
  (e: 'update:z', value: number): void
}>()

// 计算显示值
function computeDisplayValue(axis: 'x' | 'y' | 'z'): string {
  const value = props.modelValue[axis]
  if (props.mode === 'relative' && value === props.defaultValue) {
    return ''
  }
  return String(props.formatter(value))
}

// 显示的轴
const visibleAxes = computed(() => {
  return props.axes.filter((axis) => !props.disabled[axis])
})

// 网格列数样式
const gridClass = computed(() => {
  return props.cols === 3 ? 'grid-cols-3' : 'grid-cols-2'
})

// 有效下限：显式传入优先，缩放输入默认 0.01，避免 0 或负缩放
const effectiveMin = computed(() => {
  if (props.min !== undefined) return props.min
  return props.defaultValue > 0 ? 0.01 : undefined
})

// 获取占位符
function getPlaceholder(): string {
  return props.mode === 'relative' ? String(props.defaultValue) : ''
}

// 更新值
function updateValue(axis: 'x' | 'y' | 'z', value: number) {
  if (effectiveMin.value !== undefined && value < effectiveMin.value) {
    value = effectiveMin.value
  }
  if (axis === 'x') {
    emit('update:x', value)
  } else if (axis === 'y') {
    emit('update:y', value)
  } else {
    emit('update:z', value)
  }
}

// 轴颜色配置
const axisColors = {
  x: 'text-red-500 dark:text-red-500/90',
  y: 'text-green-500 dark:text-green-500/90',
  z: 'text-blue-500 dark:text-blue-500/90',
}
</script>

<template>
  <div class="grid gap-2" :class="gridClass">
    <template v-for="axis in visibleAxes" :key="axis">
      <div
        class="group relative flex items-center rounded-md bg-sidebar-accent px-2 py-1 ring-1 ring-transparent transition-all focus-within:bg-background focus-within:ring-ring hover:bg-accent"
      >
        <span
          class="mr-1.5 cursor-ew-resize text-[10px] font-bold select-none"
          :class="axisColors[axis]"
        >
          {{ axis.toUpperCase() }}
        </span>
        <SidebarNumberInput
          step="any"
          :min="effectiveMin"
          :value="computeDisplayValue(axis)"
          @change="updateValue(axis, $event)"
          :placeholder="getPlaceholder()"
          class="w-full min-w-0 [appearance:textfield] bg-transparent text-xs text-sidebar-foreground outline-none [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
        />
      </div>
    </template>
  </div>
</template>
