import { createGroupState } from '@/lib/scheme/groupState'
import { ref, readonly, shallowRef, toRaw, watch, onUnmounted, computed } from 'vue'
import {
  bindWorkspaceTabStateHost,
  isAutoSavePausedByOtherTab,
  isTakingOverAutoSave,
  requestWorkspaceAutoSaveTakeover,
  syncWorkspaceTabStateHost,
  unbindWorkspaceTabStateHost,
} from './workspaceTabState'
import { useDebounceFn } from '@vueuse/core'
import { loadWorkspaceSnapshotCandidates } from '@/lib/persistence/workspaceSnapshotStore'
import {
  createWorkspaceTabLock,
  type WorkspaceTabLock,
  type WorkspaceTabLockAcquireResult,
  type WorkspaceTabLockOptions,
  type WorkspaceTabOwnershipState,
} from '@/lib/persistence/workspaceTabLock'
import { storeToRefs } from 'pinia'
import { useEditorStore } from '@/stores/editorStore'
import { useTabStore } from '@/stores/tabStore'
import { useGameDataStore } from '@/stores/gameDataStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useValidationStore } from '@/stores/validationStore'
import { useNotification } from '@/composables/app/useNotification'
import { useI18n } from '@/composables/app/useI18n'
import { workerApi } from '@/workers/client'
import type { AppItem, HomeScheme } from '@/types/editor'
import type {
  WorkspaceSnapshot,
  HomeSchemeSnapshot,
  WorkspaceCollectionViewState,
  WorkspaceSelectionState,
  WorkspaceSchemeData,
  WorkspaceSchemePatch,
} from '@/types/persistence'

const CURRENT_VERSION = 2

/** 单次增量补丁上限；超过时回退全量 schemeData，避免超大补丁与全量相比无优势。 */
const MAX_SCHEME_PATCH_ITEMS = 4096

/** localStorage 快路径标记：有 tab 时为 true，App 启动时据此决定是否读取 IndexedDB */
const SESSION_MARKER_KEY = 'has_unsaved_session'

const MULTI_TAB_DIALOG_CATEGORY = 'workspace-multi-tab'

export { isAutoSavePausedByOtherTab, isTakingOverAutoSave, requestWorkspaceAutoSaveTakeover }

export interface UseWorkspaceWorkerOptions {
  tabLock?: WorkspaceTabLockOptions
}

