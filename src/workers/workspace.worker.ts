import * as Comlink from 'comlink'
import { saveWorkspaceSnapshot } from '@/lib/persistence/workspaceSnapshotStore'
import type { AppItem } from '@/types/editor'
import type {
  WorkspaceSnapshot,
  ValidationResult,
  WorkspaceCollectionViewState,
  WorkspaceSchemeData,
} from '@/types/persistence'
import {
  validateSchemeItems,
  type FurnitureValidationConstraint,
} from '@/lib/scheme/schemeValidation'

// 状态
let currentSnapshot: WorkspaceSnapshot | null = null
let buildableAreas: Record<string, number[][]> | null = null
let furnitureConstraints: Map<string, FurnitureValidationConstraint> | null = null
let settings = {
  enableDuplicateDetection: true,
  enableLimitDetection: true,
  enableAutoSave: false,
}

function runValidation(
  items: AppItem[],
  config: { enableDuplicateDetection: boolean; enableLimitDetection: boolean },
  schemeFilePath?: string
): ValidationResult {
  return validateSchemeItems(items, config, {
    buildableAreas,
    furnitureConstraints,
    schemeFilePath,
  })
}

// --- 持久化逻辑 ---
// 经 workspaceSnapshotStore 写入：主库 + fallback 库各一份 latest，不再使用 idb-keyval 默认 keyval-store。

let saveTimer: ReturnType<typeof setTimeout> | null = null

const forceSave = async () => {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  await saveSnapshot()
}

const scheduleSave = () => {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(saveSnapshot, 2000)
}

const saveSnapshot = async () => {
  if (!currentSnapshot || !settings.enableAutoSave) return

  try {
    await saveWorkspaceSnapshot(currentSnapshot)
    postMessage({ type: 'SAVE_COMPLETE', timestamp: Date.now() })
  } catch (e) {
    console.error('[Worker] Failed to save snapshot', e)
  }
}

// 内部辅助：基于当前快照状态运行验证
function getActiveSchemeIdFromSnapshot(): string | null {
  if (!currentSnapshot) return null

  const activeTabId = currentSnapshot.tab.activeTabId
  if (!activeTabId) return null

  const activeTab = currentSnapshot.tab.tabs.find((tab) => tab.id === activeTabId)
  if (!activeTab || activeTab.type !== 'scheme') return null

  return activeTab.schemeId ?? null
}

function runValidationOnSnapshot(): ValidationResult {
  const activeSchemeId = getActiveSchemeIdFromSnapshot()

  if (!currentSnapshot || !activeSchemeId) {
    return {
      duplicateGroups: [],
      limitIssues: {
        outOfBoundsItemIds: [],
        oversizedGroups: [],
        invalidScaleItemIds: [],
        invalidRotationItemIds: [],
        invalidColorItemIds: [],
        conflictingColorItemIds: [],
      },
    }
  }

  const activeScheme = currentSnapshot.editor.schemes.find((s) => s.id === activeSchemeId)

  if (!activeScheme) {
    return {
      duplicateGroups: [],
      limitIssues: {
        outOfBoundsItemIds: [],
        oversizedGroups: [],
        invalidScaleItemIds: [],
        invalidRotationItemIds: [],
        invalidColorItemIds: [],
        conflictingColorItemIds: [],
      },
    }
  }

  return runValidation(activeScheme.items, settings, activeScheme.filePath)
}

// --- API ---

