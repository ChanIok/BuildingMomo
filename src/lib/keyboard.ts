export function hasTextSelection(): boolean {
  return (window.getSelection()?.toString().length ?? 0) > 0
}

export function editorInputBlocked(el: Element | null = document.activeElement): boolean {
  if (!el) return false
  return (
    el.tagName === 'INPUT' ||
    el.tagName === 'TEXTAREA' ||
    el.tagName === 'SELECT' ||
    el.hasAttribute('contenteditable') ||
    !!el.closest?.(
      '[contenteditable="true"], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]'
    )
  )
}
