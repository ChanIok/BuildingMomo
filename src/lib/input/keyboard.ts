// 录入、全局命令和面板共用同一表示；保留键盘布局的字母，Shift+数字按数字键识别。
export function mainKey(event: KeyboardEvent): string {
  if (event.code === 'Space' || event.key === ' ') return 'Space'
  if (/^Digit\d$/.test(event.code)) return event.code.slice(-1)
  if (['Control', 'Alt', 'Shift', 'Meta'].includes(event.key)) return ''
  return event.key.length === 1 ? event.key.toUpperCase() : event.key
}

export function chord(event: KeyboardEvent) {
  return [
    (event.ctrlKey || event.metaKey) && 'Ctrl',
    event.shiftKey && 'Shift',
    event.altKey && 'Alt',
    mainKey(event),
  ]
    .filter(Boolean)
    .join('+')
}

export function isCommandKey(key: string) {
  return (
    /^(Ctrl\+)?(Shift\+)?(Alt\+)?([A-Z0-9]|F[1-9]|F1[0-2]|Tab|Delete)$/.test(key) &&
    !key.endsWith('F2') &&
    !key.endsWith('Shift+F10') &&
    !key.endsWith('Alt+F4') &&
    !key.endsWith('+Tab')
  )
}

export function browserShortcut(key: string) {
  return /^(Ctrl\+(Shift\+)?[ABDFHIJLNOPQRSTUWY]|F[13567]|F1[12])$/.test(key)
}
