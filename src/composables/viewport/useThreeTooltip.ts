import {
  computed,
  getCurrentScope,
  markRaw,
  onScopeDispose,
  ref,
  shallowRef,
  watch,
  type Ref,
} from 'vue'
import { Raycaster, Vector2, type Camera } from 'three'
import { useGameDataStore } from '@/stores/gameDataStore'
import { useEditorStore } from '@/stores/editorStore'
import { useUIStore } from '@/stores/uiStore'
import { useI18n } from '@/composables/app/useI18n'
import type { InteractionAdapter, RaycastHit } from '@/composables/renderer/types'
import { SLIDE_PATH_GAME_ID } from '@/lib/geometry/slidePath'
import { useSelectionFilter } from '@/composables/editor/useSelectionFilter'
import { beginPhase, endPhase, incrementCounter } from '@/lib/perf/renderProfiler'

export interface ThreeTooltipData {
  name: string
  icon: string
  position: { x: number; y: number } // 相对于 three 容器的屏幕坐标
  gameId: number
  instanceId: number
}

interface PendingRaycast {
  ndcX: number
  ndcY: number
  screenX: number
  screenY: number
}

export function useThreeTooltip(
  cameraRef: Ref<Camera | null>,
  containerRef: Ref<HTMLElement | null>,
  interactionAdapter: Ref<InteractionAdapter>,
  isEnabled: Ref<boolean>,
  isTransformDragging?: Ref<boolean>,
  setHoveredItemId?: (id: string | null, hit?: RaycastHit | null) => void,
  isCameraMoving?: Ref<boolean>
) {
  const raycaster = markRaw(new Raycaster())
  const pointerNdc = markRaw(new Vector2())
  const { t, locale } = useI18n()
  const editorStore = useEditorStore()
  const gameDataStore = useGameDataStore()
  const uiStore = useUIStore()
  const { isItemSelectable } = useSelectionFilter()
  const isReferencePicking = computed(
    () =>
      uiStore.isSelectingOrigin ||
      uiStore.isSelectingPivotItem ||
      uiStore.isSelectingAlignReference ||
      uiStore.isSelectingQuickAlignTarget ||
      uiStore.isSelectingReplaceTarget
  )

  const tooltipVisible = ref(false)
  const tooltipData = shallowRef<ThreeTooltipData | null>(null)
  const tooltipPosition = shallowRef<{ x: number; y: number }>({ x: 0, y: 0 })

  // 异步检测与每帧合并状态（避免 500–1000Hz 高回报率鼠标在一帧内重复执行多次射线检测）
  let isRaycasting = false
  let pendingRaycast: PendingRaycast | null = null
  let queuedMove: PendingRaycast | null = null
  let rafId: number | null = null
  let raycastRevision = 0
  let hasActiveHover = false
  let lastHoveredKey: string | null = null

  function cancelScheduledMove() {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId)
    }
    rafId = null
    queuedMove = null
  }

  watch([() => editorStore.selectionCategoryIds, isReferencePicking], hideTooltip, {
    flush: 'sync',
  })

  if (isCameraMoving) {
    watch(
      isCameraMoving,
      (moving) => {
        if (moving) hideTooltip()
      },
      { flush: 'sync' }
    )
  }

  function hideTooltip() {
    if (
      rafId === null &&
      queuedMove === null &&
      !isRaycasting &&
      pendingRaycast === null &&
      !tooltipVisible.value &&
      !tooltipData.value &&
      !hasActiveHover &&
      lastHoveredKey === null
    ) {
      return
    }
    raycastRevision++
    cancelScheduledMove()
    // 取消进行中的异步检测
    interactionAdapter.value.cancelPick()
    // 清空待处理请求
    pendingRaycast = null
    lastHoveredKey = null

    if (tooltipVisible.value || tooltipData.value) {
      tooltipVisible.value = false
      tooltipData.value = null
    }
    if (hasActiveHover && setHoveredItemId) {
      hasActiveHover = false
      setHoveredItemId(null, null)
    }
  }

  /**
   * 执行射线检测（核心逻辑）
   *
   * @param ndcX - NDC 坐标 X (-1 ~ 1)
   * @param ndcY - NDC 坐标 Y (-1 ~ 1)
   * @param screenX - 屏幕坐标 X（相对于容器）
   * @param screenY - 屏幕坐标 Y（相对于容器）
   */
  async function executeRaycast(ndcX: number, ndcY: number, screenX: number, screenY: number) {
    const camera = cameraRef.value

    if (!camera) {
      hideTooltip()
      return
    }

    isRaycasting = true
    const revision = raycastRevision
    pendingRaycast = null
    incrementCounter('hover.pick.executed')

    pointerNdc.x = ndcX
    pointerNdc.y = ndcY

    raycaster.setFromCamera(pointerNdc, camera)

    const pickStart = beginPhase('hover.pick')
    const hit = await interactionAdapter.value.pickAsync(raycaster)
    endPhase('hover.pick', pickStart)

    isRaycasting = false

    const pending = pendingRaycast as PendingRaycast | null
    if (pending !== null) {
      pendingRaycast = null
      scheduleMove(pending)
      return
    }

    // 类别或点选用途变化后，旧请求不能恢复已清除的 tooltip / hover。
    if (revision !== raycastRevision) return

    // 只判断最近命中，不穿透被过滤的物品；专用参考拾取不限制类别。
    if (!hit || (!isReferencePicking.value && !isItemSelectable(hit.internalId))) {
      hideTooltip()
      return
    }

    const updateStart = beginPhase('hover.stateUpdate')
    const nextKey = `${locale.value}:${hit.internalId}:${hit.kind ?? ''}:${hit.pointIndex ?? ''}`
    if (lastHoveredKey === nextKey && tooltipVisible.value && tooltipData.value) {
      tooltipData.value.position.x = screenX
      tooltipData.value.position.y = screenY
      if (tooltipPosition.value.x !== screenX || tooltipPosition.value.y !== screenY) {
        tooltipPosition.value = { x: screenX, y: screenY }
      }
      endPhase('hover.stateUpdate', updateStart)
      return
    }

    // 性能优化：使用 Map O(1) 查找替代数组 find O(N)
    const item = editorStore.itemsMap.get(hit.internalId)

    if (!item) {
      endPhase('hover.stateUpdate', updateStart)
      hideTooltip()
      return
    }

    const furnitureInfo = gameDataStore.getFurniture(item.gameId)

    let name = ''
    if (furnitureInfo) {
      name =
        locale.value === 'zh'
          ? furnitureInfo.name_cn
          : furnitureInfo.name_en || furnitureInfo.name_cn
    } else if (item.gameId === SLIDE_PATH_GAME_ID) {
      name = t('sidebar.slidePathName')
    } else {
      name = t('sidebar.itemDefaultName', { id: item.gameId })
    }

    tooltipData.value = {
      name,
      icon: furnitureInfo ? gameDataStore.getIconUrl(item.gameId) : '',
      position: { x: screenX, y: screenY },
      gameId: item.gameId,
      instanceId: item.instanceId,
    }
    tooltipPosition.value = { x: screenX, y: screenY }

    tooltipVisible.value = true
    lastHoveredKey = nextKey

    if (setHoveredItemId) {
      hasActiveHover = true
      setHoveredItemId(hit.internalId, hit)
    }
    endPhase('hover.stateUpdate', updateStart)
  }

  function flushQueuedMove() {
    rafId = null
    const next = queuedMove
    queuedMove = null
    if (!next) return

    // Publish GPU-composited tooltip position at most once per animation frame.
    if (
      tooltipVisible.value &&
      (tooltipPosition.value.x !== next.screenX || tooltipPosition.value.y !== next.screenY)
    ) {
      tooltipPosition.value = { x: next.screenX, y: next.screenY }
    }

    if (isRaycasting) {
      pendingRaycast = next
      return
    }

    void executeRaycast(next.ndcX, next.ndcY, next.screenX, next.screenY)
  }

  function scheduleMove(move: PendingRaycast) {
    if (typeof requestAnimationFrame !== 'function') {
      if (isRaycasting) {
        pendingRaycast = move
        return
      }
      void executeRaycast(move.ndcX, move.ndcY, move.screenX, move.screenY)
      return
    }

    queuedMove = move
    if (rafId === null) {
      rafId = requestAnimationFrame(flushQueuedMove)
    }
  }

  function handlePointerMove(evt: PointerEvent, isSelecting: boolean) {
    incrementCounter('pointer.move.events')
    const camera = cameraRef.value
    const container = containerRef.value

    if (!camera || !container) {
      hideTooltip()
      return
    }

    // 功能未启用或当前处于交互中（框选 / Gizmo / 任意按键按下）时隐藏 tooltip
    if (!isEnabled.value || isSelecting || isTransformDragging?.value || evt.buttons !== 0) {
      hideTooltip()
      return
    }

    // 相机旋转或飞行移动中跳过悬停射线检测，避免模型 BVH 同步拾取与描边重绘造成操作卡顿
    if (isCameraMoving?.value) {
      hideTooltip()
      return
    }

    // 性能优化：直接从 Store 获取缓存的 Rect，避免触发 Layout Thrashing
    const rect = uiStore.editorContainerRect
    const x = evt.clientX - rect.left
    const y = evt.clientY - rect.top

    // 1. 优先更新位置：如果 Tooltip 当前可见，保持跟随流畅且避免重建对象
    if (tooltipData.value) {
      tooltipData.value.position.x = x
      tooltipData.value.position.y = y
    }

    // 防御：指针不在容器内
    if (x < 0 || y < 0 || x > rect.width || y > rect.height) {
      hideTooltip()
      return
    }

    // 计算 NDC 坐标并合并到下一帧执行射线检测
    const ndcX = (x / rect.width) * 2 - 1
    const ndcY = -(y / rect.height) * 2 + 1
    scheduleMove({ ndcX, ndcY, screenX: x, screenY: y })
  }

  if (getCurrentScope()) {
    onScopeDispose(cancelScheduledMove)
  }

  return {
    tooltipVisible,
    tooltipData,
    tooltipPosition,
    handlePointerMove,
    hideTooltip,
  }
}
