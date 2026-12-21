import { ref } from 'vue'
import type { Color, InstancedMesh } from 'three'
import type { AppItem } from '@/types/editor'
import { useEditorStore } from '@/stores/editorStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useUIStore } from '@/stores/uiStore'
import { MODEL_FALLBACK_MESH_KEY } from '@/composables/renderer/modes/useModelMode'
import { scratchColor } from './scratchObjects'
import {
  ALIGN_REFERENCE_ITEM_COLOR,
  DEFAULT_ITEM_COLOR,
  getGroupColorHex,
  HOVER_ITEM_COLOR,
  SELECTED_ITEM_COLOR,
} from './interactionColors'

/**
 * Model 模式组色亮度归一化的亮度下限。
 * 防止高饱和组色被过度提亮，取值与 materialPipeline 的染色 boost 一致。
 */
const MODEL_GROUP_TINT_MIN_LUMINANCE = 0.4
const EMPTY_ID_SET: ReadonlySet<string> = new Set()

interface ColorContext {
  readonly mode: string
  readonly selectedItemIds: ReadonlySet<string>
  readonly alignReferenceItemId: string | null
  readonly modelGroupColorTint: boolean
  readonly sidebarHovered: ReadonlySet<string> | null
  readonly hoveredId: string | null
}

function markFullColorUpdate(mesh: InstancedMesh) {
  if (!mesh.instanceColor) return
  mesh.instanceColor.clearUpdateRanges()
  mesh.instanceColor.needsUpdate = true
}

function flushIncrementalColorUpdate(mesh: InstancedMesh, hadInstanceColor: boolean) {
  if (!mesh.instanceColor) return
  if (!hadInstanceColor || mesh.instanceColor.updateRanges.length >= Math.max(2, mesh.count >> 2)) {
    markFullColorUpdate(mesh)
    return
  }
  mesh.instanceColor.needsUpdate = true
}

/**
 * 实例颜色管理
 *
 * 负责根据状态（hover/选中/分组/参照物）计算和更新实例颜色
 */
