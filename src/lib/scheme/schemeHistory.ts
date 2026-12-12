import { readCollectionTree, type CollectionTree } from './collectionTree'
import type { AppItem, SchemeSource, ThreeViewState } from '@/types/editor'
import { SCHEME_HISTORY_VERSION } from '@/types/schemeHistory'
import type { SchemeHistoryFile, SchemeHistorySlot } from '@/types/schemeHistory'

/** 文件名主干长度上限，为完整路径留出余量 */
const MAX_FILE_NAME_STEM_LENGTH = 64

/**
 * 方案 id → 轮换文件共用的基础文件名。
 * 方案 id 目前都是 uuid，转义只是保险：万一将来 id 形态变了（例如引入了带分隔符的
 * 外部标识），也不会写出 Windows 非法文件名。
 */
export function schemeHistoryFileName(schemeId: string): string {
  const stem = schemeId
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '')
    .slice(0, MAX_FILE_NAME_STEM_LENGTH)

  return `${stem.length > 0 ? stem : 'scheme'}.json`
}

const ROTATION_INTERVAL_MS = 30 * 60 * 1000
const SLOT_SUFFIX = /~([1-3])\.json$/

/** ~ 不会出现在转义后的方案 id 中；原有的 .json 文件直接作为第一个槽位。 */
export function historyBaseName(fileName: string): string {
  return fileName.replace(SLOT_SUFFIX, '.json')
}

export function nextHistorySlot(
  schemeId: string,
  latest: SchemeHistorySlot | undefined,
  now: number,
  edited: boolean
) {
  const base = schemeHistoryFileName(schemeId)
  if (!latest) return { fileName: base, slotStartedAt: now }
  if (!edited || now - latest.slotStartedAt < ROTATION_INTERVAL_MS) {
    return { fileName: latest.fileName, slotStartedAt: latest.slotStartedAt }
  }
  const index = Number(latest.fileName.match(SLOT_SUFFIX)?.[1] ?? 0)
  const fileName = index === 3 ? base : base.replace(/\.json$/, `~${index + 1}.json`)
  return { fileName, slotStartedAt: now }
}

export interface SchemeHistorySnapshotInput {
  schemeId: string
  source: SchemeSource
  name: string
  filePath?: string
  lastModified?: number
  items: AppItem[]
  currentViewConfig?: { scale: number; x: number; y: number }
  viewState?: ThreeViewState
  collectionTree?: CollectionTree
  groupOrigins: Map<number, string>
}

export function buildSchemeHistoryFile(
  input: SchemeHistorySnapshotInput,
  updatedAt: number = Date.now(),
  slotStartedAt: number = updatedAt
): SchemeHistoryFile {
  return {
    version: SCHEME_HISTORY_VERSION,
    schemeId: input.schemeId,
    source: input.source,
    updatedAt,
    slotStartedAt,
    name: input.name,
    filePath: input.filePath,
    lastModified: input.lastModified,
    items: input.items,
    currentViewConfig: input.currentViewConfig,
    viewState: input.viewState,
    collectionTree: input.collectionTree,
    groupOrigins: Array.from(input.groupOrigins.entries()),
  }
}

/** 解析历史文件；结构不合法时返回 null。 */
export function parseSchemeHistoryFile(raw: unknown): SchemeHistoryFile | null {
  if (!raw || typeof raw !== 'object') return null

  const candidate = raw as Partial<SchemeHistoryFile>
  if (candidate.version !== SCHEME_HISTORY_VERSION) return null
  if (typeof candidate.schemeId !== 'string' || candidate.schemeId.length === 0) return null
  if (!Array.isArray(candidate.items) || !Array.isArray(candidate.groupOrigins)) return null

  let collectionTree: CollectionTree
  try {
    collectionTree = readCollectionTree(candidate.collectionTree)
  } catch {
    return null
  }
  return {
    version: SCHEME_HISTORY_VERSION,
    schemeId: candidate.schemeId,
    source: candidate.source === 'cloud' ? 'cloud' : 'local',
    updatedAt: typeof candidate.updatedAt === 'number' ? candidate.updatedAt : 0,
    slotStartedAt:
      typeof candidate.slotStartedAt === 'number' ? candidate.slotStartedAt : undefined,
    name: typeof candidate.name === 'string' ? candidate.name : '',
    filePath: candidate.filePath,
    lastModified: candidate.lastModified,
    items: candidate.items,
    currentViewConfig: candidate.currentViewConfig,
    viewState: candidate.viewState,
    collectionTree,
    groupOrigins: candidate.groupOrigins,
  }
}

export interface SchemeHistoryPruneCandidate {
  fileName: string
  updatedAt: number
}

/**
 * 按方案的最新文件计算条数和期限，淘汰时一并移除它的所有备份。
 * 传入的 updatedAt 用文件系统 mtime，避免为了淘汰去读取文件内容。
 */
export function selectSchemeHistoryToPrune(
  candidates: SchemeHistoryPruneCandidate[],
  now: number,
  limits: { maxCount: number; maxAgeMs: number }
): string[] {
  const groups = Map.groupBy(candidates, (file) => historyBaseName(file.fileName))
  return [...groups.values()]
    .map((files) => ({ files, updatedAt: Math.max(...files.map((file) => file.updatedAt)) }))
    .sort((left, right) => right.updatedAt - left.updatedAt)
    .filter((group, index) => index >= limits.maxCount || group.updatedAt < now - limits.maxAgeMs)
    .flatMap((group) => group.files.map((file) => file.fileName))
}
