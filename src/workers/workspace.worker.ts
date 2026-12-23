import * as Comlink from 'comlink'
import {
  appendWorkspaceWalEntry,
  applySchemePatchToItems,
  saveWorkspaceSnapshot,
} from '@/lib/persistence/workspaceSnapshotStore'
import type { AppItem } from '@/types/editor'
import type {
  HomeSchemeSnapshot,
  WorkspaceSnapshot,
  ValidationResult,
  WorkspaceSchemePatch,
  WorkspaceUpdateMeta,
  WorkspaceUpdatePayload,
  WorkspaceWalEntry,
} from '@/types/persistence'
import {
  IncrementalSchemeValidator,
  emptyLimitIssues,
  validateSchemeItems,
  type FurnitureValidationConstraint,
} from '@/lib/scheme/schemeValidation'

const SAVE_DEBOUNCE_MS = 2000
const WAL_MAX_ENTRIES = 64
const WAL_MAX_BYTES = 2 * 1024 * 1024
const WAL_CHECKPOINT_INTERVAL_MS = 30_000

// 状态
let currentSnapshot: WorkspaceSnapshot | null = null
let buildableAreas: Record<string, number[][]> | null = null
let furnitureConstraints: Map<string, FurnitureValidationConstraint> | null = null
let settings = {
  enableDuplicateDetection: true,
  enableLimitDetection: true,
  enableAutoSave: false,
}

// --- 增量索引与增量校验缓存 ---

interface CachedSchemeValidator {
  validator: IncrementalSchemeValidator
  contextVersion: number
  filePath?: string
}

interface LastReturnedValidation {
  schemeId: string | null
  validator: IncrementalSchemeValidator | null
  revision: number
  contextVersion: number
}

let validationContextVersion = 0
let lastReturnedValidation: LastReturnedValidation | null = null
const schemeItemIndexMaps = new Map<string, Map<string, number>>()
const schemeValidators = new Map<string, CachedSchemeValidator>()

