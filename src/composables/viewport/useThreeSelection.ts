import { toast } from 'vue-sonner'
import { useI18n } from '@/composables/app/useI18n'
import { resolveSelectionReference } from '@/lib/scheme/selectionReference'
import { useEditorCollectionOrigins } from '@/composables/editor/useEditorCollectionOrigins'
import { ref, markRaw, watch, type Ref } from 'vue'
import { Raycaster, Vector2, type Camera } from 'three'
import {
  computeBounds,
  isPointInPolygon,
  type ScreenPoint,
  type ScreenRect,
} from '@/lib/geometry/screenGeometry'
import { useEditorStore } from '@/stores/editorStore'
import { useUIStore } from '@/stores/uiStore'
import { useEditorSelection } from '@/composables/editor/useEditorSelection'
import { useSelectionFilter } from '@/composables/editor/useSelectionFilter'
import { useEditorGroups } from '@/composables/editor/useEditorGroups'
import { useEditorSelectionAction } from './useEditorSelectionAction'
import { useEditorHistory } from '@/composables/editor/useEditorHistory'
import { useGameDataStore } from '@/stores/gameDataStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { reconcileSlidePathTempInfo } from '@/lib/geometry/slidePath'
import type { AppItem } from '@/types/editor'
import type { InteractionAdapter } from '@/composables/renderer/types'

type SelectionRect = ScreenRect

