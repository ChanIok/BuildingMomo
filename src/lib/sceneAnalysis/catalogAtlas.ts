import type { AnalysisSnapshot } from './types'
import { queryAnalysisCatalog } from './catalog'
import { invalidInput, readObject } from './validation'
import {
  assertImageTask,
  canvasImage,
  createAnalysisCanvas,
  type AnalysisImageTask,
  type AnalysisImageOutput,
  type ImageLayout,
} from './images'

export interface CatalogAtlasEntry {
  readonly label: string
  readonly gameId: number
  readonly nameZh: string | null
  readonly nameEn: string | null
  readonly iconUrl: string | null
  readonly subtitle?: string | null
  readonly instanceCount?: number
}

function readAtlasLayout(parameters: Record<string, unknown>): Required<ImageLayout> {
  const { columns = 4, cellWidth = 240, cellHeight = 232 } = parameters
  if (
    ![columns, cellWidth, cellHeight].every(
      (v) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
    )
  )
    invalidInput('Atlas layout dimensions must be positive integers')
  return { columns, cellWidth, cellHeight } as Required<ImageLayout>
}

export function layoutAnalysisAtlas(snapshot: AnalysisSnapshot, parameters: unknown) {
  const input = readObject(parameters, [
    'gameIds',
    'offset',
    'limit',
    'columns',
    'cellWidth',
    'cellHeight',
  ])
  const { columns, cellWidth, cellHeight } = readAtlasLayout(input)
  const { columns: _c, cellWidth: _w, cellHeight: _h, ...query } = input
  const layout = { columns, cellWidth, cellHeight }
  const page = queryAnalysisCatalog(snapshot, {
    ...query,
    limit: query.limit ?? Math.max(snapshot.furniture.length, 1),
  } as Parameters<typeof queryAnalysisCatalog>[1])
  if (!page.items.length) invalidInput('Atlas page is empty')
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
    ...layout,
    width: layout.columns * layout.cellWidth,
    height: Math.ceil(page.items.length / layout.columns) * layout.cellHeight,
  }
}

/** 渲染任意家具条目列表的缩略图图册（供场景图册与全量目录图册共用）。 */
export async function renderCatalogAtlasEntries(
  entries: readonly CatalogAtlasEntry[],
  layoutInput: unknown,
  task: AnalysisImageTask,
  pageInfo?: { total: number; offset: number; nextOffset: number | null }
): Promise<AnalysisImageOutput> {
  assertImageTask(task)
  if (!entries.length) invalidInput('Atlas page is empty')
  const { columns, cellWidth, cellHeight } = readAtlasLayout(
    readObject(layoutInput ?? {}, ['columns', 'cellWidth', 'cellHeight'])
  )
  const width = columns * cellWidth
  const height = Math.ceil(entries.length / columns) * cellHeight
  const { canvas, context: ctx } = createAnalysisCanvas(width, height)
  ctx.fillStyle = '#edf0f4'
  ctx.fillRect(0, 0, width, height)
  const missingGameIds: number[] = []
  // Sequential decoding bounds memory even when all source icons are large.
  for (const [index, entry] of entries.entries()) {
    assertImageTask(task)
    const x = (index % columns) * cellWidth
    const y = Math.floor(index / columns) * cellHeight
    ctx.save()
    ctx.translate(x, y)
    ctx.scale(cellWidth / 240, cellHeight / 232)
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(6, 6, 228, 220)
    let bitmap: ImageBitmap | null = null
    try {
      if (entry.iconUrl) {
        const response = await fetch(entry.iconUrl, { signal: task.signal })
        if (response.ok)
          bitmap = await createImageBitmap(await response.blob(), {
            resizeWidth: cellWidth,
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
        const scale = Math.min(164 / bitmap.width, 144 / bitmap.height)
        const w = bitmap.width * scale,
          h = bitmap.height * scale
        ctx.drawImage(bitmap, (240 - w) / 2, 18 + (144 - h) / 2, w, h)
      } else {
        missingGameIds.push(entry.gameId)
        ctx.fillStyle = '#788494'
        ctx.font = '14px sans-serif'
        ctx.textAlign = 'center'
        ctx.fillText('Image unavailable', 120, 94)
      }
    } finally {
      bitmap?.close()
    }
    ctx.textAlign = 'left'
    ctx.fillStyle = '#172333'
    ctx.font = 'bold 14px sans-serif'
    const header = entry.subtitle
      ? `${entry.label} · ${entry.gameId} · ${entry.subtitle}`
      : `${entry.label} · ${entry.gameId}`
    let clippedHeader = header
    while (
      clippedHeader.length &&
      ctx.measureText(clippedHeader + (clippedHeader === header ? '' : '…')).width > 208
    )
      clippedHeader = clippedHeader.slice(0, -1)
    ctx.fillText(clippedHeader + (clippedHeader === header ? '' : '…'), 16, 177)
    ctx.font = '14px sans-serif'
    const name = entry.nameZh ?? entry.nameEn ?? 'Unknown furniture'
    let clipped = name
    while (clipped.length && ctx.measureText(clipped + (clipped === name ? '' : '…')).width > 208)
      clipped = clipped.slice(0, -1)
    ctx.fillText(clipped + (clipped === name ? '' : '…'), 16, 203)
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
  return renderCatalogAtlasEntries(
    entries,
    { columns: layout.columns, cellWidth: layout.cellWidth, cellHeight: layout.cellHeight },
    task,
    {
      total: layout.page.total,
      offset: layout.page.offset,
      nextOffset: layout.page.nextOffset,
    }
  )
}