const api = {
  // 1. 初始化 (全量)
  async initWorkspace(snapshot: WorkspaceSnapshot) {
    currentSnapshot = snapshot
    // 初始化时不触发保存
  },

  // 2. 纯验证 (无状态)
  validate(
    items: AppItem[],
    config?: { enableDuplicateDetection: boolean; enableLimitDetection: boolean },
    schemeFilePath?: string
  ): ValidationResult {
    // 使用传入的配置，或者回退到 Worker 内部状态的配置
    const effectiveConfig = config ? { ...settings, ...config } : settings
    return runValidation(items, effectiveConfig, schemeFilePath)
  },

  // 3. 统一增量同步 (结构 + 内容)
  async updateState(payload: {
    // 元数据
    meta: {
      tabs: any[]
      activeTabId: string
      schemes: {
        id: string
        name: string
        filePath?: string
        lastModified?: number
        source?: 'local' | 'cloud'
        cloudRoomCode?: string
      }[]
    }
    // 本次发生变化的方案，不受激活标签限制。
    schemeData?: WorkspaceSchemeData[]
    collectionViewStates?: WorkspaceCollectionViewState[]
    // 是否立即保存（跳过防抖）
    immediate?: boolean
  }): Promise<{ validation?: ValidationResult }> {
    if (!currentSnapshot) {
      return {}
    }

    // 1. 更新元数据 & 结构 (合并方案列表)
    currentSnapshot.tab.tabs = payload.meta.tabs
    currentSnapshot.tab.activeTabId = payload.meta.activeTabId

    const newSchemesList: any[] = []
    for (const metaScheme of payload.meta.schemes) {
      const existing = currentSnapshot.editor.schemes.find((s) => s.id === metaScheme.id)
      if (existing) {
        existing.name = metaScheme.name
        existing.filePath = metaScheme.filePath
        existing.lastModified = metaScheme.lastModified
        existing.source = metaScheme.source
        existing.cloudRoomCode = metaScheme.cloudRoomCode
        newSchemesList.push(existing)
      } else {
        // 新建空方案
        newSchemesList.push({
          ...metaScheme,
          items: [],
          selectedItemIds: [],
          currentViewConfig: undefined,
          viewState: undefined,
          groupOrigins: new Map(), // 初始化组合原点映射
        })
      }
    }
    currentSnapshot.editor.schemes = newSchemesList

    // 2. 按身份更新所有受影响方案。
    for (const data of payload.schemeData ?? []) {
      const targetScheme = currentSnapshot.editor.schemes.find((s) => s.id === data.id)
      if (targetScheme) {
        Object.assign(targetScheme, data)
        targetScheme.lastModified = Date.now()
      }
    }

    for (const state of payload.collectionViewStates ?? []) {
      const scheme = currentSnapshot.editor.schemes.find((entry) => entry.id === state.id)
      if (scheme) scheme.collapsedCollectionIds = state.collapsedCollectionIds
    }

    // 3. 触发保存 (仅当开启自动保存时)
    currentSnapshot.updatedAt = Date.now()

    if (settings.enableAutoSave) {
      if (payload.immediate) {
        forceSave()
      } else {
        scheduleSave()
      }
    } else {
      // 如果自动保存被关闭，确保没有任何待定的保存任务
      if (saveTimer) {
        clearTimeout(saveTimer)
        saveTimer = null
      }
    }

    // 4. 内容更新和原有结构更新照常校验；个人目录视图更新
    // 仅持久化视图状态，不触发家具校验。
    const shouldValidate = settings.enableDuplicateDetection || settings.enableLimitDetection

    if (shouldValidate && (payload.schemeData || !payload.collectionViewStates)) {
      // 验证结果展示的是当前方案，不是本次数组中最后一个后台方案。
      return { validation: runValidationOnSnapshot() }
    }

    return {}
  },

  // 4. 主动触发全量验证
  revalidate(): ValidationResult | null {
    const shouldValidate = settings.enableDuplicateDetection || settings.enableLimitDetection
    if (!shouldValidate) return null
    return runValidationOnSnapshot()
  },

  // 6. 更新设置
  updateSettings(newSettings: {
    enableDuplicateDetection?: boolean
    enableLimitDetection?: boolean
    enableAutoSave?: boolean
  }) {
    const oldAutoSave = settings.enableAutoSave

    settings = { ...settings, ...newSettings }

    const newValidation = settings.enableDuplicateDetection || settings.enableLimitDetection

    // 1. 处理自动保存开关变化
    if (settings.enableAutoSave) {
      // 开启：如果之前没开，立即尝试保存一次
      if (!oldAutoSave && currentSnapshot) {
        scheduleSave()
      }
    } else {
      // 关闭：取消任何待定的保存
      if (saveTimer) {
        clearTimeout(saveTimer)
        saveTimer = null
      }
    }

    // 2. 处理验证开关变化 -> 返回验证结果
    if (newValidation && currentSnapshot) {
      return { validation: runValidationOnSnapshot() }
    }

    return {}
  },

  // 7. 更新可建造区域 (缓存)
  updateBuildableAreas(areas: Record<string, number[][]> | null) {
    buildableAreas = areas

    const shouldValidate = settings.enableDuplicateDetection || settings.enableLimitDetection
    if (shouldValidate) {
      return { validation: runValidationOnSnapshot() }
    }
    return {}
  },

  // 8. 更新家具约束 (缩放、旋转和染色限制)
  updateFurnitureConstraints(
    constraintsObj: Record<
      string,
      {
        scaleRange?: [number, number]
        rotationAllowed?: { x: boolean; y: boolean; z: boolean }
        colorSchemes: number[]
      }
    > | null
  ) {
    // 将普通对象转换为 Map（Web Worker 不支持直接传递 Map）
    furnitureConstraints = constraintsObj ? new Map(Object.entries(constraintsObj)) : null

    const shouldValidate = settings.enableDuplicateDetection || settings.enableLimitDetection
    if (shouldValidate) {
      return { validation: runValidationOnSnapshot() }
    }
    return {}
  },
}

export type WorkspaceWorkerApi = typeof api

Comlink.expose(api)
