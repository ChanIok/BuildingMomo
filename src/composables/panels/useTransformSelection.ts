import { getSelectedCollection, resolveSelectionReference } from '@/lib/scheme/selectionReference'
import { computed } from 'vue'
import { Vector3 } from 'three'
import { useEditorStore } from '@/stores/editorStore'
import { useUIStore } from '@/stores/uiStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useGameDataStore } from '@/stores/gameDataStore'
import { useEditorManipulation } from '@/composables/editor/useEditorManipulation'
import { useI18n } from '@/composables/app/useI18n'
import { convertRotationGlobalToWorking } from '@/lib/transform/coordinateTransform'
import { matrixTransform } from '@/lib/transform/matrixTransform'
import { getOBBFromMatrix, getOBBFromMatrixAndModelBox, type OBB } from '@/lib/geometry/collision'
import { buildDisplayWorldMatrixFromItem } from '@/lib/transform/scaleRenderCompensation'
import { getSlidePathWorldBox, isSlidePathItem } from '@/lib/geometry/slidePath'
import { getThreeModelManager } from '@/composables/renderer/useThreeModelManager'

/**
 * 选区信息接口
 */
export interface SelectionInfo {
  count: number
  center: { x: number; y: number; z: number }
  rotation: { x: number; y: number; z: number }
  scale: { x: number; y: number; z: number }
  bounds: {
    min: { x: number; y: number; z: number }
    max: { x: number; y: number; z: number }
  } | null
  bboxBounds: {
    min: { x: number; y: number; z: number }
    max: { x: number; y: number; z: number }
  } | null
  /** 原点家具 ID（完整集合需显式选择节点，或完整选中单组） */
  originItemId: string | null
  originCollectionName?: string
  partialCollection?: boolean
}

/**
 * 变换约束接口
 */
export interface TransformConstraints {
  scaleRange: [number, number]
  rotationAllowed: { x: boolean; y: boolean; z: boolean }
  isScaleLocked: boolean
}

/**
 * 数字格式化辅助函数
 */
export const fmt = (n: number) => Math.round(n * 100) / 100

/**
 * Transform 面板选区计算逻辑
 */
