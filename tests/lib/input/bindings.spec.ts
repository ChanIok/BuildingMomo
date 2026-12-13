import { expect, it } from 'vitest'
import { commandIds, controlIds, defaults, editable, type Bindings } from '@/lib/input/bindings'
import { assign, overrides, readOverrides, reset, type Change } from '@/lib/input/conflicts'
import { chord } from '@/lib/input/keyboard'

function result(change: Change): Bindings {
  if (!('next' in change)) throw Error(change.kind)
  const saved = overrides(change.next)
  expect(readOverrides(saved)).toEqual(saved)
  return change.next
}

it('uses canonical modifier order, preserves fixed bindings and forbids accelerated movement keys', () => {
  expect(commandIds.filter(editable)).toHaveLength(22)
  expect(controlIds).toHaveLength(12)
  expect(new Set(commandIds.map((id) => defaults[id])).size).toBe(commandIds.length)
  expect(chord({ key: 'Z', metaKey: true, shiftKey: true } as KeyboardEvent)).toBe('Ctrl+Shift+Z')
  expect(chord({ key: '!', code: 'Digit1', shiftKey: true } as KeyboardEvent)).toBe('Shift+1')
  for (const key of ['Shift+W', 'S', 'Space', 'F2', 'Ctrl', 'Escape']) {
    expect(assign(defaults, 'edit.redo', key).kind).toBe('invalid')
  }
  for (const key of ['Ctrl+S', 'Ctrl+Z', '1', 'Delete', 'Shift+Q']) {
    expect(assign(defaults, 'edit.redo', key).kind).toBe('occupied')
  }
  expect(assign(defaults, 'camera.up', '').kind).toBe('invalid')
  expect(assign(defaults, 'camera.up', 'Ctrl+E').kind).toBe('invalid')
  expect(assign(defaults, 'edit.undo', 'Y').kind).toBe('invalid')
})

it('migrates existing mouse, disabled selection and combined modifier preferences', () => {
  expect(
    readOverrides({
      camera: { orbitRotate: 'right', enableAltLeftClick: true },
      selection: {
        add: 'ctrl',
        subtract: 'none',
        intersect: 'shift+alt',
        toggleIndividual: 'shift',
      },
    })
  ).toEqual({
    'camera.orbitRotate': 'right',
    'camera.enableAltLeftClick': 'Alt',
    'selection.add': 'Ctrl',
    'selection.subtract': '',
    'selection.toggleIndividual': 'Shift',
  })
  expect(
    readOverrides({ 'tool.hand': 'G', 'camera.up': null, 'edit.redo': '', 'edit.undo': 'J' })
  ).toEqual({ 'edit.redo': '' })
})

it('commits swaps atomically, including a single-row reset that needs the old key back', () => {
  const change = assign(defaults, 'tool.toggleTranslate', 'R')
  expect(change.kind).toBe('swap')
  const swapped = result(change)
  expect(overrides(swapped)).toEqual({ 'tool.toggleRotate': 'G', 'tool.toggleTranslate': 'R' })
  expect(result(assign(swapped, 'tool.toggleTranslate', 'G'))).toEqual(defaults)
})

it('reports cross-section changes before resetting either section', () => {
  const change = assign(defaults, 'camera.up', 'E')
  expect(change).toMatchObject({ kind: 'release', affected: ['edit.duplicate'] })
  const moved = result(change)
  expect(moved['edit.duplicate']).toBe('')
  const resetCommands = reset(moved, 'commands')
  expect(resetCommands.affected).toEqual(['camera.up'])
  expect(result(resetCommands)).toEqual(defaults)

  const freed = result(assign(moved, 'camera.down', 'J'))
  const custom = result(assign(freed, 'tool.hand', 'Shift+Q'))
  const resetControls = reset(custom, 'controls')
  expect(resetControls.affected).toEqual(['tool.hand'])
  expect(result(resetControls)['tool.hand']).toBe('')
  expect(result(reset(custom, 'all'))).toEqual(defaults)
})

it('resolves conflicts only between simultaneous actions', () => {
  const alt = result(assign(defaults, 'camera.enableAltLeftClick', 'Alt'))
  expect(alt['selection.subtract']).toBe('')
  expect(alt['selection.intersect']).toBe('Shift+Alt')
  expect(alt['transform.duplicate']).toBe('Alt')
  expect(assign(alt, 'transform.uniform', 'Alt').kind).toBe('apply')
  expect(assign(alt, 'transform.disableSnap', 'Alt').kind).toBe('swap')
})
