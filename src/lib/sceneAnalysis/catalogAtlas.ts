import type { AnalysisSnapshot } from './types'
import { queryAnalysisCatalog } from './catalog'
import { invalidInput, readObject } from './validation'
import {
  assertImageTask,
  canvasImage,
  createAnalysisCanvas,
  type AnalysisImageTask,
  type AnalysisImageOutput,
} from './images'

const ATLAS_CELL_WIDTH = 240
const ATLAS_CELL_HEIGHT = 232
const DEFAULT_ATLAS_COLUMNS = 4

export interface CatalogAtlasEntry {
  readonly label: string
  readonly gameId: number
  readonly nameZh: string | null
  readonly nameEn: string | null
  readonly iconUrl: string | null
  readonly subtitle?: string | null
  readonly instanceCount?: number
}

function clipText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text
  let clipped = text
  while (clipped.length && ctx.measureText(`${clipped}…`).width > maxWidth)
    clipped = clipped.slice(0, -1)
  return `${clipped}…`
}

function readAtlasColumns(columns: unknown): number {
  const value = columns === undefined ? DEFAULT_ATLAS_COLUMNS : columns
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)
    invalidInput('Atlas columns must be a positive integer')
  return value as number
}

export function layoutAnalysisAtlas(snapshot: AnalysisSnapshot, parameters: unknown) {
  const input = readObject(parameters, ['gameIds', 'offset', 'limit', 'columns'])
  const requestedColumns = readAtlasColumns(input.columns)
  const { columns: _c, ...query } = input
  const page = queryAnalysisCatalog(snapshot, {
    ...query,
    limit: query.limit ?? Math.max(snapshot.furniture.length, 1),
  } as Parameters<typeof queryAnalysisCatalog>[1])
  if (!page.items.length) invalidInput('Atlas page is empty')
  const columns = Math.min(requestedColumns, page.items.length)
  const labels = page.items.map((item) => ({
    label: `F${snapshot.furniture.findIndex((f) => f.gameId === item.gameId) + 1}`,
    gameId: item.gameId,
    instanceCount: item.instanceCount,
    nameZh: item.nameZh,
    nameEn: item.nameEn,
  }))
  return {
    page,
    labels,
    columns,
    width: columns * ATLAS_CELL_WIDTH,
    height: Math.ceil(page.items.length / columns) * ATLAS_CELL_HEIGHT,
  }
}

/** 渲染任意家具条目列表的缩略图图册（供场景图册与全量目录图册共用）。 */
export async function renderCatalogAtlasEntries(
  entries: readonly CatalogAtlasEntry[],
  columnsInput: unknown,
  task: AnalysisImageTask,
  pageInfo?: { total: number; offset: number; nextOffset: number | null }
): Promise<AnalysisImageOutput> {
  assertImageTask(task)
  if (!entries.length) invalidInput('Atlas page is empty')
  const columns = Math.min(readAtlasColumns(columnsInput), entries.length)
  const width = columns * ATLAS_CELL_WIDTH
  const height = Math.ceil(entries.length / columns) * ATLAS_CELL_HEIGHT
  const { canvas, context: ctx } = createAnalysisCanvas(width, height)
  ctx.fillStyle = '#edf0f4'
  ctx.fillRect(0, 0, width, height)
  const missingGameIds: number[] = []
  // Sequential decoding bounds memory even when all source icons are large.
  for (const [index, entry] of entries.entries()) {
    assertImageTask(task)
    const x = (index % columns) * ATLAS_CELL_WIDTH
    const y = Math.floor(index / columns) * ATLAS_CELL_HEIGHT
    ctx.save()
    ctx.translate(x, y)
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(6, 6, 228, 220)
    let bitmap: ImageBitmap | null = null
    try {
      if (entry.iconUrl) {
        const response = await fetch(entry.iconUrl, { signal: task.signal })
        if (response.ok)
          bitmap = await createImageBitmap(await response.blob(), {
            resizeWidth: ATLAS_CELL_WIDTH,
            resizeQuality: 'high',
          })
      }
    } catch (error) {
      assertImageTask(task)
      // Missing/undecodable individual icons leave a labelled placeholder.
      if (!(error instanceof TypeError) && !(error instanceof DOMException)) throw error
    }
    try {
      assertImageTask(task)
      if (bitmap) {
        const scale = Math.min(204 / bitmap.width, 156 / bitmap.height)
        const w = bitmap.width * scale,
          h = bitmap.height * scale
        ctx.drawImage(bitmap, (240 - w) / 2, 14 + (156 - h) / 2, w, h)
      } else {
        missingGameIds.push(entry.gameId)
        ctx.fillStyle = '#788494'
        ctx.font = '14px sans-serif'
        ctx.textAlign = 'center'
        ctx.fillText('Image unavailable', 120, 92)
      }
    } finally {
      bitmap?.close()
    }
    ctx.textAlign = 'left'
    ctx.fillStyle = '#172333'
    ctx.font = 'bold 14px sans-serif'
    const labelText = clipText(ctx, entry.label, entry.subtitle ? 96 : 208)
    ctx.fillText(labelText, 16, 188)
    if (entry.subtitle) {
      const labelWidth = ctx.measureText(labelText).width
      ctx.textAlign = 'right'
      ctx.fillStyle = '#5c6b7c'
      ctx.font = '12px sans-serif'
      ctx.fillText(clipText(ctx, entry.subtitle, Math.max(0, 200 - labelWidth)), 224, 188)
    }
    ctx.textAlign = 'left'
    ctx.fillStyle = '#172333'
    ctx.font = '14px sans-serif'
    const name = entry.nameZh ?? entry.nameEn ?? 'Unknown furniture'
    ctx.fillText(clipText(ctx, name, 208), 16, 212)
    ctx.restore()
  }
  assertImageTask(task)
  const blob = await canvasImage(canvas)
  assertImageTask(task)
  return {
    blob,
    width,
    height,
    details: {
      total: pageInfo?.total ?? entries.length,
      offset: pageInfo?.offset ?? 0,
      nextOffset: pageInfo?.nextOffset ?? null,
      labels: entries.map((entry) => ({
        label: entry.label,
        gameId: entry.gameId,
        ...(entry.instanceCount !== undefined ? { instanceCount: entry.instanceCount } : {}),
        nameZh: entry.nameZh,
        nameEn: entry.nameEn,
      })),
      missingGameIds,
    },
  }
}

export async function renderAnalysisAtlas(
  snapshot: AnalysisSnapshot,
  parameters: unknown,
  task: AnalysisImageTask
): Promise<AnalysisImageOutput> {
  assertImageTask(task)
  const layout = layoutAnalysisAtlas(snapshot, parameters)
  const entries: CatalogAtlasEntry[] = layout.page.items.map((item, index) => ({
    label: layout.labels[index]!.label,
    gameId: item.gameId,
    instanceCount: item.instanceCount,
    subtitle: `×${item.instanceCount}`,
    nameZh: item.nameZh,
    nameEn: item.nameEn,
    iconUrl: item.iconUrl,
  }))
  return renderCatalogAtlasEntries(entries, layout.columns, task, {
    total: layout.page.total,
    offset: layout.page.offset,
    nextOffset: layout.page.nextOffset,
  })
}