export function useInstanceColor() {
  const editorStore = useEditorStore()
  const settingsStore = useSettingsStore()
  const uiStore = useUIStore()

  // 当前 hover 的物品（仅 3D 视图内部使用，不改变全局选中状态）
  const hoveredItemId = ref<string | null>(null)
  // 来自结构面板的 hover 集合（优先级高于画布单点 hover）
  const sidebarHoveredItemIds = ref<Set<string> | null>(null)
  // 被抑制 hover 的物品 ID（用于在选中瞬间暂时屏蔽 hover 效果，直到鼠标移出）
  const suppressedHoverId = ref<string | null>(null)

  function createColorContext(
    mode: string,
    overrides?: Partial<Pick<ColorContext, 'selectedItemIds' | 'sidebarHovered' | 'hoveredId'>>
  ): ColorContext {
    return {
      mode,
      selectedItemIds:
        overrides?.selectedItemIds ??
        editorStore.activeScheme?.selectedItemIds.value ??
        EMPTY_ID_SET,
      alignReferenceItemId: uiStore.alignReferenceItemId,
      modelGroupColorTint: settingsStore.settings.modelGroupColorTint,
      sidebarHovered:
        overrides && 'sidebarHovered' in overrides
          ? (overrides.sidebarHovered ?? null)
          : sidebarHoveredItemIds.value,
      hoveredId:
        overrides && 'hoveredId' in overrides ? (overrides.hoveredId ?? null) : hoveredItemId.value,
    }
  }

  function resolveHexFromContext(item: AppItem, ctx: ColorContext): number {
    // Model 模式特殊处理：默认只有参照物需要颜色叠加，其余状态保持白色（由描边系统处理）
    if (ctx.mode === 'model') {
      // 参照物高亮（始终需要颜色叠加）
      if (ctx.alignReferenceItemId === item.internalId) {
        return ALIGN_REFERENCE_ITEM_COLOR
      }
      // 组合配色开关打开时，同组家具叠加组色（hover/选中仍由描边表达，不占用颜色）
      if (ctx.modelGroupColorTint && item.groupId > 0) {
        return getGroupColorHex(item.groupId)
      }
      // 其他状态都返回白色，不影响纹理原色
      return 0xffffff
    }

    // 以下是 Box/Icon/SimpleBox 模式的原有逻辑
    const isHovered =
      ctx.sidebarHovered && ctx.sidebarHovered.size > 0
        ? ctx.sidebarHovered.has(item.internalId)
        : ctx.hoveredId === item.internalId
    if (isHovered) return HOVER_ITEM_COLOR
    if (ctx.alignReferenceItemId === item.internalId) return ALIGN_REFERENCE_ITEM_COLOR
    if (ctx.selectedItemIds.has(item.internalId)) return SELECTED_ITEM_COLOR
    if (item.groupId > 0) return getGroupColorHex(item.groupId)

    return DEFAULT_ITEM_COLOR
  }

  function getItemColor(item: AppItem, mode?: string): number {
    return resolveHexFromContext(item, createColorContext(mode ?? ''))
  }

  /**
   * 计算实例颜色并写入共享 scratchColor。
   *
   * Model 模式下 instanceColor 会被 three 内建管线乘进贴图，直接乘组色会让模型明显发暗，
   * 因此按亮度归一化后再写（与 materialPipeline 的染色 boost 同款），保留贴图明暗层次。
   * fallback 方块使用 box 材质（组色即面色），保持原始组色不做归一化。
   */
  function resolveItemColor(item: AppItem, ctx: ColorContext, isFallbackBox: boolean): Color {
    scratchColor.setHex(resolveHexFromContext(item, ctx))

    if (
      ctx.mode === 'model' &&
      !isFallbackBox &&
      ctx.modelGroupColorTint &&
      item.groupId > 0 &&
      ctx.alignReferenceItemId !== item.internalId
    ) {
      const luminance = 0.299 * scratchColor.r + 0.587 * scratchColor.g + 0.114 * scratchColor.b
      scratchColor.multiplyScalar(1 / Math.max(luminance, MODEL_GROUP_TINT_MIN_LUMINANCE))
    }

    return scratchColor
  }

  function resolveSingleModeMesh(
    mode: string,
    meshTarget: InstancedMesh | null,
    iconMeshTarget: InstancedMesh | null,
    simpleBoxMeshTarget: InstancedMesh | null
  ): InstancedMesh | null {
    switch (mode) {
      case 'box':
        return meshTarget
      case 'icon':
        return iconMeshTarget
      case 'simple-box':
        return simpleBoxMeshTarget
      default:
        return null
    }
  }

  /**
   * 更新所有实例颜色（用于选中状态变化或 hover 变化时的刷新）
   */
  function updateInstancesColor(
    mode: string,
    meshTarget: InstancedMesh | null,
    iconMeshTarget: InstancedMesh | null,
    simpleBoxMeshTarget: InstancedMesh | null,
    indexToIdMap: Map<number, string>,
    // Model 模式额外参数
    modelMeshMap?: Map<string, InstancedMesh>,
    modelInternalIdToMeshInfo?: Map<string, { meshKey: string; localIndex: number }>,
    modelFallbackMesh?: InstancedMesh | null
  ) {
    if (!indexToIdMap || indexToIdMap.size === 0) return
    const itemById = editorStore.itemsMap
    const ctx = createColorContext(mode)

    // Model 模式下 '-1' 对应 fallbackMesh（无模型配置的物品渲染为方块）
    const resolveModelMesh = (meshKey: string): InstancedMesh | null | undefined =>
      meshKey === MODEL_FALLBACK_MESH_KEY ? modelFallbackMesh : modelMeshMap?.get(meshKey)

    const targetMesh = resolveSingleModeMesh(mode, meshTarget, iconMeshTarget, simpleBoxMeshTarget)
    if (targetMesh) {
      for (const [index, id] of indexToIdMap.entries()) {
        const item = itemById.get(id)
        if (!item) continue
        targetMesh.setColorAt(index, resolveItemColor(item, ctx, false))
      }
      markFullColorUpdate(targetMesh)
    } else if (mode === 'model' && modelMeshMap && modelInternalIdToMeshInfo) {
      // Model 模式：遍历所有物品，更新对应的 mesh 实例颜色
      const touched = new Set<InstancedMesh>()
      for (const [, id] of indexToIdMap.entries()) {
        const item = itemById.get(id)
        if (!item) continue

        const meshInfo = modelInternalIdToMeshInfo.get(id)
        if (!meshInfo) continue

        const mesh = resolveModelMesh(meshInfo.meshKey)
        if (!mesh) continue

        const isFallbackBox = meshInfo.meshKey === MODEL_FALLBACK_MESH_KEY
        mesh.setColorAt(meshInfo.localIndex, resolveItemColor(item, ctx, isFallbackBox))
        touched.add(mesh)
      }
      for (const mesh of touched) markFullColorUpdate(mesh)
    }
  }

  /**
   * 增量更新一组物品的实例颜色（用于 box/icon/simple-box 的小范围选区变化）
   */
  function updateInstancesColorByIds(
    ids: Iterable<string>,
    mode: string,
    meshTarget: InstancedMesh | null,
    iconMeshTarget: InstancedMesh | null,
    simpleBoxMeshTarget: InstancedMesh | null,
    idToIndexMap: Map<string, number>
  ) {
    const targetMesh = resolveSingleModeMesh(mode, meshTarget, iconMeshTarget, simpleBoxMeshTarget)
    if (!targetMesh) return

    const itemById = editorStore.itemsMap
    const ctx = createColorContext(mode)
    const hadInstanceColor = targetMesh.instanceColor !== null
    let updated = false

    for (const id of ids) {
      const index = idToIndexMap.get(id)
      if (index === undefined) continue
      const item = itemById.get(id)
      if (!item) continue

      targetMesh.setColorAt(index, resolveItemColor(item, ctx, false))
      if (hadInstanceColor && targetMesh.instanceColor) {
        targetMesh.instanceColor.addUpdateRange(index * 3, 3)
      }
      updated = true
    }

    if (updated) {
      flushIncrementalColorUpdate(targetMesh, hadInstanceColor)
    }
  }

  function updateModelItems(
    items: readonly AppItem[],
    meshes: Map<string, InstancedMesh>,
    indices: Map<string, { meshKey: string; localIndex: number }>,
    fallback: InstancedMesh | null
  ) {
    const ctx = createColorContext('model', {
      selectedItemIds: EMPTY_ID_SET,
      sidebarHovered: null,
      hoveredId: null,
    })
    const changed = new Set<InstancedMesh>()
    for (const item of items) {
      const info = indices.get(item.internalId)
      if (!info) continue
      const isFallback = info.meshKey === MODEL_FALLBACK_MESH_KEY
      const mesh = isFallback ? fallback : meshes.get(info.meshKey)
      if (!mesh) continue
      const color = resolveItemColor(item, ctx, isFallback)
      const instanceColor = mesh.instanceColor
      if (instanceColor) {
        const off = info.localIndex * 3
        const arr = instanceColor.array
        if (
          Math.abs(arr[off]! - color.r) <= 1e-6 &&
          Math.abs(arr[off + 1]! - color.g) <= 1e-6 &&
          Math.abs(arr[off + 2]! - color.b) <= 1e-6
        ) {
          continue
        }
      }
      mesh.setColorAt(info.localIndex, color)
      mesh.instanceColor!.addUpdateRange(info.localIndex * 3, 3)
      changed.add(mesh)
    }
    for (const mesh of changed) mesh.instanceColor!.needsUpdate = true
  }

  /**
   * 局部更新单个物品的颜色（用于 hover 状态变化）
   */
  function updateInstanceColorById(
    id: string,
    mode: string,
    meshTarget: InstancedMesh | null,
    iconMeshTarget: InstancedMesh | null,
    simpleBoxMeshTarget: InstancedMesh | null,
    idToIndexMap: Map<string, number>,
    // Model 模式额外参数
    modelMeshMap?: Map<string, InstancedMesh>,
    modelInternalIdToMeshInfo?: Map<string, { meshKey: string; localIndex: number }>,
    modelFallbackMesh?: InstancedMesh | null
  ) {
    const item = editorStore.itemsMap.get(id)
    if (!item) return

    const ctx = createColorContext(mode)
    const targetMesh = resolveSingleModeMesh(mode, meshTarget, iconMeshTarget, simpleBoxMeshTarget)
    if (targetMesh) {
      const index = idToIndexMap.get(id)
      if (index === undefined) return
      const hadInstanceColor = targetMesh.instanceColor !== null
      targetMesh.setColorAt(index, resolveItemColor(item, ctx, false))
      if (hadInstanceColor && targetMesh.instanceColor) {
        targetMesh.instanceColor.addUpdateRange(index * 3, 3)
      }
      flushIncrementalColorUpdate(targetMesh, hadInstanceColor)
    } else if (mode === 'model' && modelMeshMap && modelInternalIdToMeshInfo) {
      // Model 模式：通过 internalId 找到对应的 mesh 和 localIndex
      const meshInfo = modelInternalIdToMeshInfo.get(id)
      if (!meshInfo) return

      const isFallbackBox = meshInfo.meshKey === MODEL_FALLBACK_MESH_KEY
      const mesh = isFallbackBox ? modelFallbackMesh : modelMeshMap.get(meshInfo.meshKey)
      if (!mesh) return

      const hadInstanceColor = mesh.instanceColor !== null
      mesh.setColorAt(meshInfo.localIndex, resolveItemColor(item, ctx, isFallbackBox))
      if (hadInstanceColor && mesh.instanceColor) {
        mesh.instanceColor.addUpdateRange(meshInfo.localIndex * 3, 3)
      }
      flushIncrementalColorUpdate(mesh, hadInstanceColor)
    }
  }

  /**
   * 设置 hover 物品并局部刷新对应实例颜色
   */
  function setHoveredItemId(
    id: string | null,
    mode: string,
    meshTarget: InstancedMesh | null,
    iconMeshTarget: InstancedMesh | null,
    simpleBoxMeshTarget: InstancedMesh | null,
    idToIndexMap: Map<string, number>,
    // Model 模式额外参数
    modelMeshMap?: Map<string, InstancedMesh>,
    modelInternalIdToMeshInfo?: Map<string, { meshKey: string; localIndex: number }>,
    modelFallbackMesh?: InstancedMesh | null
  ) {
    // 如果当前有被抑制的 hover ID，且传入的 ID 依然是它，则忽略（保持选中状态的颜色）
    if (suppressedHoverId.value && id === suppressedHoverId.value) {
      return
    }

    // 如果鼠标移到了其他物体或空处，解除抑制
    if (suppressedHoverId.value && id !== suppressedHoverId.value) {
      suppressedHoverId.value = null
    }

    const prevId = hoveredItemId.value
    hoveredItemId.value = id

    // 先恢复上一个 hover 的颜色，再应用新的 hover 颜色
    if (prevId && prevId !== id) {
      updateInstanceColorById(
        prevId,
        mode,
        meshTarget,
        iconMeshTarget,
        simpleBoxMeshTarget,
        idToIndexMap,
        modelMeshMap,
        modelInternalIdToMeshInfo,
        modelFallbackMesh
      )
    }

    if (id) {
      updateInstanceColorById(
        id,
        mode,
        meshTarget,
        iconMeshTarget,
        simpleBoxMeshTarget,
        idToIndexMap,
        modelMeshMap,
        modelInternalIdToMeshInfo,
        modelFallbackMesh
      )
    }
  }

  function setSidebarHoveredItemIds(ids: Set<string> | null) {
    if (!ids || ids.size === 0) {
      sidebarHoveredItemIds.value = null
      return
    }
    sidebarHoveredItemIds.value = new Set(ids)
  }

  return {
    hoveredItemId,
    sidebarHoveredItemIds,
    suppressedHoverId,
    getItemColor,
    updateInstancesColor,
    updateInstancesColorByIds,
    updateModelItems,
    updateInstanceColorById,
    setHoveredItemId,
    setSidebarHoveredItemIds,
  }
}
