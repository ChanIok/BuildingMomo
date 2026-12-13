import {
  choices,
  controlIds,
  defaults,
  editable,
  elevation,
  ids,
  isCommand,
  isElevation,
  movementKeys,
  type BindingId,
  type Bindings,
  type Overrides,
  type Section,
} from './bindings'
import { isCommandKey } from './keyboard'

function navigationKey(key: string) {
  // Shift 是加速键，不能同时执行命令。
  return key.replace(/^Shift\+/, '')
}

function accepts(id: BindingId, key: string) {
  if (!editable(id)) return key === defaults[id]
  if (isElevation(id)) return /^(Space|[A-Z0-9])$/.test(key) && !movementKeys.includes(key)
  if (isCommand(id))
    return !key || (isCommandKey(key) && !movementKeys.includes(navigationKey(key)))
  return choices(id).includes(key)
}

function overlaps(a: BindingId, b: BindingId, keys: Bindings) {
  const x = keys[a],
    y = keys[b]
  if (!x || !y || a === b) return false
  if (isCommand(a) || isCommand(b)) {
    if (isElevation(a)) return x === navigationKey(y)
    if (isElevation(b)) return y === navigationKey(x)
    return isCommand(a) && isCommand(b) && x === y
  }
  if (x !== y) return false
  if (isElevation(a) && isElevation(b)) return true
  // Alt+左键与单独 Alt 选择冲突，不影响 Shift+Alt 等组合。
  const selection = (id: BindingId) =>
    id.startsWith('selection.') || id === 'camera.enableAltLeftClick'
  if (selection(a) && selection(b)) return true
  // 关闭吸附与拖动复制可同时发生在平移中；等比缩放只发生在缩放中。
  return (
    (a === 'transform.disableSnap' && b === 'transform.duplicate') ||
    (b === 'transform.disableSnap' && a === 'transform.duplicate')
  )
}

function conflicts(keys: Bindings, id: BindingId) {
  return ids.filter((other) => overlaps(id, other, keys))
}

export function overrides(keys: Bindings): Overrides {
  return Object.fromEntries(
    ids.filter((id) => keys[id] !== defaults[id]).map((id) => [id, keys[id]])
  )
}

// 一次读完再校验，避免把合法交换的前半部分当成重复绑定。
export function readOverrides(raw: unknown): Overrides {
  if (!raw || typeof raw !== 'object') return {}
  const saved = raw as Record<string, unknown>
  const keys = { ...defaults }
  for (const id of ids) {
    let value = saved[id]
    const [section, field] = id.split('.')
    const legacy = saved[section!]
    if (value === undefined && legacy && typeof legacy === 'object' && !isCommand(id)) {
      value = (legacy as Record<string, unknown>)[field!]
      if (typeof value === 'boolean') value = value ? 'Alt' : ''
      if (id.startsWith('selection.') && typeof value === 'string') {
        value = choices(id).find((key) => (key || 'none').toLowerCase() === value)
      }
    }
    if (typeof value === 'string' && accepts(id, value)) keys[id] = value
  }
  // 损坏或过期的配置仅回退发生冲突的自定义项。
  let invalid
  do {
    invalid = ids.filter((id) => keys[id] !== defaults[id] && conflicts(keys, id).length)
    for (const id of invalid) keys[id] = defaults[id]
  } while (invalid.length)
  return overrides(keys)
}

export interface BindingChange {
  kind: 'apply' | 'swap' | 'release' | 'reset'
  affected: BindingId[]
  next: Bindings
}

export type Change = BindingChange | { kind: 'invalid' | 'occupied'; affected: BindingId[] }

// 只生成候选配置，确认前不改动持久化状态。
export function assign(current: Bindings, id: BindingId, key: string): Change {
  if (!editable(id) || !accepts(id, key)) return { kind: 'invalid', affected: [] }
  const next = { ...current, [id]: key }
  const affected = conflicts(next, id)
  if (!affected.length) return { kind: 'apply', next, affected }
  if (affected.some((other) => !editable(other))) return { kind: 'occupied', affected }

  const other = affected[0]!
  if (affected.length === 1 && current[id] && accepts(other, current[id])) {
    const swapped = { ...next, [other]: current[id] }
    if (!conflicts(swapped, other).length) return { kind: 'swap', next: swapped, affected }
  }
  if (affected.some((other) => !accepts(other, ''))) return { kind: 'occupied', affected }
  for (const target of affected) next[target] = ''
  return { kind: 'release', next, affected }
}

export function reset(current: Bindings, section: Section | 'all'): BindingChange {
  const next = { ...defaults }
  if (section === 'commands') {
    for (const id of controlIds) next[id] = current[id]
    // 恢复命令可能重新占用升降键。只回退冲突的轴及其连带冲突。
    for (const id of elevation) {
      if (conflicts(next, id).some(isCommand)) next[id] = defaults[id]
    }
    if (next['camera.up'] === next['camera.down']) {
      for (const id of elevation) next[id] = defaults[id]
    }
  } else if (section === 'controls') {
    for (const id of ids) {
      if (isCommand(id)) next[id] = current[id]
    }
    for (const id of elevation) {
      for (const other of conflicts(next, id)) next[other] = ''
    }
  }
  const affected = ids.filter(
    (id) =>
      next[id] !== current[id] &&
      (section === 'commands' ? !isCommand(id) : section === 'controls' && isCommand(id))
  )
  return { kind: 'reset', next, affected }
}
