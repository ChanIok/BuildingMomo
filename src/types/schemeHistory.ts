import type { ArchivedSchemeSnapshot } from './archive'
import type { SchemeSource } from './editor'

export const SCHEME_HISTORY_VERSION = 1
/** 方案历史目录名，位于游戏目录下的 BuildingMomo 文件夹内 */
export const SCHEME_HISTORY_DIR_NAME = 'history'
/** 备份根目录名，与方案集共用同一个 BuildingMomo 文件夹 */
export const SCHEME_HISTORY_ROOT_DIR_NAME = 'BuildingMomo'

/**
 * 单个方案的历史文件。
 *
 * 同一方案的轮换文件共享 schemeId；打开旧备份时另外分配新方案 id。
 */
export interface SchemeHistoryFile extends ArchivedSchemeSnapshot {
  version: number
  schemeId: string
  source: SchemeSource
  updatedAt: number
  /** 旧版单文件没有此字段，以 updatedAt 作为起点。 */
  slotStartedAt?: number
}

/** 面板展示用的一条历史记录。 */
export interface SchemeHistorySlot {
  slotStartedAt: number
  fileName: string
  schemeId: string
  name: string
  itemCount: number
  updatedAt: number
}

export interface SchemeHistoryEntry extends SchemeHistorySlot {
  backups: SchemeHistorySlot[]
}