export function useThreeSelection(
  cameraRef: Ref<Camera | null>,
  interactionAdapter: Ref<InteractionAdapter>,
  transformDraggingRef?: Ref<boolean>
) {
  const raycaster = markRaw(new Raycaster())
  const pointerNdc = markRaw(new Vector2())
  const editorStore = useEditorStore()
  const uiStore = useUIStore()
  const gameDataStore = useGameDataStore()
  const settingsStore = useSettingsStore()
  const { t } = useI18n()
  const { recordTransaction } = useEditorHistory()
  const { isItemSelectable } = useSelectionFilter()

  const selectionRect = ref<SelectionRect | null>(null)
  const isSelecting = ref(false)
  const lassoPoints = ref<ScreenPoint[]>([])
  const mouseDownPos = ref<ScreenPoint | null>(null)

  watch(
    [() => editorStore.renderItemIds, () => editorStore.effectiveLockedGroupIds],
    () => {
      interactionAdapter.value.cancelPick()
      uiStore.setActiveSlidePathPoint(null)
      uiStore.setSidebarHoveredGameId(null)
      uiStore.setSelectingOrigin(null)
      uiStore.setSelectingPivotItem(false)
      uiStore.setSelectingAlignReference(false)
      uiStore.setSelectingQuickAlignTarget(false)
      uiStore.setSelectingReplaceTarget(false)
    },
    { flush: 'sync' }
  )

  const { deselectItems, updateSelection, intersectSelection, clearSelection, toggleItems } =
    useEditorSelection()

  const { setGroupOrigin } = useEditorGroups()
  const { setCollectionOrigin } = useEditorCollectionOrigins()

  watch(
    [
      () => editorStore.activeSchemeId,
      () => editorStore.activeScheme?.collectionTree.value,
      () => editorStore.activeScheme?.items.value,
    ],
    () => {
      const target = uiStore.selectingOriginTarget
      const scheme = editorStore.activeScheme
      if (
        target &&
        (!scheme ||
          target.schemeId !== scheme.id ||
          (target.kind === 'collection'
            ? !scheme.collectionTree.value.nodes.some((node) => node.id === target.id)
            : !editorStore.groupsMap.has(target.id)))
      )
        uiStore.setSelectingOrigin(null)
    },
    { flush: 'sync' }
  )

  const { activeAction: effectiveAction, forceIndividualSelection } = useEditorSelectionAction()

  function getRelativePosition(evt: any) {
    const rect = uiStore.editorContainerRect
    return {
      x: evt.clientX - rect.left,
      y: evt.clientY - rect.top,
      rect,
    }
  }

  function handlePointerDown(evt: any) {
    if (transformDraggingRef?.value) return
    if (evt.button !== 0) return

    const pos = getRelativePosition(evt)

    mouseDownPos.value = { x: pos.x, y: pos.y }
    selectionRect.value = null
    lassoPoints.value = []
    isSelecting.value = false
  }

  function handlePointerMove(evt: any) {
    if (transformDraggingRef?.value) return
    if (!mouseDownPos.value) return
    if (evt.buttons === 0) return

    const pos = getRelativePosition(evt)
    if (!pos) return

    const dx = pos.x - mouseDownPos.value.x
    const dy = pos.y - mouseDownPos.value.y
    const distance = Math.hypot(dx, dy)

    if (!isSelecting.value && distance >= 3) {
      isSelecting.value = true
    }

    if (!isSelecting.value) return

    if (editorStore.selectionMode === 'lasso') {
      const lastPoint = lassoPoints.value[lassoPoints.value.length - 1]
      if (!lastPoint) {
        lassoPoints.value.push({ x: pos.x, y: pos.y })
        return
      }

      if (Math.hypot(pos.x - lastPoint.x, pos.y - lastPoint.y) > 1) {
        lassoPoints.value.push({ x: pos.x, y: pos.y })
      }

      return
    }

    selectionRect.value = {
      x: Math.min(mouseDownPos.value.x, pos.x),
      y: Math.min(mouseDownPos.value.y, pos.y),
      width: Math.abs(dx),
      height: Math.abs(dy),
    }
  }

  function cancelSelectionSession() {
    mouseDownPos.value = null
    isSelecting.value = false
    selectionRect.value = null
    lassoPoints.value = []
  }

  function handlePointerUp(evt: any) {
    if (transformDraggingRef?.value) {
      cancelSelectionSession()
      return
    }

    const start = mouseDownPos.value
    const rectInfo = selectionRect.value
    const lasso = lassoPoints.value

    mouseDownPos.value = null

    if (!start) {
      cancelSelectionSession()
      return
    }

    const pos = getRelativePosition(evt)
    const dx = pos.x - start.x
    const dy = pos.y - start.y
    const distance = Math.hypot(dx, dy)

    // isSelecting 在 Move 时已经由 distance >= 3 触发，但 PointerUp
    // 可能在没有 Move 事件的情况下触发（例如极快的点击），
    // 此处再次检查 distance 作为兜底，确保微小移动不被当作框选提交。
    if (!isSelecting.value || distance < 3) {
      performClickSelection(evt)
    } else if (editorStore.selectionMode === 'lasso') {
      performLassoSelection(lasso)
    } else if (rectInfo) {
      performBoxSelection(rectInfo)
    }
    cancelSelectionSession()
  }

  function handleOriginClick(evt: any) {
    const camera = cameraRef.value
    if (!camera) return

    const pos = getRelativePosition(evt)
    if (!pos) return

    const { rect, x, y } = pos
    pointerNdc.x = (x / rect.width) * 2 - 1
    pointerNdc.y = -(y / rect.height) * 2 + 1
    raycaster.setFromCamera(pointerNdc, camera)

    const hit = interactionAdapter.value.pick(raycaster)

    if (!hit) {
      uiStore.setSelectingOrigin(null)
      return
    }

    const target = uiStore.selectingOriginTarget
    if (!target || target.schemeId !== editorStore.activeSchemeId) {
      uiStore.setSelectingOrigin(null)
      return
    }
    if (target.kind === 'collection') {
      if (setCollectionOrigin(target.id, hit.internalId)) uiStore.setSelectingOrigin(null)
      else toast.info(t('groups.invalidOrigin'))
    } else {
      const item = editorStore.itemsMap.get(hit.internalId)
      if (item?.groupId === target.id && editorStore.isItemEditable(hit.internalId)) {
        setGroupOrigin(target.id, hit.internalId)
        uiStore.setSelectingOrigin(null)
      } else toast.info(t('groups.invalidOrigin'))
    }
  }

  function handlePivotItemClick(evt: any) {
    const camera = cameraRef.value
    if (!camera) return

    const pos = getRelativePosition(evt)
    if (!pos) return

    const { rect, x, y } = pos
    pointerNdc.x = (x / rect.width) * 2 - 1
    pointerNdc.y = -(y / rect.height) * 2 + 1
    raycaster.setFromCamera(pointerNdc, camera)

    const hit = interactionAdapter.value.pick(raycaster)
    if (!hit) {
      uiStore.setSelectingPivotItem(false)
      return
    }

    const item = editorStore.itemsMap.get(hit.internalId)
    if (item) {
      uiStore.setSelectedPivotPosition({ x: item.x, y: item.y, z: item.z })
    }

    uiStore.setSelectingPivotItem(false)
  }

  function handleAlignReferenceClick(evt: any) {
    const camera = cameraRef.value
    if (!camera) return

    const pos = getRelativePosition(evt)
    if (!pos) return

    const { rect, x, y } = pos
    pointerNdc.x = (x / rect.width) * 2 - 1
    pointerNdc.y = -(y / rect.height) * 2 + 1
    raycaster.setFromCamera(pointerNdc, camera)

    const hit = interactionAdapter.value.pick(raycaster)
    if (hit) {
      uiStore.setAlignReferenceItem(hit.internalId)
    }

    uiStore.setSelectingAlignReference(false)
  }

  function getQuickAlignSourceAnchor(
    selectedIds: Set<string>
  ): { x: number; y: number; z: number } | null {
    const scheme = editorStore.activeScheme
    if (!scheme || selectedIds.size === 0) return null

    const origin = resolveSelectionReference(scheme, selectedIds)?.item
    if (origin) return { x: origin.x, y: origin.y, z: origin.z }

    let sumX = 0
    let sumY = 0
    let sumZ = 0
    let count = 0
    selectedIds.forEach((id) => {
      const item = editorStore.itemsMap.get(id)
      if (!item) return
      sumX += item.x
      sumY += item.y
      sumZ += item.z
      count += 1
    })

    if (count === 0) return null
    return { x: sumX / count, y: sumY / count, z: sumZ / count }
  }

  function handleQuickAlignClick(evt: any) {
    const camera = cameraRef.value
    const scheme = editorStore.activeScheme
    if (!camera || !scheme) return

    const pos = getRelativePosition(evt)
    if (!pos) return

    const { rect, x, y } = pos
    pointerNdc.x = (x / rect.width) * 2 - 1
    pointerNdc.y = -(y / rect.height) * 2 + 1
    raycaster.setFromCamera(pointerNdc, camera)

    const hit = interactionAdapter.value.pick(raycaster)
    if (!hit) {
      uiStore.setSelectingQuickAlignTarget(false)
      return
    }

    const target = editorStore.itemsMap.get(hit.internalId)
    if (!target) {
      uiStore.setSelectingQuickAlignTarget(false)
      return
    }

    const selectedIds = new Set(scheme.selectedItemIds.value)
    if (selectedIds.size === 0) {
      uiStore.setSelectingQuickAlignTarget(false)
      return
    }

    const sourceAnchor = getQuickAlignSourceAnchor(selectedIds)
    if (!sourceAnchor) {
      uiStore.setSelectingQuickAlignTarget(false)
      return
    }

    const delta = {
      x: target.x - sourceAnchor.x,
      y: target.y - sourceAnchor.y,
      z: target.z - sourceAnchor.z,
    }

    if (delta.x === 0 && delta.y === 0 && delta.z === 0) {
      uiStore.setSelectingQuickAlignTarget(false)
      return
    }

    const moveIds = new Set(selectedIds)
    recordTransaction('quickAlign.position', () => {
      scheme.items.value = scheme.items.value.map((item) => {
        if (!moveIds.has(item.internalId) || !editorStore.isItemEditable(item.internalId))
          return item
        return {
          ...item,
          x: item.x + delta.x,
          y: item.y + delta.y,
          z: item.z + delta.z,
        }
      })
      editorStore.triggerSceneUpdate()
    })

    uiStore.setSelectingQuickAlignTarget(false)
  }

  function replaceItemGameIdInPlace(
    item: AppItem,
    newGameId: number,
    newInstanceId: number
  ): AppItem {
    const newScale = { ...item.extra.Scale }
    const newRotation = { ...item.rotation }
    if (settingsStore.settings.enableLimitDetection) {
      const furniture = gameDataStore.getFurniture(newGameId)
      const scaleRange = gameDataStore.getFurnitureScaleRange(newGameId)
      if (scaleRange) {
        const [min, max] = scaleRange
        newScale.X = Math.max(min, Math.min(max, newScale.X))
        newScale.Y = Math.max(min, Math.min(max, newScale.Y))
        newScale.Z = Math.max(min, Math.min(max, newScale.Z))
      }
      if (furniture?.rotationAllowed) {
        if (!furniture.rotationAllowed.x) newRotation.x = 0
        if (!furniture.rotationAllowed.y) newRotation.y = 0
        if (!furniture.rotationAllowed.z) newRotation.z = 0
      }
    }
    const nextTempInfo = reconcileSlidePathTempInfo(item.gameId, newGameId, item.extra.TempInfo)
    return {
      ...item,
      gameId: newGameId,
      instanceId: newInstanceId,
      rotation: newRotation,
      extra: {
        ...item.extra,
        Scale: newScale,
        ColorMap: { '0': 0 },
        ...(nextTempInfo !== item.extra.TempInfo ? { TempInfo: nextTempInfo } : {}),
      },
    }
  }

  function handleReplaceTargetClick(evt: any) {
    const camera = cameraRef.value
    const scheme = editorStore.activeScheme
    if (!camera || !scheme) return

    const pos = getRelativePosition(evt)
    if (!pos) return

    const { rect, x, y } = pos
    pointerNdc.x = (x / rect.width) * 2 - 1
    pointerNdc.y = -(y / rect.height) * 2 + 1
    raycaster.setFromCamera(pointerNdc, camera)

    const hit = interactionAdapter.value.pick(raycaster)
    if (!hit) {
      uiStore.setSelectingReplaceTarget(false)
      return
    }

    const target = editorStore.itemsMap.get(hit.internalId)
    if (!target) {
      uiStore.setSelectingReplaceTarget(false)
      return
    }

    const replaceIds = new Set(scheme.selectedItemIds.value)
    if (replaceIds.size === 0) {
      uiStore.setSelectingReplaceTarget(false)
      return
    }

    const newGameId = target.gameId

    recordTransaction('replace.gameId', () => {
      let currentMaxInstanceId = scheme.maxInstanceId.value
      scheme.items.value = scheme.items.value.map((item) => {
        if (!replaceIds.has(item.internalId) || !editorStore.isItemEditable(item.internalId))
          return item
        currentMaxInstanceId++
        return replaceItemGameIdInPlace(item, newGameId, currentMaxInstanceId)
      })
      scheme.maxInstanceId.value = currentMaxInstanceId
      editorStore.triggerSceneUpdate()
    })

    uiStore.setSelectingReplaceTarget(false)
  }

  function performClickSelection(evt: any) {
    if (uiStore.isSelectingPivotItem) {
      handlePivotItemClick(evt)
      return
    }

    if (uiStore.isSelectingOrigin) {
      handleOriginClick(evt)
      return
    }

    if (uiStore.isSelectingAlignReference) {
      handleAlignReferenceClick(evt)
      return
    }

    if (uiStore.isSelectingReplaceTarget) {
      handleReplaceTargetClick(evt)
      return
    }

    if (uiStore.isSelectingQuickAlignTarget) {
      handleQuickAlignClick(evt)
      return
    }

    const camera = cameraRef.value
    if (!camera) return

    const pos = getRelativePosition(evt)
    if (!pos) return

    const { rect, x, y } = pos
    pointerNdc.x = (x / rect.width) * 2 - 1
    pointerNdc.y = -(y / rect.height) * 2 + 1
    raycaster.setFromCamera(pointerNdc, camera)

    // 只过滤原本的最近命中；被排除的前景物品仍然遮挡后方物品。
    const picked = interactionAdapter.value.pick(raycaster)
    const hit = picked && isItemSelectable(picked.internalId) ? picked : null

    if (hit?.kind === 'slide-path-point' && hit.pointIndex !== undefined) {
      updateSelection([hit.internalId], false, { skipGroupExpansion: true })
      uiStore.setActiveSlidePathPoint({
        itemId: hit.internalId,
        pointIndex: hit.pointIndex,
      })
      editorStore.gizmoMode = 'translate'
      return
    }

    uiStore.setActiveSlidePathPoint(null)
    applySelectionAction(hit ? [hit.internalId] : [], {
      clearOnEmptyNew: true,
      applyIntersectOnEmpty: false,
    })
  }

  function performBoxSelection(rect: SelectionRect) {
    const camera = cameraRef.value
    if (!camera) return

    uiStore.setActiveSlidePathPoint(null)

    const viewport = uiStore.editorContainerRect
    const selectedIds = new Set<string>()
    const right = rect.x + rect.width
    const bottom = rect.y + rect.height

    interactionAdapter.value.forEachRegionCenterCandidate(
      camera,
      viewport,
      ({ internalId, center }) => {
        if (center.x < rect.x || center.x > right || center.y < rect.y || center.y > bottom) return

        selectedIds.add(internalId)
      }
    )

    applySelectionAction([...selectedIds], {
      clearOnEmptyNew: true,
      applyIntersectOnEmpty: true,
    })
  }

  function performLassoSelection(points: ScreenPoint[]) {
    const camera = cameraRef.value
    if (!camera || points.length < 3) return

    uiStore.setActiveSlidePathPoint(null)

    const viewport = uiStore.editorContainerRect
    const selectedIds = new Set<string>()
    const lassoBounds = computeBounds(points)

    interactionAdapter.value.forEachRegionCenterCandidate(
      camera,
      viewport,
      ({ internalId, center }) => {
        if (
          center.x < lassoBounds.minX ||
          center.x > lassoBounds.maxX ||
          center.y < lassoBounds.minY ||
          center.y > lassoBounds.maxY
        ) {
          return
        }

        if (!isPointInPolygon(center, points)) return
        selectedIds.add(internalId)
      }
    )

    applySelectionAction([...selectedIds], {
      clearOnEmptyNew: true,
      applyIntersectOnEmpty: true,
    })
  }

  function applySelectionAction(
    selectedIds: string[],
    options: {
      clearOnEmptyNew: boolean
      applyIntersectOnEmpty: boolean
    }
  ) {
    const action = effectiveAction.value
    const selectionOptions = {
      skipGroupExpansion: forceIndividualSelection.value,
    }
    selectedIds = selectedIds.filter(isItemSelectable)

    if (selectedIds.length === 0) {
      if (action === 'new' && options.clearOnEmptyNew) {
        clearSelection()
      }

      if (!(action === 'intersect' && options.applyIntersectOnEmpty)) {
        return
      }
    }

    switch (action) {
      case 'add':
        updateSelection(selectedIds, true, selectionOptions)
        break
      case 'subtract':
        // 此处 selectedIds 已由上方的前置检查保证非空
        deselectItems(selectedIds, selectionOptions)
        break
      case 'intersect':
        intersectSelection(selectedIds, selectionOptions)
        break
      case 'toggle':
        toggleItems(selectedIds, selectionOptions)
        break
      case 'new':
      default:
        updateSelection(selectedIds, false, selectionOptions)
        break
    }
  }

  return {
    selectionRect,
    lassoPoints,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    performClickSelection,
    cancelSelectionSession,
  }
}
