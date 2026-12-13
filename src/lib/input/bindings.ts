// 命令和持续操作共享键位，但只有命令参与快捷键分发。空字符串表示明确解除绑定。
export const commands = {
  'tool.select': { key: 'V', group: 'tools' },
  'tool.lasso': { key: 'L', group: 'tools' },
  'tool.hand': { key: 'H', group: 'tools' },
  'tool.toggleTranslate': { key: 'G', group: 'tools' },
  'tool.toggleRotate': { key: 'R', group: 'tools' },
  'tool.toggleScale': { key: 'Shift+R', group: 'tools' },
  'tool.quickAlign': { key: 'T', group: 'tools' },
  'tool.replaceFurniture': { key: 'Ctrl+H', group: 'tools' },
  'edit.duplicate': { key: 'E', group: 'edit' },
  'edit.advancedPaste': { key: 'Ctrl+Shift+V', group: 'edit' },
  'edit.invertSelection': { key: 'Ctrl+Shift+I', group: 'edit' },
  'edit.selectSameType': { key: 'Ctrl+Shift+A', group: 'edit' },
  'selection.toggleAutoSelectGroup': { key: 'Shift+G', group: 'edit' },
  'edit.redo': { key: 'Ctrl+Y', group: 'edit' },
  'view.focusSelection': { key: 'F', group: 'view' },
  'view.toggleCameraMode': { key: 'Tab', group: 'view' },
  'view.toggleGizmoSpace': { key: 'X', group: 'view' },
  'view.setWorkingCoordinateFromSelection': { key: 'Z', group: 'view' },
  'view.resetWorkingCoordinate': { key: 'Shift+Z', group: 'view' },
  'tool.toggleFurnitureLibrary': { key: 'B', group: 'panels' },
  'tool.toggleDyePanel': { key: 'C', group: 'panels' },
  'tool.toggleGroupPanel': { key: 'O', group: 'panels' },
  'file.new': { key: 'Ctrl+N', group: 'fixed' },
  'file.startWatchMode': { key: 'Ctrl+O', group: 'fixed' },
  'file.reopenLastClosedScheme': { key: 'Ctrl+Shift+T', group: 'fixed' },
  'file.import': { key: 'Ctrl+Shift+O', group: 'fixed' },
  'file.export': { key: 'Ctrl+Shift+S', group: 'fixed' },
  'file.saveToGame': { key: 'Ctrl+S', group: 'fixed' },
  'sidebar.showSelection': { key: '1', group: 'fixed' },
  'sidebar.showTransform': { key: '2', group: 'fixed' },
  'sidebar.showEditorSettings': { key: '3', group: 'fixed' },
  'sidebar.showDisplaySettings': { key: '4', group: 'fixed' },
  'sidebar.showDesktopSettings': { key: '5', group: 'fixed' },
  'sidebar.showAI': { key: '6', group: 'fixed' },
  'edit.undo': { key: 'Ctrl+Z', group: 'fixed' },
  'edit.cut': { key: 'Ctrl+X', group: 'fixed' },
  'edit.copy': { key: 'Ctrl+C', group: 'fixed' },
  'edit.paste': { key: 'Ctrl+V', group: 'fixed' },
  'edit.delete': { key: 'Delete', group: 'fixed' },
  'edit.selectAll': { key: 'Ctrl+A', group: 'fixed' },
  'edit.deselectAll': { key: 'Escape', group: 'fixed' },
  'edit.group': { key: 'Ctrl+G', group: 'fixed' },
  'edit.ungroup': { key: 'Ctrl+Shift+G', group: 'fixed' },
  'help.openDocs': { key: 'F1', group: 'fixed' },
} as const

export const commandIds = Object.keys(commands) as ShortcutId[]
export type ShortcutId = keyof typeof commands

const controls = {
  'camera.up': 'Space',
  'camera.down': 'Q',
  'camera.orbitRotate': 'middle',
  'camera.flightLook': 'middle',
  'camera.enableAltLeftClick': '',
  'selection.add': 'Shift',
  'selection.subtract': 'Alt',
  'selection.intersect': 'Shift+Alt',
  'selection.toggleIndividual': 'Ctrl',
  'transform.duplicate': 'Alt',
  'transform.disableSnap': 'Ctrl',
  'transform.uniform': 'Shift',
}
export type ControlId = keyof typeof controls
export type BindingId = ShortcutId | ControlId
export type Bindings = Record<BindingId, string>
export type Overrides = Partial<Bindings>
export type Section = 'commands' | 'controls'
export const controlIds = Object.keys(controls) as ControlId[]
export const ids: BindingId[] = [...commandIds, ...controlIds]
export const defaults: Bindings = {
  ...(Object.fromEntries(commandIds.map((id) => [id, commands[id].key])) as Record<
    ShortcutId,
    string
  >),
  ...controls,
}

export function isCommand(id: string): id is ShortcutId {
  return Object.hasOwn(commands, id)
}

export function editable(id: BindingId) {
  return !isCommand(id) || commands[id].group !== 'fixed'
}

export const movement = { forward: 'W', left: 'A', backward: 'S', right: 'D' }
export const movementKeys = Object.values(movement)
export const elevation = ['camera.up', 'camera.down'] as const
export function isElevation(id: BindingId) {
  return id === 'camera.up' || id === 'camera.down'
}

const modifiers = ['Shift', 'Ctrl', 'Alt']
const combinations = ['Shift+Alt', 'Ctrl+Shift', 'Ctrl+Alt']
export function choices(id: BindingId): string[] {
  switch (id) {
    case 'camera.orbitRotate':
    case 'camera.flightLook':
      return ['middle', 'right']
    case 'camera.enableAltLeftClick':
      return ['', 'Alt']
    case 'selection.intersect':
      return [...combinations, '']
    case 'selection.toggleIndividual':
      return [...modifiers, ...combinations, '']
    case 'selection.add':
    case 'selection.subtract':
      return [...modifiers, '']
    default:
      return modifiers
  }
}
