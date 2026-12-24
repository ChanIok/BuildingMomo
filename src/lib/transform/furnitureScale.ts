interface ScaleFrame {
  directScale?: boolean
  root_offset: { x: number; y: number }
}

// The catalog is shared by all open schemes, including offscreen previews.
let frames: ReadonlyMap<number, ScaleFrame> = new Map()

export function setFurnitureScaleFrames(catalog: ReadonlyMap<number, ScaleFrame>) {
  frames = catalog
}

export function usesDirectScale(gameId: number) {
  return frames.get(gameId)?.directScale === true
}

export function getScalePivot(gameId: number) {
  const frame = frames.get(gameId)
  if (!frame || frame.directScale) return
  const pivot = frame.root_offset
  return pivot && (pivot.x || pivot.y) ? pivot : undefined
}
