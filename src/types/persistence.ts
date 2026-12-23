import type { CollectionTree } from '@/lib/scheme/collectionTree'
import type { AppItem, SchemeSource, ThreeViewState } from './editor'
import type { Tab } from './tab'

export interface HomeSchemeSnapshot {
  id: string
  name: string
  filePath?: string
  lastModified?: number
  source?: SchemeSource
  cloudRoomCode?: string
  items: AppItem[] // Plain data array
  selectedItemIds: Set<string> // IDB supports Set
  currentViewConfig?: { scale: number; x: number; y: number }
  viewState?: ThreeViewState
  collectionTree?: CollectionTree
  collapsedCollectionIds?: ReadonlySet<string>
  hiddenCollectionIds?: ReadonlySet<string>
  lockedCollectionIds?: ReadonlySet<string>
  hiddenGroupIds?: ReadonlySet<number>
  lockedGroupIds?: ReadonlySet<number>
  groupOrigins: Map<number, string> // IDB supports Map: groupId -> originItemId
}

export interface WorkspaceSnapshot {
  version: number
  updatedAt: number
  /** 已落盘的基础快照 WAL 基准序号；缺失视为 0（向后兼容旧版快照）。 */
  walBaseSeq?: number
  /** 已落盘基础快照的检查点标识；用于跨窗口防冲突与匹配 WAL 记录。 */
  walCheckpointId?: string
  editor: {
    schemes: HomeSchemeSnapshot[]
  }
  tab: {
    tabs: Tab[]
    activeTabId: string | null
  }
}

export interface WorkspaceWalMeta {
  checkpointId: string
  baseSeq: number
  lastSeq: number
}

export interface WorkspaceSchemeMeta {
  id: string
  name: string
  filePath?: string
  lastModified?: number
  source?: SchemeSource
  cloudRoomCode?: string
}

export interface WorkspaceUpdateMeta {
  tabs: Tab[]
  activeTabId: string
  schemes: WorkspaceSchemeMeta[]
}

/** 一次同步中发生变化的方案内容；与当前 UI 焦点无关。 */
export type WorkspaceSchemeData = Omit<
  HomeSchemeSnapshot,
  'name' | 'filePath' | 'lastModified' | 'source' | 'cloudRoomCode'
>

/** 增量家具变更补丁，避免小编辑在主线程 structuredClone 全量 items。 */
export interface WorkspaceSchemePatch {
  id: string
  upserts: AppItem[]
  removals: string[]
  lastModified?: number
}

/** 个人目录视图状态，不携带家具数据，也不触发家具数据失效。 */
export interface WorkspaceCollectionViewState {
  id: string
  collapsedCollectionIds: ReadonlySet<string>
}

/** 方案选区状态，不携带家具数据，也不触发全量校验。 */
export interface WorkspaceSelectionState {
  id: string
  selectedItemIds: Set<string>
}

export interface WorkspaceUpdatePayload {
  meta: WorkspaceUpdateMeta
  schemeData?: WorkspaceSchemeData[]
  schemePatches?: WorkspaceSchemePatch[]
  collectionViewStates?: WorkspaceCollectionViewState[]
  selectionStates?: WorkspaceSelectionState[]
  immediate?: boolean
}

/** 增量持久化日志条，按 seq 顺序回放到 base snapshot 之上。 */
export interface WorkspaceWalEntry {
  seq: number
  baseSeq: number
  baseCheckpointId?: string
  updatedAt: number
  meta: WorkspaceUpdateMeta
  schemePatches?: WorkspaceSchemePatch[]
  collectionViewStates?: WorkspaceCollectionViewState[]
  selectionStates?: WorkspaceSelectionState[]
}

export interface ValidationResult {
  duplicateGroups: string[][]
  limitIssues: {
    outOfBoundsItemIds: string[]
    oversizedGroups: number[]
    invalidScaleItemIds: string[]
    invalidRotationItemIds: string[]
    invalidColorItemIds: string[]
    conflictingColorItemIds: string[]
  }
}
