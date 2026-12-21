export const DEFAULT_ITEM_COLOR = 0x94a3b8
export const SELECTED_ITEM_COLOR = 0x60a5fa
export const HOVER_ITEM_COLOR = 0xf59e0b
export const ALIGN_REFERENCE_ITEM_COLOR = 0xfacc15

const groupColorHexCache = new Map<number, number>()
const colorStringHexCache = new Map<string, number>()

/**
 * Compute and cache the numeric RGB hex for a group ID using the same
 * golden-angle HSL(hue, 70%, 60%) formula as `useEditorGroups.getGroupColor`.
 */
export function getGroupColorHex(groupId: number): number {
  if (groupId <= 0) return DEFAULT_ITEM_COLOR
  const cached = groupColorHexCache.get(groupId)
  if (cached !== undefined) return cached

  const hue = (groupId * 137.5) % 360
  const s = 0.7
  const l = 0.6
  const chroma = s * Math.min(l, 1 - l)
  const channel = (n: number) => {
    const k = (n + hue / 30) % 12
    return Math.round(255 * (l - chroma * Math.max(-1, Math.min(k - 3, Math.min(9 - k, 1)))))
  }

  const hex = (channel(0) << 16) | (channel(8) << 8) | channel(4)
  groupColorHexCache.set(groupId, hex)
  return hex
}

export function convertColorToHex(colorStr: string | undefined): number {
  if (!colorStr) return DEFAULT_ITEM_COLOR
  const cached = colorStringHexCache.get(colorStr)
  if (cached !== undefined) return cached

  const matches = colorStr.match(/\d+/g)
  if (!matches || matches.length < 3) return DEFAULT_ITEM_COLOR
  const r = parseInt(matches[0] ?? '148', 10)
  const g = parseInt(matches[1] ?? '163', 10)
  const b = parseInt(matches[2] ?? '184', 10)
  const hex = (r << 16) | (g << 8) | b
  colorStringHexCache.set(colorStr, hex)
  return hex
}
