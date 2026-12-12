import { onBeforeUnmount, shallowRef, type Ref } from 'vue'
import { useEventListener } from '@vueuse/core'
import { useCommandStore } from '@/stores/commandStore'
import type { ArchiveEntry, ArchiveGroup } from '@/types/archive'

type Row = ArchiveGroup | ArchiveEntry
type Drop = { kind: 'entry' | 'group'; id: string; position: 'before' | 'after' | 'inside' }

export function useArchiveDrag(
  panel: Ref<HTMLElement | undefined>,
  ghost: Ref<HTMLElement | undefined>,
  searching: Ref<boolean>
) {
  const { fileOps } = useCommandStore()
  const dragging = shallowRef<Row | null>(null)
  const target = shallowRef<Drop | null>(null)
  let press: { item: Row; pointer: number; x: number; y: number } | null = null
  let frame = 0
  let suppressClick = false

  function rowAttrs(item: Row) {
    const kind = 'groupId' in item ? 'entry' : 'group'
    const drop = target.value
    return {
      'data-archive-row': kind,
      'data-id': item.id,
      'data-drop': drop?.kind === kind && drop.id === item.id ? drop.position : undefined,
      'data-dragging': dragging.value === item ? '' : undefined,
    }
  }

  function start(event: PointerEvent, item: Row) {
    if (!event.isPrimary || event.button !== 0) return
    const button = event.currentTarget as HTMLElement
    button.setPointerCapture(event.pointerId)
    press = { item, pointer: event.pointerId, x: event.clientX, y: event.clientY }
  }

  function autoScroll(viewport: HTMLElement, x: number, y: number) {
    const bounds = viewport.getBoundingClientRect()
    const edge = Math.min(36, bounds.height / 3)
    const delta = Math.max(0, y - bounds.bottom + edge) - Math.max(0, bounds.top + edge - y)
    if (!delta) return
    frame = requestAnimationFrame(() => {
      const before = viewport.scrollTop
      viewport.scrollTop += Math.sign(delta) * Math.ceil(Math.abs(delta) / 3)
      // 指针静止时，滚动后的落点也要随内容重新计算。
      if (viewport.scrollTop !== before) update(x, y)
    })
  }

  function hitTest(x: number, y: number, scroll: boolean): Drop | null {
    const item = dragging.value
    const hit = document.elementFromPoint(x, y)
    if (!item || !hit || !panel.value?.contains(hit)) return null
    const viewport = hit.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')
    const kind = viewport?.closest<HTMLElement>('[data-archive-list]')?.dataset.archiveList
    if (!viewport || (kind !== 'entry' && kind !== 'group')) return null
    const crossGroup = kind === 'group' && 'groupId' in item
    if (kind === 'entry' && (!('groupId' in item) || searching.value)) return null

    if (scroll) autoScroll(viewport, x, y)

    let row = hit.closest<HTMLElement>('[data-archive-row]')
    // 同列表允许放到末尾留白，跨组则必须命中具体的分组。
    if (!row && !crossGroup) {
      const rows = viewport.querySelectorAll<HTMLElement>('[data-archive-row]')
      const last = rows[rows.length - 1]
      if (last && y >= last.getBoundingClientRect().bottom) row = last
      else if (rows[0] && y <= rows[0].getBoundingClientRect().top) row = rows[0]
    }
    const id = row?.dataset.id
    if (!id || !row) return null
    if (crossGroup) return id === item.groupId ? null : { kind, id, position: 'inside' }
    if (id === item.id) return null
    const rect = row.getBoundingClientRect()
    const position = y < rect.top + rect.height / 2 ? 'before' : 'after'
    return { kind, id, position }
  }

  function update(x: number, y: number) {
    cancelAnimationFrame(frame)
    const next = hitTest(x, y, true)
    const current = target.value
    if (
      next?.kind !== current?.kind ||
      next?.id !== current?.id ||
      next?.position !== current?.position
    ) {
      target.value = next
    }
    if (ghost.value) {
      const left = `min(${x + 12}px, 100vw - 100% - 8px)`
      const top = `min(${y + 12}px, 100vh - 100% - 8px)`
      ghost.value.style.transform = `translate3d(${left}, ${top}, 0)`
    }
  }

  function move(event: PointerEvent) {
    if (press?.pointer !== event.pointerId) return
    if (!dragging.value) {
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) <= 5) return
      dragging.value = press.item
      suppressClick = true
    }
    update(event.clientX, event.clientY)
  }

  function cancel() {
    cancelAnimationFrame(frame)
    press = null
    dragging.value = null
    target.value = null
  }

  function end(event: PointerEvent) {
    if (press?.pointer !== event.pointerId) return
    const item = dragging.value
    const drop = item && hitTest(event.clientX, event.clientY, false)
    cancel()
    if (!item || !drop) return
    if (drop.position === 'inside') {
      return fileOps.moveArchiveEntryToGroup(item.id, drop.id)
    }
    const anchor = { id: drop.id, position: drop.position } as const
    return 'groupId' in item
      ? fileOps.moveArchiveEntry(item.id, anchor)
      : fileOps.moveArchiveGroup(item.id, anchor)
  }

  // 捕获指针后，浏览器仍会把松手后的 click 派发给源按钮（包括按 Esc 取消时）。
  function onClick(event: MouseEvent) {
    if (!suppressClick || !event.detail) return
    event.preventDefault()
    event.stopPropagation()
  }

  useEventListener(window, 'blur', cancel)
  onBeforeUnmount(cancel)
  return {
    dragging,
    rowAttrs,
    start,
    cancel,
    listeners: {
      pointerdownCapture: () => {
        suppressClick = false
      },
      pointermove: move,
      pointerup: end,
      pointercancel: cancel,
      lostpointercapture: cancel,
      clickCapture: onClick,
    },
  }
}