export function useTransformSelection() {
  const editorStore = useEditorStore()
  const uiStore = useUIStore()
  const settingsStore = useSettingsStore()
  const gameDataStore = useGameDataStore()
  const { t, locale } = useI18n()
  const { getSelectedItemsCenter } = useEditorManipulation()

  /**
   * 包围盒范围（按需计算：仅在范围模式为 bbox 或调用方读取 bboxBounds 时触发）
   */
  const bboxBounds = computed<SelectionInfo['bboxBounds']>(() => {
    const selected = editorStore.selectedItems
    if (selected.length === 0) return null

    const modelManager = getThreeModelManager()
    const currentMode = settingsStore.settings.threeDisplayMode
    const useWorking = uiStore.workingCoordinateSystem.enabled
    const unitScale = new Vector3(1, 1, 1)
    const cornerScratch = new Vector3()

    let minX = Infinity
    let minY = Infinity
    let minZ = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    let maxZ = -Infinity
    let hasPoint = false

    const includeWorldPoint = (worldPoint: Vector3) => {
      const dataPos = matrixTransform.worldPositionToData(worldPoint)
      const p = useWorking ? uiStore.dataToWorking(dataPos) : dataPos
      hasPoint = true
      if (p.x < minX) minX = p.x
      if (p.y < minY) minY = p.y
      if (p.z < minZ) minZ = p.z
      if (p.x > maxX) maxX = p.x
      if (p.y > maxY) maxY = p.y
      if (p.z > maxZ) maxZ = p.z
    }

    for (const item of selected) {
      if (isSlidePathItem(item)) {
        const box = getSlidePathWorldBox(item)
        if (box) {
          const { min, max } = box
          for (const x of [min.x, max.x]) {
            for (const y of [min.y, max.y]) {
              for (const z of [min.z, max.z]) {
                cornerScratch.set(x, y, z)
                includeWorldPoint(cornerScratch)
              }
            }
          }
        }
        continue
      }

      const {
        worldMatrix: matrix,
        useModelScale,
        modelBox,
      } = buildDisplayWorldMatrixFromItem(item, {
        currentMode,
        getFurnitureSize: (gameId) => gameDataStore.getFurnitureSize(gameId),
        getModelConfig: (gameId) => gameDataStore.getFurnitureModelConfig(gameId),
        getModelBoundingBox: (gameId) => modelManager.getModelBoundingBox(gameId),
      })

      let obb: OBB
      if (useModelScale && modelBox) {
        obb = getOBBFromMatrixAndModelBox(matrix, modelBox)
      } else {
        obb = getOBBFromMatrix(matrix, unitScale)
      }

      for (const corner of obb.getCorners()) {
        includeWorldPoint(corner)
      }
    }

    if (!hasPoint) return null
    return {
      min: { x: minX, y: minY, z: minZ },
      max: { x: maxX, y: maxY, z: maxZ },
    }
  })

  /**
   * 选区信息 computed
   */
  const selectionInfo = computed<SelectionInfo | null>(() => {
    const scheme = editorStore.activeScheme
    if (!scheme) return null
    const ids = scheme.selectedItemIds.value
    if (ids.size === 0) return null
    const selected = editorStore.selectedItems

    const reference = resolveSelectionReference(scheme, ids, editorStore.collectionIndices)
    const originItem = reference?.item ?? null
    const originItemId = originItem?.internalId ?? null

    // 位置中心点（用于绝对模式显示）
    // 优先级：集合/组合原点 > 选区轴点范围中心（与 Gizmo 保持一致，但不受定点旋转影响）
    let dataCenter: { x: number; y: number; z: number } | null = null

    // 优先级 1: 集合/组合原点
    if (originItem) {
      dataCenter = { x: originItem.x, y: originItem.y, z: originItem.z }
    }

    // 优先级 2: 几何中心
    if (!dataCenter) {
      dataCenter = getSelectedItemsCenter() || { x: 0, y: 0, z: 0 }
    }

    // 使用 uiStore 统一 API 转换：数据空间 -> 工作坐标系（用于 UI 显示）
    const center = uiStore.dataToWorking(dataCenter)

    // 使用 uiStore 的统一方法获取有效的坐标系旋转（视觉空间）
    const effectiveCoordRotation = uiStore.getEffectiveCoordinateRotation(ids, editorStore.itemsMap)

    // 旋转角度（用于绝对模式显示）
    let rotation = { x: 0, y: 0, z: 0 }

    // 确定旋转显示的来源物品：
    // 1) 单选：该物品
    // 2) 多选有原点：原点物品
    // 3) 多选无原点：使用第一个选中物品作为显示基准
    const rotationSourceItem = selected.length === 1 ? selected[0] : originItem || selected[0]

    if (rotationSourceItem) {
      rotation = matrixTransform.dataRotationToVisual({
        x: rotationSourceItem.rotation.x,
        y: rotationSourceItem.rotation.y,
        z: rotationSourceItem.rotation.z,
      })
      // 如果有有效的坐标系，将全局旋转转换为相对旋转（使用四元数精确转换）
      if (effectiveCoordRotation) {
        // 直接使用视觉空间的旋转值，与 Gizmo 一致
        rotation = convertRotationGlobalToWorking(rotation, effectiveCoordRotation)
      }
    }

    // 缩放（不受工作坐标系影响）
    let scale = { x: 1, y: 1, z: 1 }
    if (selected.length === 1) {
      const item = selected[0]
      if (item && item.extra.Scale) {
        scale = {
          x: item.extra.Scale.X,
          y: item.extra.Scale.Y,
          z: item.extra.Scale.Z,
        }
      }
    } else if (selected.length > 1) {
      // 多选时计算平均缩放
      let sumX = 0
      let sumY = 0
      let sumZ = 0
      for (const item of selected) {
        const s = item.extra.Scale
        sumX += s ? s.X : 1
        sumY += s ? s.Y : 1
        sumZ += s ? s.Z : 1
      }
      scale = {
        x: sumX / selected.length,
        y: sumY / selected.length,
        z: sumZ / selected.length,
      }
    }

    // 边界（最小/最大值）- 轴点范围
    let bounds = null
    if (selected.length > 0) {
      const useWorking = uiStore.workingCoordinateSystem.enabled
      let minX = Infinity
      let minY = Infinity
      let minZ = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      let maxZ = -Infinity
      for (const item of selected) {
        const p = useWorking ? uiStore.dataToWorking(item) : item
        if (p.x < minX) minX = p.x
        if (p.y < minY) minY = p.y
        if (p.z < minZ) minZ = p.z
        if (p.x > maxX) maxX = p.x
        if (p.y > maxY) maxY = p.y
        if (p.z > maxZ) maxZ = p.z
      }

      bounds = {
        min: { x: minX, y: minY, z: minZ },
        max: { x: maxX, y: maxY, z: maxZ },
      }
    }

    const partialCollection =
      getSelectedCollection(scheme, ids, editorStore.collectionIndices)?.complete === false
    const originCollectionName =
      reference?.kind === 'collection'
        ? scheme.collectionTree.value.nodes.find((node) => node.id === reference.id)?.name
        : undefined

    return {
      count: selected.length,
      center,
      rotation,
      scale,
      bounds,
      get bboxBounds() {
        return bboxBounds.value
      },
      originItemId,
      partialCollection,
      originCollectionName,
    }
  })

  /**
   * 获取当前选中物品的变换约束信息
   */
  const transformConstraints = computed<TransformConstraints | null>(() => {
    const selected = editorStore.selectedItems
    if (selected.length === 0) return null

    // 多选时取交集（最严格限制）；按 gameId 去重避免重复查询。
    let scaleMin = 0
    let scaleMax = Infinity
    let canRotateX = true
    let canRotateY = true
    const seenGameIds = new Set<number>()

    for (const item of selected) {
      if (seenGameIds.has(item.gameId)) continue
      seenGameIds.add(item.gameId)
      const furniture = gameDataStore.getFurniture(item.gameId)
      if (furniture) {
        const range = gameDataStore.getFurnitureScaleRange(item.gameId)!
        scaleMin = Math.max(scaleMin, range[0])
        scaleMax = Math.min(scaleMax, range[1])
        canRotateX &&= furniture.rotationAllowed.x
        canRotateY &&= furniture.rotationAllowed.y
      }
    }

    return {
      scaleRange: [scaleMin, scaleMax] as [number, number],
      rotationAllowed: { x: canRotateX, y: canRotateY, z: true },
      isScaleLocked: Math.fround(scaleMin) >= Math.fround(scaleMax),
    }
  })

  /**
   * 计算各个控制的可用性
   */
  const isRotationXAllowed = computed(() => {
    if (!settingsStore.settings.enableLimitDetection) return true
    return transformConstraints.value?.rotationAllowed.x ?? false
  })

  const isRotationYAllowed = computed(() => {
    if (!settingsStore.settings.enableLimitDetection) return true
    return transformConstraints.value?.rotationAllowed.y ?? false
  })

  const isScaleAllowed = computed(() => {
    if (!settingsStore.settings.enableLimitDetection) return true
    return !(transformConstraints.value?.isScaleLocked ?? false)
  })

  /**
   * 获取参照物名称
   */
  const alignReferenceItemName = computed(() => {
    const itemId = uiStore.alignReferenceItemId
    if (!itemId) return ''

    const item = editorStore.itemsMap.get(itemId)
    if (!item) return ''

    const furniture = gameDataStore.getFurniture(item.gameId)
    if (!furniture) return t('sidebar.itemDefaultName', { id: item.gameId })
    if (locale.value === 'zh') return furniture.name_cn
    return furniture.name_en || furniture.name_cn
  })

  return {
    selectionInfo,
    transformConstraints,
    isRotationXAllowed,
    isRotationYAllowed,
    isScaleAllowed,
    alignReferenceItemName,
    fmt,
  }
}