export function useWorkspaceWorker(options: UseWorkspaceWorkerOptions = {}) {
  const editorStore = useEditorStore()
  const tabStore = useTabStore()
  const settingsStore = useSettingsStore()
  const validationStore = useValidationStore()
  const notification = useNotification()
  const { t } = useI18n()

  const gameDataStore = useGameDataStore()
  const { buildableAreas, isBuildableAreaLoaded } = storeToRefs(gameDataStore)

  const isRestoring = ref(false)
  let preserveCorruptSnapshot = false

  // --- 多标签页单写者状态 ---
  const hostToken = Symbol('workspace-worker-host')
  const localOwnershipState = ref<WorkspaceTabOwnershipState>('owner')
  const localTakingOver = ref(false)
  const localAutoSavePaused = computed(
    () => settingsStore.settings.enableAutoSave && localOwnershipState.value === 'paused'
  )
  let tabLockManaged = false
  let tabLock: WorkspaceTabLock | null = null
  let lastRestoredUpdatedAt = 0
  let workspaceVersionAtHydrate = editorStore.workspaceVersion
  let tabCountAtHydrate = tabStore.tabs.length
  let hasEditedWhilePaused = false

  function syncSharedMultiTabState() {
    syncWorkspaceTabStateHost(hostToken, localAutoSavePaused.value, localTakingOver.value)
  }

  bindWorkspaceTabStateHost(hostToken, () => requestTakeover())
  syncSharedMultiTabState()

  const hasWorkspaceContent = () => tabStore.tabs.length > 0 || editorStore.schemes.length > 0

  // 辅助：更新会话标记 (Local Storage)
  // 启动时用于快路径：有标记才读取 IndexedDB，无标记则跳过以加快首屏。
  const updateSessionMarker = () => {
    if (localAutoSavePaused.value) return
    if (preserveCorruptSnapshot && !hasWorkspaceContent()) return
    const hasTabs = tabStore.tabs.length > 0
    if (hasTabs) {
      localStorage.setItem(SESSION_MARKER_KEY, 'true')
    } else {
      localStorage.removeItem(SESSION_MARKER_KEY)
    }
  }

  // --- 增量同步 (主线程 -> Worker) ---

  let contentPending = false
  let immediatePending = false
  const pendingViewStates = new Set<string>()
  const pendingSelectionStates = new Set<string>()
  const syncedContent = new Map<string, WorkspaceSchemeData>()
  const syncedSceneVersions = new Map<string, number>()
  let lastSyncedActiveSchemeId: string | null = null
  let syncedExternalValidationVersion = validationStore.externalWriteVersion

  function resetSyncedState() {
    syncedContent.clear()
    syncedSceneVersions.clear()
    lastSyncedActiveSchemeId = null
    syncedExternalValidationVersion = validationStore.externalWriteVersion
  }

  function sameMapEntries<K, V>(
    a: ReadonlyMap<K, V> | undefined,
    b: ReadonlyMap<K, V> | undefined
  ): boolean {
    if (a === b) return true
    if (!a || !b || a.size !== b.size) return false
    for (const [key, value] of a) {
      if (!b.has(key) || b.get(key) !== value) return false
    }
    return true
  }

  function hasNonItemContentChange(
    data: WorkspaceSchemeData,
    previous: WorkspaceSchemeData
  ): boolean {
    for (const key of Object.keys(data) as (keyof WorkspaceSchemeData)[]) {
      if (key === 'items' || key === 'collapsedCollectionIds' || key === 'selectedItemIds') {
        continue
      }
      if (key === 'groupOrigins') {
        if (!sameMapEntries(data.groupOrigins, previous.groupOrigins)) return true
        continue
      }
      if (data[key] !== previous[key]) return true
    }
    return false
  }

  function schemeContent(scheme: HomeScheme): WorkspaceSchemeData {
    return {
      id: scheme.id,
      items: toRaw(scheme.items.value),
      selectedItemIds: toRaw(scheme.selectedItemIds.value),
      currentViewConfig: toRaw(scheme.currentViewConfig.value),
      viewState: toRaw(scheme.viewState.value),
      groupOrigins: toRaw(scheme.groupOrigins.value),
      collectionTree: toRaw(scheme.collectionTree.value),
      collapsedCollectionIds: toRaw(scheme.collapsedCollectionIds.value),
      hiddenCollectionIds: toRaw(scheme.hiddenCollectionIds.value),
      lockedCollectionIds: toRaw(scheme.lockedCollectionIds.value),
      hiddenGroupIds: toRaw(scheme.hiddenGroupIds.value),
      lockedGroupIds: toRaw(scheme.lockedGroupIds.value),
    }
  }

  // 通过同一个防抖通道合并内容与轻量视图更新，包括切换方案前的折叠操作；
  // 仅更新视图时不发送家具数据。
  const syncWorkspace = async () => {
    if (isRestoring.value || !isMonitoring.value) return
    const unlockedCorruptGuard = preserveCorruptSnapshot && hasWorkspaceContent()
    if (preserveCorruptSnapshot && !unlockedCorruptGuard) return
    if (unlockedCorruptGuard) {
      preserveCorruptSnapshot = false
    }
    const includeContent = contentPending
    const immediate = immediatePending
    const collectionViewStates = [...pendingViewStates].flatMap<WorkspaceCollectionViewState>(
      (id) => {
        const scheme = editorStore.getSchemeById(id)
        return scheme
          ? [{ id, collapsedCollectionIds: new Set(scheme.collapsedCollectionIds.value) }]
          : []
      }
    )
    const selectionStates = [...pendingSelectionStates].flatMap<WorkspaceSelectionState>((id) => {
      const scheme = editorStore.getSchemeById(id)
      return scheme ? [{ id, selectedItemIds: new Set(scheme.selectedItemIds.value) }] : []
    })
    contentPending = false
    immediatePending = false
    pendingViewStates.clear()
    pendingSelectionStates.clear()

    if (!includeContent && !collectionViewStates.length && !selectionStates.length) return

    // 0. 更新轻量级标记
    updateSessionMarker()

    // 1. 准备元数据 (Meta)
    const meta = {
      tabs: tabStore.tabs.map((t) => toRaw(t)),
      activeTabId: tabStore.activeTabId || '',
      schemes: editorStore.schemes.map((s) => ({
        id: s.id,
        name: s.name.value,
        filePath: s.filePath.value,
        lastModified: s.lastModified.value,
        source: s.source.value,
        cloudRoomCode: s.cloudRoomCode.value,
      })),
    }

    // 2. 构建增量补丁或全量方案数据：
    // 当前方案若已同步且仅有有界家具变更（如变换、染色、增删），改发 schemePatches 避免主线程 structuredClone 全量 items；
    // 首次同步、非家具结构变化、超大改动或无事务的裸 triggerSceneUpdate 仍安全回退全量 schemeData。
    const activeSchemeId = editorStore.activeScheme?.id ?? null
    const currentSceneVersion = editorStore.sceneVersion
    const schemeDataList: WorkspaceSchemeData[] = []
    const schemePatchList: WorkspaceSchemePatch[] = []
    const syncedSnapshots: WorkspaceSchemeData[] = []

    if (includeContent) {
      for (const scheme of editorStore.schemes) {
        const data = schemeContent(scheme)
        const previous = syncedContent.get(data.id)
        const nonItemChanged = !previous || hasNonItemContentChange(data, previous)
        const itemsChanged = !previous || data.items !== previous.items

        if (data.id === activeSchemeId) {
          if (nonItemChanged) {
            schemeDataList.push(data)
            syncedSnapshots.push(data)
            continue
          }

          const lastVersion = syncedSceneVersions.get(data.id)
          const changes =
            lastVersion !== undefined ? editorStore.getRenderChanges(data.id, lastVersion) : null

          if (changes !== null && changes.size > 0 && changes.size <= MAX_SCHEME_PATCH_ITEMS) {
            const upserts: AppItem[] = []
            const removals: string[] = []
            for (const [itemId, item] of changes) {
              if (item === null) removals.push(itemId)
              else upserts.push(toRaw(item))
            }
            schemePatchList.push({
              id: data.id,
              upserts,
              removals,
              lastModified: Date.now(),
            })
            syncedSnapshots.push(data)
            continue
          }

          // 方案内容未变且未发生无事务场景刷新（或刚切回已同步方案），无需重复下发全量 items。
          if (
            !itemsChanged &&
            ((changes !== null && changes.size === 0) || data.id !== lastSyncedActiveSchemeId)
          ) {
            continue
          }

          schemeDataList.push(data)
          syncedSnapshots.push(data)
          continue
        }

        if (nonItemChanged || itemsChanged) {
          schemeDataList.push(data)
          syncedSnapshots.push(data)
        }
      }
    }

    const schemeData = schemeDataList.length ? schemeDataList : undefined
    const schemePatches = schemePatchList.length ? schemePatchList : undefined
    const observedExternalValidationVersion = validationStore.externalWriteVersion
    const externalValidationDirty =
      observedExternalValidationVersion !== syncedExternalValidationVersion

    try {
      // 3. 发送统一指令
      const result = await workerApi.updateState({
        meta,
        schemeData,
        schemePatches,
        collectionViewStates: collectionViewStates.length ? collectionViewStates : undefined,
        selectionStates: selectionStates.length ? selectionStates : undefined,
        immediate,
      })

      if (includeContent) {
        for (const data of syncedSnapshots) syncedContent.set(data.id, data)
        if (activeSchemeId && syncedContent.has(activeSchemeId)) {
          syncedSceneVersions.set(activeSchemeId, currentSceneVersion)
        }
        lastSyncedActiveSchemeId = activeSchemeId
        for (const id of syncedContent.keys()) {
          if (!editorStore.getSchemeById(id)) {
            syncedContent.delete(id)
            syncedSceneVersions.delete(id)
          }
        }
      }

      if (unlockedCorruptGuard) {
        await syncSettings()
      }

      // 4. 更新验证状态：若此前有非 Worker 外部写入且本次增量同步省略了 validation，主动 revalidate 防止 UI 停留旧结果。
      const shouldValidate =
        settingsStore.settings.enableDuplicateDetection ||
        settingsStore.settings.enableLimitDetection
      if (result.validation) {
        if ((editorStore.activeScheme?.id ?? null) === activeSchemeId) {
          validationStore.setValidationResults(result.validation, { source: 'worker' })
          syncedExternalValidationVersion = observedExternalValidationVersion
        }
      } else if (externalValidationDirty && shouldValidate) {
        const fresh = await workerApi.revalidate()
        if (fresh && (editorStore.activeScheme?.id ?? null) === activeSchemeId) {
          validationStore.setValidationResults(fresh, { source: 'worker' })
          syncedExternalValidationVersion = observedExternalValidationVersion
        }
      }
    } catch (error) {
      console.error('[Persistence] Failed to sync workspace to worker:', error)
    }
  }

  // --- 防抖控制 ---

  // 统一防抖 (300ms) - 任何变化都归流到这一个出口
  const debouncedSyncWorkspace = useDebounceFn(syncWorkspace, 300)
  function scheduleSync(content = true, immediate = false) {
    contentPending ||= content
    immediatePending ||= immediate
    debouncedSyncWorkspace()
  }

  // 3. 同步设置 (特别是 AutoSave)
  const syncSettings = async () => {
    const s = settingsStore.settings
    const observedExternalValidationVersion = validationStore.externalWriteVersion
    const effectiveAutoSave =
      !preserveCorruptSnapshot &&
      !localAutoSavePaused.value &&
      (!tabLockManaged || localOwnershipState.value === 'owner') &&
      s.enableAutoSave
    try {
      // 1. 发送命令：更新设置
      const result = await workerApi.updateSettings({
        enableDuplicateDetection: s.enableDuplicateDetection,
        enableLimitDetection: s.enableLimitDetection,
        enableAutoSave: effectiveAutoSave,
      })

      // 2. 更新 UI
      if (result.validation) {
        validationStore.setValidationResults(result.validation, { source: 'worker' })
      } else {
        // 如果验证被关闭，清空验证结果
        validationStore.clearResults({ source: 'worker' })
      }
      syncedExternalValidationVersion = observedExternalValidationVersion
    } catch (error) {
      console.error('[Persistence] Failed to sync settings to worker:', error)
    }
  }

  // 4. 同步可建造区域
  const syncBuildableAreas = async () => {
    if (!isBuildableAreaLoaded.value) return
    const observedExternalValidationVersion = validationStore.externalWriteVersion
    try {
      // 1. 发送命令
      const result = await workerApi.updateBuildableAreas(toRaw(buildableAreas.value))

      // 2. 更新 UI
      if (result.validation) {
        validationStore.setValidationResults(result.validation, { source: 'worker' })
        syncedExternalValidationVersion = observedExternalValidationVersion
      }
    } catch (error) {
      console.error('[Persistence] Failed to sync buildable areas to worker:', error)
    }
  }

  // 5. 同步家具约束
  const syncFurnitureConstraints = async () => {
    if (!gameDataStore.isInitialized) return
    const observedExternalValidationVersion = validationStore.externalWriteVersion
    try {
      // 1. 提取约束信息
      const constraintsMap = gameDataStore.getFurnitureConstraintsMap()

      // 2. 将 Map 转换为普通对象，并使用 toRaw 确保深度去除响应式
      const constraintsObj = Object.fromEntries(constraintsMap)
      const rawConstraints = toRaw(constraintsObj)

      // 3. 发送命令
      const result = await workerApi.updateFurnitureConstraints(rawConstraints)

      // 3. 更新 UI
      if (result.validation) {
        validationStore.setValidationResults(result.validation, { source: 'worker' })
        syncedExternalValidationVersion = observedExternalValidationVersion
      }
    } catch (error) {
      console.error('[Persistence] Failed to sync furniture constraints to worker:', error)
    }
  }

  const cleanupFns: (() => void)[] = []
  const isMonitoring = ref(false)

  // 计算属性：Worker 是否应该处于活跃状态
  const isWorkerActive = computed(
    () =>
      settingsStore.settings.enableAutoSave ||
      settingsStore.settings.enableDuplicateDetection ||
      settingsStore.settings.enableLimitDetection
  )

  const isWorkerInitialized = ref(false)

  function stopMonitoring() {
    if (!isMonitoring.value) return
    cleanupFns.forEach((fn) => fn())
    cleanupFns.length = 0
    resetSyncedState()
    isMonitoring.value = false
  }

  async function startMonitoring() {
    if (isMonitoring.value) return

    isMonitoring.value = true

    // 0. 确保 Worker 已初始化 (拥有数据副本)
    // 无论是否从存储恢复，Worker 都需要一份当前状态的副本才能工作
    if (!isWorkerInitialized.value) {
      try {
        const snapshot = createCurrentSnapshot()
        await workerApi.initWorkspace(snapshot)
        isWorkerInitialized.value = true
        console.log('[Persistence] Worker initialized with current state')
      } catch (error) {
        console.error('[Persistence] Failed to initialize worker:', error)
        // 初始化失败不应阻断后续监控，但可能会导致验证失效
      }
    }

    // 1. 初始同步
    // 此时 Worker 已有 Snapshot，可以正确响应设置更新带来的验证请求
    syncSettings()
    syncBuildableAreas()
    syncFurnitureConstraints()

    // 2. 监听状态变化 (拆分为结构性和内容性)

    // 2a. 结构性变化 (Tabs, ActiveTab) -> 立即保存 (Worker 端跳过 2s 节流)
    const unwatchStructure = watch(
      [
        () => tabStore.tabs,
        () => tabStore.activeTabId,
        () =>
          editorStore.schemes.map((scheme) => ({
            id: scheme.id,
            name: scheme.name.value,
            filePath: scheme.filePath.value,
            lastModified: scheme.lastModified.value,
            source: scheme.source.value,
            cloudRoomCode: scheme.cloudRoomCode.value,
          })),
      ],
      () => {
        scheduleSync(true, true)
      },
      { deep: true }
    )
    cleanupFns.push(unwatchStructure)

    // 2b. 内容性变化 (Scene, Restrictions, CollectionTree) -> 延迟保存 (Worker 端保持 2s 节流)
    const unwatchContent = watch(
      [
        () => editorStore.workspaceVersion,
        () => editorStore.activeScheme?.hiddenGroupIds.value,
        () => editorStore.activeScheme?.lockedGroupIds.value,
        () => editorStore.activeScheme?.collectionTree.value,
        () => editorStore.activeScheme?.hiddenCollectionIds.value,
        () => editorStore.activeScheme?.lockedCollectionIds.value,
      ],
      () => {
        scheduleSync()
      }
    )
    cleanupFns.push(unwatchContent)

    // 选区变化走轻量通道，避免主线程反复 structuredClone 全量物品并触发全量校验。
    cleanupFns.push(
      watch(
        [() => editorStore.selectionVersion, () => editorStore.activeScheme?.selectedItemIds.value],
        () => {
          const scheme = editorStore.activeScheme
          if (!scheme) return
          pendingSelectionStates.add(scheme.id)
          scheduleSync(false)
        },
        { flush: 'sync' }
      )
    )

    cleanupFns.push(
      watch(
        () => editorStore.activeScheme?.collapsedCollectionIds.value,
        (ids) => {
          const scheme = editorStore.activeScheme
          if (!scheme || !ids) return
          pendingViewStates.add(scheme.id)
          scheduleSync(false)
        },
        { flush: 'sync' }
      )
    )

    // 2c. 监听可建造区域变化 (独立逻辑)
    const unwatchAreas = watch(
      [isBuildableAreaLoaded, buildableAreas],
      () => {
        syncBuildableAreas()
      },
      { deep: true }
    )
    cleanupFns.push(unwatchAreas)

    cleanupFns.push(watch(() => gameDataStore.isInitialized, syncFurnitureConstraints))

    // 初始同步
    if (!preserveCorruptSnapshot || hasWorkspaceContent()) {
      scheduleSync()
    }
  }

  // 统一监听 Worker 激活状态
  watch(isWorkerActive, (active) => {
    if (active) {
      startMonitoring()
    } else {
      stopMonitoring()
    }
  })

  // 监听设置变化 (即使 Worker 不活跃，也要同步设置，以便 Worker 正确响应)
  watch(
    () => settingsStore.settings,
    () => {
      syncSettings()
    },
    { deep: true }
  )

  watch([localAutoSavePaused, localTakingOver], syncSharedMultiTabState)

  // 暂停自动保存期间记录用户是否进行了本地编辑，供后续接管时决定自动重载还是覆盖确认。
  watch(
    [
      () => editorStore.workspaceVersion,
      () => tabStore.tabs.map((tab) => `${tab.id}:${tab.title}:${tab.schemeId ?? ''}`).join('|'),
    ],
    () => {
      if (isRestoring.value || localOwnershipState.value !== 'paused') return
      hasEditedWhilePaused = true
    }
  )

  // 用户在设置中将自动保存从关闭切到开启（或反向关闭）时，同步协商或释放多标签页写入锁。
  watch(
    () => settingsStore.settings.enableAutoSave,
    (enabled) => {
      if (!tabLockManaged) return
      if (enabled) {
        if (localOwnershipState.value === 'idle') {
          void acquireTabOwnership()
        }
        return
      }
      tabLock?.release()
      localOwnershipState.value = 'idle'
      hasEditedWhilePaused = false
      syncSharedMultiTabState()
    }
  )

  onUnmounted(() => {
    stopMonitoring()
    tabLock?.dispose()
    tabLock = null
    unbindWorkspaceTabStateHost(hostToken)
  })

  const isValidSnapshot = (value: unknown): value is WorkspaceSnapshot => {
    if (!value || typeof value !== 'object') return false
    const snapshot = value as Partial<WorkspaceSnapshot>
    if (snapshot.version !== 1 && snapshot.version !== CURRENT_VERSION) return false
    if (!Array.isArray(snapshot.tab?.tabs) || !Array.isArray(snapshot.editor?.schemes)) return false
    for (const scheme of snapshot.editor.schemes) {
      if (!scheme || typeof scheme !== 'object') return false
      if (typeof scheme.id !== 'string' || !Array.isArray(scheme.items)) return false
      if (!(scheme.selectedItemIds instanceof Set) && !Array.isArray(scheme.selectedItemIds)) {
        return false
      }
    }
    return true
  }

  const hydrate = (snapshot: WorkspaceSnapshot) => {
    const restoredSchemes: HomeScheme[] = snapshot.editor.schemes.map((s) => {
      // 计算最大的 InstanceID 和 GroupID
      let maxInstId = 999
      let maxGrpId = 0
      for (const item of s.items) {
        if (!item || typeof item !== 'object') {
          throw new Error(`Invalid item in scheme ${s.id}`)
        }
        if (item.instanceId > maxInstId) maxInstId = item.instanceId
        if (item.groupId > maxGrpId) maxGrpId = item.groupId
      }

      return {
        id: s.id,
        name: ref(s.name),
        filePath: ref(s.filePath),
        lastModified: ref(s.lastModified),
        source: ref(s.source || 'local'),
        cloudRoomCode: ref(s.cloudRoomCode),
        items: shallowRef(s.items),
        selectedItemIds: shallowRef(new Set(s.selectedItemIds)),
        maxInstanceId: ref(maxInstId),
        maxGroupId: ref(maxGrpId),
        currentViewConfig: ref(s.currentViewConfig),
        viewState: ref(s.viewState),
        ...createGroupState(s, s),
        groupOrigins: shallowRef(
          s.groupOrigins instanceof Map ? s.groupOrigins : new Map(s.groupOrigins || [])
        ), // 向后兼容：支持旧版本的数组格式
        history: shallowRef(undefined),
      }
    })

    editorStore.schemes = restoredSchemes
    resetSyncedState()

    tabStore.tabs = snapshot.tab.tabs
    tabStore.activeTabId = snapshot.tab.activeTabId
    editorStore.triggerSelectionUpdate()

    lastRestoredUpdatedAt = typeof snapshot.updatedAt === 'number' ? snapshot.updatedAt : 0
    hasEditedWhilePaused = false
    workspaceVersionAtHydrate = editorStore.workspaceVersion
    tabCountAtHydrate = tabStore.tabs.length

    // 恢复完成后，确认一下标记状态 (防止极端情况下的不一致)
    updateSessionMarker()
  }

  async function findLatestValidSnapshot(): Promise<WorkspaceSnapshot | null> {
    try {
      const candidates = await loadWorkspaceSnapshotCandidates()
      for (const candidate of candidates) {
        if (isValidSnapshot(candidate.snapshot)) {
          return candidate.snapshot
        }
      }
    } catch (error) {
      console.error('[Persistence] Failed to inspect latest workspace snapshot:', error)
    }
    return null
  }

  function ensureTabLock(): WorkspaceTabLock {
    if (tabLock) return tabLock
    tabLock = createWorkspaceTabLock({
      ...options.tabLock,
      onBeforeYield: async () => {
        if (isMonitoring.value && !preserveCorruptSnapshot) {
          if (
            contentPending ||
            immediatePending ||
            pendingViewStates.size > 0 ||
            pendingSelectionStates.size > 0
          ) {
            await syncWorkspace()
          }
          await workerApi.flushSave?.()
        }
        lastRestoredUpdatedAt = Math.max(lastRestoredUpdatedAt, Date.now())
        hasEditedWhilePaused = false
        localOwnershipState.value = 'paused'
        syncSharedMultiTabState()
        if (isMonitoring.value) {
          await syncSettings()
        }
      },
      onYielded: () => {
        if (localOwnershipState.value !== 'paused') {
          localOwnershipState.value = 'paused'
          syncSharedMultiTabState()
          if (isMonitoring.value) {
            void syncSettings()
          }
        }
        notification.warning(t('notification.multiTab.yielded'))
      },
    })
    return tabLock
  }

  async function reinitWorkerForActiveOwnership(saveImmediately: boolean): Promise<void> {
    const snap = createCurrentSnapshot()
    await workerApi.initWorkspace(snap)
    isWorkerInitialized.value = true
    resetSyncedState()
    for (const scheme of editorStore.schemes) {
      syncedContent.set(scheme.id, schemeContent(scheme))
    }
    if (editorStore.activeScheme) {
      syncedSceneVersions.set(editorStore.activeScheme.id, editorStore.sceneVersion)
      lastSyncedActiveSchemeId = editorStore.activeScheme.id
    }
    await syncSettings()
    updateSessionMarker()
    lastRestoredUpdatedAt = Math.max(lastRestoredUpdatedAt, snap.updatedAt)

    if (saveImmediately) {
      await workerApi.flushSave?.()
    }

    if (!isMonitoring.value && isWorkerActive.value) {
      await startMonitoring()
    }
  }

  async function requestTakeover(): Promise<boolean> {
    if (!settingsStore.settings.enableAutoSave) return false
    if (localOwnershipState.value === 'owner') return true
    if (localTakingOver.value) return false

    localTakingOver.value = true
    syncSharedMultiTabState()

    try {
      await ensureTabLock().takeOver()

      const latest = await findLatestValidSnapshot()
      const idbIsNewer = latest !== null && latest.updatedAt > lastRestoredUpdatedAt

      if (!hasEditedWhilePaused && idbIsNewer) {
        isRestoring.value = true
        try {
          hydrate(latest)
        } finally {
          isRestoring.value = false
        }
        localOwnershipState.value = 'owner'
        hasEditedWhilePaused = false
        syncSharedMultiTabState()
        await reinitWorkerForActiveOwnership(false)
        notification.success(t('notification.multiTab.takenOverReloaded'))
        return true
      }

      if (hasEditedWhilePaused && idbIsNewer) {
        const confirmed = await notification.confirm({
          category: MULTI_TAB_DIALOG_CATEGORY,
          title: t('notification.multiTab.overwriteTitle'),
          description: t('notification.multiTab.overwriteDesc'),
          confirmText: t('notification.multiTab.confirmOverwrite'),
          cancelText: t('common.cancel'),
        })
        if (!confirmed) {
          tabLock?.release()
          localOwnershipState.value = 'paused'
          syncSharedMultiTabState()
          return false
        }

        localOwnershipState.value = 'owner'
        hasEditedWhilePaused = false
        syncSharedMultiTabState()
        await reinitWorkerForActiveOwnership(true)
        notification.success(t('notification.multiTab.takenOver'))
        return true
      }

      const shouldSaveNow = hasEditedWhilePaused || hasWorkspaceContent()
      localOwnershipState.value = 'owner'
      hasEditedWhilePaused = false
      syncSharedMultiTabState()
      await reinitWorkerForActiveOwnership(shouldSaveNow)
      notification.success(t('notification.multiTab.takenOver'))
      return true
    } catch (error) {
      console.error('[Persistence] Failed to take over workspace auto-save:', error)
      tabLock?.release()
      localOwnershipState.value = 'paused'
      syncSharedMultiTabState()
      return false
    } finally {
      localTakingOver.value = false
      syncSharedMultiTabState()
    }
  }

  async function promptConflictTakeover(): Promise<void> {
    const confirmed = await notification.confirm({
      category: MULTI_TAB_DIALOG_CATEGORY,
      title: t('notification.multiTab.conflictTitle'),
      description: t('notification.multiTab.conflictDesc'),
      confirmText: t('notification.multiTab.takeOver'),
      cancelText: t('notification.multiTab.pause'),
    })
    if (
      confirmed &&
      localOwnershipState.value === 'paused' &&
      settingsStore.settings.enableAutoSave
    ) {
      await requestTakeover()
    }
  }

  async function acquireTabOwnership(): Promise<WorkspaceTabLockAcquireResult> {
    tabLockManaged = true
    if (!settingsStore.settings.enableAutoSave) {
      tabLock?.release()
      localOwnershipState.value = 'idle'
      hasEditedWhilePaused = false
      syncSharedMultiTabState()
      return 'acquired'
    }

    const result = await ensureTabLock().tryAcquireInitial()
    if (result === 'acquired') {
      localOwnershipState.value = 'owner'
      hasEditedWhilePaused = false
      syncSharedMultiTabState()
      if (isMonitoring.value) {
        await syncSettings()
      }
      return 'acquired'
    }

    localOwnershipState.value = 'paused'
    if (
      editorStore.workspaceVersion !== workspaceVersionAtHydrate ||
      tabStore.tabs.length !== tabCountAtHydrate
    ) {
      hasEditedWhilePaused = true
    }
    syncSharedMultiTabState()
    if (isMonitoring.value) {
      await syncSettings()
    }
    void promptConflictTakeover()
    return 'conflict'
  }

  /**
   * 从 IndexedDB 恢复工作台快照（全部方案、标签页、选中与视图状态）。
   * 仅在有 localStorage 会话标记时由 App.vue 调用；读取逻辑见 workspaceSnapshotStore。
   */
  async function restore() {
    isRestoring.value = true
    preserveCorruptSnapshot = false
    const hadSessionMarker = localStorage.getItem(SESSION_MARKER_KEY) === 'true'

    try {
      // 经 workspaceSnapshotStore 读取候选列表（按 updatedAt 降序：primary / fallback / legacy）
      const candidates = await loadWorkspaceSnapshotCandidates()

      if (candidates.length === 0) {
        console.log('[Persistence] No snapshot found')
        return
      }

      let restored = false
      let foundValidEmpty = false

      for (const candidate of candidates) {
        const snapshot = candidate.snapshot
        if (!isValidSnapshot(snapshot)) {
          console.warn(
            `[Persistence] Snapshot validation failed (${candidate.source}), trying next candidate`
          )
          continue
        }

        if (snapshot.tab.tabs.length === 0 && snapshot.editor.schemes.length === 0) {
          console.log(`[Persistence] Empty snapshot found (${candidate.source})`)
          lastRestoredUpdatedAt = typeof snapshot.updatedAt === 'number' ? snapshot.updatedAt : 0
          foundValidEmpty = true
          break
        }

        try {
          hydrate(snapshot)
          if (candidate.source !== 'primary') {
            console.warn(
              `[WorkspaceSnapshot] Restored from ${candidate.source}, last updated:`,
              new Date(snapshot.updatedAt).toLocaleString()
            )
          }
          console.log(
            '[Persistence] Workspace restored, last updated:',
            new Date(snapshot.updatedAt).toLocaleString()
          )
          restored = true
          break
        } catch (hydrateError) {
          console.warn(
            `[Persistence] Snapshot hydration failed (${candidate.source}), trying next candidate:`,
            hydrateError
          )
        }
      }

      if (!restored && !foundValidEmpty && hadSessionMarker) {
        preserveCorruptSnapshot = true
        console.error(
          '[Persistence] All workspace snapshot candidates failed; preserving existing storage until user edits'
        )
      }
    } catch (error) {
      if (hadSessionMarker) {
        preserveCorruptSnapshot = true
      }
      console.error('[Persistence] Failed to restore workspace:', error)
    } finally {
      isRestoring.value = false
      // 同步 marker：恢复后无 tab 则清除（损坏保护开启时保留 marker）
      updateSessionMarker()
    }
  }

  // 辅助：从当前状态构建完整快照 (用于初始化 Worker)
  const createCurrentSnapshot = (): WorkspaceSnapshot => {
    const schemesValue = editorStore.schemes || []
    const schemesSnapshot: HomeSchemeSnapshot[] = schemesValue.map((scheme) => ({
      ...schemeContent(scheme),
      name: scheme.name.value,
      filePath: scheme.filePath.value,
      lastModified: scheme.lastModified.value,
      source: scheme.source.value,
      cloudRoomCode: scheme.cloudRoomCode.value,
    }))

    return {
      version: CURRENT_VERSION,
      updatedAt: Date.now(),
      editor: {
        schemes: schemesSnapshot,
      },
      tab: {
        tabs: tabStore.tabs.map((t) => toRaw(t)),
        activeTabId: tabStore.activeTabId,
      },
    }
  }

  return {
    restore,
    isWorkerActive,
    startMonitoring,
    acquireTabOwnership,
    requestTakeover,
    isAutoSavePausedByOtherTab: localAutoSavePaused,
    isTakingOverAutoSave: readonly(localTakingOver),
  }
}