function getSchemeItemIndexMap(scheme: HomeSchemeSnapshot): Map<string, number> {
  let map = schemeItemIndexMaps.get(scheme.id)
  if (!map) {
    map = new Map<string, number>()
    for (let i = 0, len = scheme.items.length; i < len; i++) {
      map.set(scheme.items[i]!.internalId, i)
    }
    schemeItemIndexMaps.set(scheme.id, map)
  }
  return map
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

function getOrCreateSchemeValidator(scheme: HomeSchemeSnapshot): IncrementalSchemeValidator {
  const cached = schemeValidators.get(scheme.id)
  if (
    cached &&
    cached.contextVersion === validationContextVersion &&
    cached.filePath === scheme.filePath
  ) {
    return cached.validator
  }

  const validator = new IncrementalSchemeValidator(settings, {
    buildableAreas,
    furnitureConstraints,
    schemeFilePath: scheme.filePath,
  })
  validator.reset(scheme.items)
  schemeValidators.set(scheme.id, {
    validator,
    contextVersion: validationContextVersion,
    filePath: scheme.filePath,
  })
  return validator
}

// --- 持久化与 WAL 增量日志逻辑 ---
// 首次保存与全量替换写入主库 latest（同时原子写入 wal-meta 并清空 wal）；
// 后续轻量变更与 schemePatches 追加紧凑 WAL 记录，按条数 / 体积 / 30s 周期或跨窗口冲突自动压实为全量检查点。

interface PendingSchemePatchAccumulator {
  upserts: Map<string, AppItem>
  removals: Set<string>
  lastModified?: number
}

interface PendingWalDelta {
  meta: WorkspaceUpdateMeta
  patchesByScheme: Map<string, PendingSchemePatchAccumulator>
  collectionViewStates: Map<string, ReadonlySet<string>>
  selectionStates: Map<string, Set<string>>
  updatedAt: number
}

let saveTimer: ReturnType<typeof setTimeout> | null = null
let checkpointTimer: ReturnType<typeof setTimeout> | null = null
let persistenceGeneration = 0
let saveQueued = false
let activeSaveDrain: Promise<void> | null = null
let hasSavedBaseCheckpoint = false
let needsFullCheckpoint = true
let hasUncheckpointedWal = false
let walBaseSeq = 0
let walSeq = 0
let walCheckpointId = ''
let walEntryCount = 0
let walApproxBytes = 0
let lastCheckpointAt = 0
let lastSaveFailed = false
let lastSavedUpdatedAt: number | null = null
let pendingWal: PendingWalDelta | null = null

function createCheckpointId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function clearSaveTimer() {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
}

function clearCheckpointTimer() {
  if (checkpointTimer) {
    clearTimeout(checkpointTimer)
    checkpointTimer = null
  }
}

function resetPersistenceState(baseSeq = 0, checkpointId = '') {
  persistenceGeneration += 1
  clearSaveTimer()
  clearCheckpointTimer()
  saveQueued = false
  hasSavedBaseCheckpoint = false
  needsFullCheckpoint = true
  hasUncheckpointedWal = false
  walBaseSeq = baseSeq
  walSeq = baseSeq
  walCheckpointId = checkpointId
  walEntryCount = 0
  walApproxBytes = 0
  lastCheckpointAt = 0
  lastSaveFailed = false
  lastSavedUpdatedAt = null
  pendingWal = null
}

function mergePendingWal(payload: WorkspaceUpdatePayload, updatedAt: number): void {
  if (!pendingWal) {
    pendingWal = {
      meta: payload.meta,
      patchesByScheme: new Map(),
      collectionViewStates: new Map(),
      selectionStates: new Map(),
      updatedAt,
    }
  } else {
    pendingWal.meta = payload.meta
    pendingWal.updatedAt = updatedAt
  }

  for (const patch of payload.schemePatches ?? []) {
    let acc = pendingWal.patchesByScheme.get(patch.id)
    if (!acc) {
      acc = { upserts: new Map(), removals: new Set() }
      pendingWal.patchesByScheme.set(patch.id, acc)
    }
    for (const id of patch.removals) {
      acc.upserts.delete(id)
      acc.removals.add(id)
    }
    for (const item of patch.upserts) {
      acc.removals.delete(item.internalId)
      acc.upserts.set(item.internalId, item)
    }
    if (patch.lastModified !== undefined) {
      acc.lastModified = patch.lastModified
    }
  }

  for (const state of payload.collectionViewStates ?? []) {
    pendingWal.collectionViewStates.set(state.id, state.collapsedCollectionIds)
  }

  for (const state of payload.selectionStates ?? []) {
    pendingWal.selectionStates.set(state.id, state.selectedItemIds)
  }
}

function buildPendingWalEntry(
  delta: PendingWalDelta,
  baseSeq: number,
  baseCheckpointId: string,
  seq: number
): WorkspaceWalEntry {
  const schemePatches: WorkspaceSchemePatch[] = []
  for (const [id, acc] of delta.patchesByScheme) {
    if (acc.upserts.size === 0 && acc.removals.size === 0) continue
    schemePatches.push({
      id,
      upserts: Array.from(acc.upserts.values()),
      removals: Array.from(acc.removals),
      lastModified: acc.lastModified,
    })
  }

  const collectionViewStates = Array.from(
    delta.collectionViewStates,
    ([id, collapsedCollectionIds]) => ({ id, collapsedCollectionIds })
  )
  const selectionStates = Array.from(delta.selectionStates, ([id, selectedItemIds]) => ({
    id,
    selectedItemIds,
  }))

  return {
    seq,
    baseSeq,
    baseCheckpointId,
    updatedAt: delta.updatedAt,
    meta: delta.meta,
    schemePatches: schemePatches.length ? schemePatches : undefined,
    collectionViewStates: collectionViewStates.length ? collectionViewStates : undefined,
    selectionStates: selectionStates.length ? selectionStates : undefined,
  }
}

function estimateWalEntryBytes(entry: WorkspaceWalEntry): number {
  let bytes = 512 + entry.meta.tabs.length * 128 + entry.meta.schemes.length * 160
  for (const patch of entry.schemePatches ?? []) {
    bytes += 64 + patch.upserts.length * 256 + patch.removals.length * 48
  }
  for (const state of entry.collectionViewStates ?? []) {
    bytes += 48 + state.collapsedCollectionIds.size * 48
  }
  for (const state of entry.selectionStates ?? []) {
    bytes += 48 + state.selectedItemIds.size * 48
  }
  return bytes
}

function schedulePeriodicCheckpoint() {
  if (checkpointTimer || !settings.enableAutoSave || !hasUncheckpointedWal) return
  checkpointTimer = setTimeout(() => {
    checkpointTimer = null
    if (!currentSnapshot || !settings.enableAutoSave || !hasUncheckpointedWal) return
    needsFullCheckpoint = true
    enqueueSave()
  }, WAL_CHECKPOINT_INTERVAL_MS)
}

function enqueueSave(): Promise<void> {
  saveQueued = true
  if (!activeSaveDrain) {
    activeSaveDrain = drainSaveQueue()
  }
  return activeSaveDrain
}

async function drainSaveQueue(): Promise<void> {
  try {
    while (saveQueued) {
      saveQueued = false
      await performSingleSave()
    }
  } finally {
    activeSaveDrain = null
  }
}

const forceSave = () => {
  clearSaveTimer()
  enqueueSave()
}

const scheduleSave = () => {
  clearSaveTimer()
  saveTimer = setTimeout(() => {
    saveTimer = null
    enqueueSave()
  }, SAVE_DEBOUNCE_MS)
}

const performSingleSave = async () => {
  if (!currentSnapshot || !settings.enableAutoSave) return
  const generation = persistenceGeneration

  const canUseWal =
    hasSavedBaseCheckpoint &&
    !needsFullCheckpoint &&
    pendingWal !== null &&
    walCheckpointId.length > 0

  if (canUseWal) {
    const nextSeq = walSeq + 1
    const walEntry = buildPendingWalEntry(pendingWal!, walBaseSeq, walCheckpointId, nextSeq)
    const estimatedBytes = estimateWalEntryBytes(walEntry)
    const checkpointIntervalElapsed =
      lastCheckpointAt > 0 && Date.now() - lastCheckpointAt >= WAL_CHECKPOINT_INTERVAL_MS
    const wouldExceedBudget =
      walEntryCount + 1 > WAL_MAX_ENTRIES ||
      walApproxBytes + estimatedBytes > WAL_MAX_BYTES ||
      checkpointIntervalElapsed

    if (!wouldExceedBudget) {
      pendingWal = null
      walSeq = nextSeq

      try {
        await appendWorkspaceWalEntry(walEntry)
        if (generation !== persistenceGeneration) return
        walEntryCount += 1
        walApproxBytes += estimatedBytes
        hasUncheckpointedWal = true
        lastSaveFailed = false
        lastSavedUpdatedAt = walEntry.updatedAt
        schedulePeriodicCheckpoint()
        postMessage({ type: 'SAVE_COMPLETE', timestamp: Date.now() })
        return
      } catch (e) {
        if (generation !== persistenceGeneration) return
        console.error('[Worker] Failed to append WAL entry, falling back to full checkpoint', e)
        needsFullCheckpoint = true
      }
    } else {
      needsFullCheckpoint = true
    }
  }

  if (!needsFullCheckpoint && hasSavedBaseCheckpoint) return

  const snapshotToSave = currentSnapshot
  if (!snapshotToSave || !settings.enableAutoSave) return

  // 在进入异步写盘前先切出新检查点基线并清空 needsFullCheckpoint：
  // 写盘期间新到达的 updateState 会立刻累积到下一批 pendingWal（或重新置位 needsFullCheckpoint），避免漏写。
  pendingWal = null
  clearCheckpointTimer()
  const nextBaseSeq = walSeq + 1
  const nextCheckpointId = createCheckpointId()
  walSeq = nextBaseSeq
  walBaseSeq = nextBaseSeq
  walCheckpointId = nextCheckpointId
  snapshotToSave.walBaseSeq = nextBaseSeq
  snapshotToSave.walCheckpointId = nextCheckpointId
  needsFullCheckpoint = false
  walEntryCount = 0
  walApproxBytes = 0
  hasUncheckpointedWal = false

  const savedUpdatedAt = snapshotToSave.updatedAt
  try {
    await saveWorkspaceSnapshot(snapshotToSave)
    if (generation !== persistenceGeneration) return
    hasSavedBaseCheckpoint = true
    lastCheckpointAt = Date.now()
    lastSaveFailed = false
    lastSavedUpdatedAt = savedUpdatedAt
    postMessage({ type: 'SAVE_COMPLETE', timestamp: Date.now() })
  } catch (e) {
    if (generation !== persistenceGeneration) return
    needsFullCheckpoint = true
    hasSavedBaseCheckpoint = false
    lastSaveFailed = true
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

function emptyValidationResult(): ValidationResult {
  return {
    duplicateGroups: [],
    limitIssues: emptyLimitIssues(),
  }
}

function getActiveSchemeFromSnapshot(): HomeSchemeSnapshot | null {
  const activeSchemeId = getActiveSchemeIdFromSnapshot()
  if (!currentSnapshot || !activeSchemeId) return null
  return currentSnapshot.editor.schemes.find((s) => s.id === activeSchemeId) ?? null
}

function runValidationOnSnapshot(): ValidationResult {
  const activeScheme = getActiveSchemeFromSnapshot()
  if (!activeScheme) {
    lastReturnedValidation = {
      schemeId: null,
      validator: null,
      revision: -1,
      contextVersion: validationContextVersion,
    }
    return emptyValidationResult()
  }

  const validator = getOrCreateSchemeValidator(activeScheme)
  const result = validator.getResult(getSchemeItemIndexMap(activeScheme))
  lastReturnedValidation = {
    schemeId: activeScheme.id,
    validator,
    revision: validator.getRevision(),
    contextVersion: validationContextVersion,
  }
  return result
}

// --- API ---

const api = {
  // 1. 初始化 (全量)
  async initWorkspace(snapshot: WorkspaceSnapshot, options?: { alreadyPersisted?: boolean }) {
    currentSnapshot = snapshot
    schemeItemIndexMaps.clear()
    schemeValidators.clear()
    lastReturnedValidation = null
    resetPersistenceState(
      typeof snapshot.walBaseSeq === 'number' ? snapshot.walBaseSeq : 0,
      typeof snapshot.walCheckpointId === 'string' ? snapshot.walCheckpointId : ''
    )
    if (options?.alreadyPersisted) {
      hasSavedBaseCheckpoint = true
      needsFullCheckpoint = !snapshot.walCheckpointId
      lastSavedUpdatedAt = typeof snapshot.updatedAt === 'number' ? snapshot.updatedAt : null
    }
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
  async updateState(payload: WorkspaceUpdatePayload): Promise<{ validation?: ValidationResult }> {
    if (!currentSnapshot) {
      return {}
    }

    const activeTabChanged = currentSnapshot.tab.activeTabId !== payload.meta.activeTabId

    // 1. 更新元数据 & 结构 (合并方案列表)
    currentSnapshot.tab.tabs = payload.meta.tabs
    currentSnapshot.tab.activeTabId = payload.meta.activeTabId

    const existingById = new Map(currentSnapshot.editor.schemes.map((s) => [s.id, s]))
    const newSchemesList: HomeSchemeSnapshot[] = []
    const retainedIds = new Set<string>()
    for (const metaScheme of payload.meta.schemes) {
      const existing = existingById.get(metaScheme.id)
      retainedIds.add(metaScheme.id)
      if (existing) {
        if (existing.filePath !== metaScheme.filePath) {
          schemeValidators.delete(existing.id)
        }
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
          selectedItemIds: new Set(),
          currentViewConfig: undefined,
          viewState: undefined,
          groupOrigins: new Map(), // 初始化组合原点映射
        })
      }
    }
    currentSnapshot.editor.schemes = newSchemesList
    for (const id of schemeItemIndexMaps.keys()) {
      if (!retainedIds.has(id)) schemeItemIndexMaps.delete(id)
    }
    for (const id of schemeValidators.keys()) {
      if (!retainedIds.has(id)) schemeValidators.delete(id)
    }

    const schemeById = new Map(newSchemesList.map((s) => [s.id, s]))

    // 2. 按身份更新所有受影响方案：全量 schemeData 或增量 schemePatches。
    const hasFullSchemeData = (payload.schemeData?.length ?? 0) > 0
    for (const data of payload.schemeData ?? []) {
      const targetScheme = schemeById.get(data.id)
      if (targetScheme) {
        Object.assign(targetScheme, data)
        targetScheme.lastModified = Date.now()
        schemeItemIndexMaps.delete(data.id)
        schemeValidators.delete(data.id)
      }
    }

    const hasSchemePatches = (payload.schemePatches?.length ?? 0) > 0
    for (const patch of payload.schemePatches ?? []) {
      const targetScheme = schemeById.get(patch.id)
      if (!targetScheme) continue
      applySchemePatchToItems(targetScheme.items, getSchemeItemIndexMap(targetScheme), patch)
      targetScheme.lastModified = patch.lastModified ?? Date.now()
      const cached = schemeValidators.get(patch.id)
      if (
        cached &&
        cached.contextVersion === validationContextVersion &&
        cached.filePath === targetScheme.filePath
      ) {
        cached.validator.applyPatch(patch.upserts, patch.removals)
      }
    }

    for (const state of payload.collectionViewStates ?? []) {
      const scheme = schemeById.get(state.id)
      if (scheme) scheme.collapsedCollectionIds = state.collapsedCollectionIds
    }

    for (const state of payload.selectionStates ?? []) {
      const scheme = schemeById.get(state.id)
      if (scheme) scheme.selectedItemIds = state.selectedItemIds
    }

    // 3. 触发保存 (仅当开启自动保存时)
    const now = Date.now()
    currentSnapshot.updatedAt = now

    if (hasFullSchemeData) {
      needsFullCheckpoint = true
      pendingWal = null
    } else if (!needsFullCheckpoint) {
      mergePendingWal(payload, now)
    }

    if (settings.enableAutoSave) {
      if (payload.immediate) {
        forceSave()
      } else {
        scheduleSave()
      }
    } else {
      // 如果自动保存被关闭，确保没有任何待定的保存任务
      clearSaveTimer()
      clearCheckpointTimer()
    }

    // 4. 内容更新、增量补丁和结构/标签切换照常校验；个人目录视图与选区更新
    // 仅持久化轻量状态，不触发家具校验。
    const shouldValidate = settings.enableDuplicateDetection || settings.enableLimitDetection
    const hasLightweightOnly =
      !activeTabChanged &&
      !payload.schemeData &&
      !hasSchemePatches &&
      ((payload.collectionViewStates?.length ?? 0) > 0 ||
        (payload.selectionStates?.length ?? 0) > 0)

    if (shouldValidate && !hasLightweightOnly) {
      // 当标签未切换且当前激活方案的校验器实例、版本号与环境上下文均与上次返回一致时，
      // 跳过冗余结果序列化与跨线程拷贝，避免数万级违规 ID 在无实质变化时引发主线程卡顿。
      const activeScheme = getActiveSchemeFromSnapshot()
      const activeSchemeId = activeScheme?.id ?? null
      const activeValidator = activeScheme ? getOrCreateSchemeValidator(activeScheme) : null
      const activeRevision = activeValidator ? activeValidator.getRevision() : -1
      const validationUnchanged =
        !activeTabChanged &&
        lastReturnedValidation !== null &&
        lastReturnedValidation.schemeId === activeSchemeId &&
        lastReturnedValidation.validator === activeValidator &&
        lastReturnedValidation.revision === activeRevision &&
        lastReturnedValidation.contextVersion === validationContextVersion

      if (validationUnchanged) {
        return {}
      }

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

  // 5. 立即刷出待写盘的自动保存（用于多标签页让出写入权前确保落盘并返回真实写入结果）
  async flushSave(): Promise<{ ok: boolean; updatedAt: number | null }> {
    const hadSaveTimer = saveTimer !== null
    clearSaveTimer()

    if (
      currentSnapshot &&
      settings.enableAutoSave &&
      (hadSaveTimer || pendingWal !== null || needsFullCheckpoint || !hasSavedBaseCheckpoint)
    ) {
      lastSaveFailed = false
      await enqueueSave()
    } else if (activeSaveDrain) {
      await activeSaveDrain
    }

    return {
      ok: !lastSaveFailed,
      updatedAt: lastSaveFailed ? null : lastSavedUpdatedAt,
    }
  },

  // 6. 更新设置
  updateSettings(newSettings: {
    enableDuplicateDetection?: boolean
    enableLimitDetection?: boolean
    enableAutoSave?: boolean
  }) {
    const oldAutoSave = settings.enableAutoSave
    const validationFlagsChanged =
      (newSettings.enableDuplicateDetection !== undefined &&
        newSettings.enableDuplicateDetection !== settings.enableDuplicateDetection) ||
      (newSettings.enableLimitDetection !== undefined &&
        newSettings.enableLimitDetection !== settings.enableLimitDetection)

    settings = { ...settings, ...newSettings }

    if (validationFlagsChanged) {
      validationContextVersion += 1
      schemeValidators.clear()
    }
    lastReturnedValidation = null

    const newValidation = settings.enableDuplicateDetection || settings.enableLimitDetection

    // 1. 处理自动保存开关变化
    if (settings.enableAutoSave) {
      if (
        !oldAutoSave &&
        currentSnapshot &&
        (!hasSavedBaseCheckpoint || needsFullCheckpoint || pendingWal !== null)
      ) {
        if (!hasSavedBaseCheckpoint) needsFullCheckpoint = true
        scheduleSave()
      }
    } else {
      // 关闭：递增持久化代数使旧世代晚到的落盘回调失效，并取消待定保存
      if (oldAutoSave) {
        persistenceGeneration += 1
      }
      clearSaveTimer()
      clearCheckpointTimer()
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
    validationContextVersion += 1
    schemeValidators.clear()
    lastReturnedValidation = null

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
    validationContextVersion += 1
    schemeValidators.clear()
    lastReturnedValidation = null

    const shouldValidate = settings.enableDuplicateDetection || settings.enableLimitDetection
    if (shouldValidate) {
      return { validation: runValidationOnSnapshot() }
    }
    return {}
  },
}

export type WorkspaceWorkerApi = typeof api

Comlink.expose(api)
