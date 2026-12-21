import { computed, ref, shallowRef } from 'vue'
import type { useEditorStore } from '@/stores/editorStore'
import type { useSettingsStore } from '@/stores/settingsStore'
import type { useNotification } from '@/composables/app/useNotification'
import type { FileWatchState, GameItem, HomeScheme } from '@/types/editor'
import { createGameImportOps } from './gameImport'
import { WatchHandleStore } from '@/lib/persistence/watchHandleStore'
import {
  SAVE_DATA_FILENAME_REGEX,
  createDefaultManualExportFileName,
  extractUidFromSaveDataFilename,
  findX6GameDirectory,
  findBuildDataDirectory,
  findBuildRecordDirectory,
  findLatestBuildOnlySaveData,
  findLatestBuildRecord,
  findLatestBuildSaveData,
  isBuildSaveDataFile,
  isValidSaveDataExportFileName,
} from './watchMode.fs'
import {
  parseGameDataContent,
  serializeBuildData,
  serializeBuildRecord,
} from '@/lib/scheme/gameDataFormat'

// 页面可见时的轮询间隔（3 秒）
const POLL_INTERVAL_ACTIVE = 3000
// 页面隐藏时降低轮询频率以节省资源（10 秒）
const POLL_INTERVAL_HIDDEN = 10000
// 目录选择器 ID：让浏览器记住上次打开位置
const WATCH_DIRECTORY_PICKER_ID = 'momo-watch-root'
// 静默恢复各阶段超时，防止浏览器/WebView2 权限或目录 IPC 永久挂起导致状态悬空
const SILENT_PERMISSION_QUERY_TIMEOUT_MS = 2000
const SILENT_DIRECTORY_RESOLVE_TIMEOUT_MS = 3000
const SILENT_ACTIVATE_TIMEOUT_MS = 5000

class WatchOperationTimeoutError extends Error {
  readonly stage: string
  readonly timeoutMs: number

  constructor(stage: string, timeoutMs: number) {
    super(`Timed out at ${stage} after ${timeoutMs}ms`)
    this.name = 'WatchOperationTimeoutError'
    this.stage = stage
    this.timeoutMs = timeoutMs
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, stage: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = globalThis.setTimeout(() => {
      reject(new WatchOperationTimeoutError(stage, timeoutMs))
    }, timeoutMs)

    promise.then(
      (value) => {
        globalThis.clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        globalThis.clearTimeout(timer)
        reject(error)
      }
    )
  })
}

type TranslateFn = (key: string, params?: Record<string, string | number>) => string

interface CreateWatchModeOpsParams {
  editorStore: ReturnType<typeof useEditorStore>
  settingsStore: ReturnType<typeof useSettingsStore>
  notification: ReturnType<typeof useNotification>
  t: TranslateFn
  ensureResourcesReady: () => void
  preloadActiveSchemeResources: () => void
  prepareDataForSave: (scheme?: HomeScheme | null) => Promise<GameItem[] | null>
  /** 导入成功后回调：让方案历史立即备份这份新进入工作台的数据 */
  onSchemeImported?: (schemeId: string) => void
}

interface DirectoryResolveResult {
  rootDirHandle: FileSystemDirectoryHandle
  buildDataDir: FileSystemDirectoryHandle
  buildRecordDirHandle: FileSystemDirectoryHandle | null
}

type ActivateWatchMode = 'silent' | 'interactive'

/** 从游戏数据字符串中读取条目数量，解析失败返回 0。 */
function getItemCountFromContent(content: string): number {
  try {
    return parseGameDataContent(content).items.length
  } catch {
    return 0
  }
}

export function createWatchModeOps(params: CreateWatchModeOpsParams) {
  const {
    editorStore,
    settingsStore,
    notification,
    t,
    ensureResourcesReady,
    preloadActiveSchemeResources,
    prepareDataForSave,
    onSchemeImported,
  } = params
  const { importGameJSON } = createGameImportOps(editorStore, settingsStore, t)

  // 监听模式的全局响应式状态
  const watchState = ref<FileWatchState>({
    isActive: false,
    dirHandle: null,
    dirPath: '',
    lastCheckedTime: 0,
    fileIndex: new Map(), // 文件名 → 上次已知内容快照，用于变更检测
  })

  // 确认需要人工授权或恢复超时后暴露缓存句柄，让点击恢复时能在用户手势内立即申请权限。
  const storedRootHandle = shallowRef<FileSystemDirectoryHandle | null>(null)
  const canRestoreWatchMode = computed(() => !!storedRootHandle.value && !watchState.value.isActive)
  // 操作代际号：新发起的用户操作（或停止/超时）递增此值，使过期异步恢复结果静默作废。
  let watchOperationId = 0
  let activeSilentOpId: number | null = null
  const activeRestoreOpId = ref<number | null>(null)
  const activePickOpId = ref<number | null>(null)
  const isRestoringWatchMode = computed(() => activeRestoreOpId.value !== null)
  const isPickingWatchDirectory = computed(() => activePickOpId.value !== null)

  // setTimeout 返回的计时器 ID，null 表示轮询未启动
  let pollTimer: number | null = null
  // 根目录句柄，用于在游戏运行后懒加载发现 BuildRecord 目录
  let rootDirHandle: FileSystemDirectoryHandle | null = null
  // BuildRecord 目录句柄（懒加载缓存），首次使用时自动查找
  let buildRecordDirHandle: FileSystemDirectoryHandle | null = null

  /**
   * 懒加载获取 BuildRecord 目录句柄。
   * 首次调用时尝试从 rootDirHandle 中查找并缓存，之后直接复用。
   * 支持游戏启动后 BuildRecord 目录动态出现的场景。
   */
  async function getOrFindBuildRecordDir(): Promise<FileSystemDirectoryHandle | null> {
    if (buildRecordDirHandle) return buildRecordDirHandle
    if (!rootDirHandle) return null
    buildRecordDirHandle = await findBuildRecordDirectory(rootDirHandle)
    return buildRecordDirHandle
  }

  /**
   * 检查并申请句柄的读写权限。
   * 已授权时直接返回 true；未授权时弹出浏览器权限请求对话框。
   */
  async function queryPermissionState(handle: FileSystemHandle): Promise<PermissionState> {
    const options = { mode: 'readwrite' as const }
    return (await (handle as any).queryPermission(options)) as PermissionState
  }

  async function verifyPermission(handle: FileSystemHandle): Promise<boolean> {
    const options = { mode: 'readwrite' as const }
    if ((await queryPermissionState(handle)) === 'granted') return true
    if ((await (handle as any).requestPermission(options)) === 'granted') return true
    return false
  }

  async function resolveStoredWatchDirectories(
    storedHandle: FileSystemDirectoryHandle,
    isCurrent: () => boolean
  ): Promise<DirectoryResolveResult | null> {
    const resolvedRootHandle = await findX6GameDirectory(storedHandle)
    if (!isCurrent()) return null
    if (!resolvedRootHandle) {
      console.warn('[FileWatch] Stored directory handle no longer resolves to X6Game')
      await WatchHandleStore.clearRootHandle()
      if (isCurrent()) storedRootHandle.value = null
      return null
    }

    const buildDataDir = await findBuildDataDirectory(resolvedRootHandle)
    if (!isCurrent()) return null
    if (!buildDataDir) {
      console.warn(
        '[FileWatch] Stored directory handle no longer contains BuildData, clearing cache'
      )
      await WatchHandleStore.clearRootHandle()
      if (isCurrent()) storedRootHandle.value = null
      return null
    }

    const restoredBuildRecordDirHandle = await findBuildRecordDirectory(resolvedRootHandle)
    if (!isCurrent()) return null
    console.log('[FileWatch] Restored directory handle from IndexedDB:', resolvedRootHandle.name)
    return {
      rootDirHandle: resolvedRootHandle,
      buildDataDir,
      buildRecordDirHandle: restoredBuildRecordDirHandle,
    }
  }

  async function pickWatchDirectories(
    isCurrent: () => boolean
  ): Promise<DirectoryResolveResult | null> {
    const pickedHandle = await (window as any).showDirectoryPicker({
      mode: 'readwrite',
      id: WATCH_DIRECTORY_PICKER_ID,
    })
    if (!isCurrent()) return null

    const pickedRootHandle = await findX6GameDirectory(pickedHandle)
    if (!isCurrent()) return null
    if (!pickedRootHandle) {
      notification.error(t('fileOps.watch.noX6Game'))
      return null
    }

    console.log('[FileWatch] Selected directory for monitoring:', pickedRootHandle.name)

    const buildDataDir = await findBuildDataDirectory(pickedRootHandle)
    if (!isCurrent()) return null
    if (!buildDataDir) {
      notification.error(t('fileOps.watch.noBuildData'))
      return null
    }

    const pickedBuildRecordDirHandle = await findBuildRecordDirectory(pickedRootHandle)
    if (!isCurrent()) return null
    await WatchHandleStore.saveRootHandle(pickedRootHandle)
    if (!isCurrent()) return null
    storedRootHandle.value = pickedRootHandle
    return {
      rootDirHandle: pickedRootHandle,
      buildDataDir,
      buildRecordDirHandle: pickedBuildRecordDirHandle,
    }
  }

  async function activateWatchModeFromDirectories(
    resolved: DirectoryResolveResult,
    mode: ActivateWatchMode,
    isCurrent: () => boolean
  ): Promise<boolean> {
    const { buildDataDir } = resolved

    // BuildRecord 目录可选，首次未找到时后续操作仍会懒加载重试
    if (resolved.buildRecordDirHandle) {
      console.log('[FileWatch] Found BuildRecord directory:', resolved.buildRecordDirHandle.name)
    } else {
      console.log('[FileWatch] BuildRecord directory not found, will retry lazily on use')
    }

    console.log('[FileWatch] Found BuildData directory:', buildDataDir.name)

    // 找到最新存档文件（用于初始导入询问）
    const result = await findLatestBuildSaveData(buildDataDir)
    if (!isCurrent()) return false

    const fileName = result?.file.name ?? ''
    const lastModified = result?.file.lastModified ?? 0

    if (result) {
      console.log(`[FileWatch] Found existing file: ${fileName}`)
    } else {
      console.log('[FileWatch] No existing file found, will monitor for new files')
    }

    // 为 BuildData 中所有现有存档建立 fileIndex 快照，作为变更检测基线
    const fileIndex = new Map<
      string,
      { lastModified: number; lastContent: string; itemCount: number; firstDetectedAt: number }
    >()

    for await (const entry of (buildDataDir as any).values()) {
      if (!isCurrent()) return false
      if (entry.kind === 'file' && isBuildSaveDataFile(entry.name)) {
        const entryHandle = entry as FileSystemFileHandle
        const file = await entryHandle.getFile()
        if (!isCurrent()) return false
        const content = await file.text()
        if (!isCurrent()) return false
        fileIndex.set(entry.name, {
          lastModified: file.lastModified,
          lastContent: content,
          itemCount: getItemCountFromContent(content),
          firstDetectedAt: file.lastModified,
        })
      }
    }

    if (!isCurrent()) return false

    // fileIndex 扫描已读取了所有文件内容，直接取缓存，避免再次读取磁盘
    const latestContent = fileName ? fileIndex.get(fileName)?.lastContent : undefined

    // 确认本代际仍有效后再提交共享句柄与激活监听状态，防止过期异步任务污染现场
    rootDirHandle = resolved.rootDirHandle
    buildRecordDirHandle = resolved.buildRecordDirHandle
    watchState.value = {
      isActive: true,
      dirHandle: buildDataDir,
      dirPath: rootDirHandle.name,
      lastCheckedTime: Date.now(),
      fileIndex: fileIndex,
    }

    console.log('[FileWatch] Activated monitoring root:', rootDirHandle.name)

    // 启动轮询
    startPolling()

    if (mode === 'silent') {
      return true
    }

    // 若最新存档 NeedRestore 为 true，询问用户是否立即导入
    if (result && latestContent !== undefined) {
      try {
        const parsed = parseGameDataContent(latestContent)

        if (parsed.needRestore === true) {
          const shouldImport = await notification.confirm({
            title: t('fileOps.watch.foundTitle'),
            description: t('fileOps.watch.foundDesc', {
              name: fileName,
              time: new Date(lastModified).toLocaleString(),
            }),
            confirmText: t('fileOps.watch.importNow'),
            cancelText: t('fileOps.watch.later'),
          })

          if (shouldImport && isCurrent()) {
            await importFromWatchedFile()
          }
        } else {
          notification.success(t('fileOps.watch.started'))
        }
      } catch (error) {
        console.error('[FileWatch] Failed to parse JSON:', error)
        notification.warning(t('fileOps.watch.parseFailed'))
      }
    } else {
      notification.success(t('fileOps.watch.started'))
    }

    return true
  }

  /**
   * 将已读取的文件内容导入为 scheme 的核心实现。
   *
   * @param importMode 区分 BuildData 导入和 BuildRecord 导入。
   *   BuildRecord 导入不会更新 BuildData 的 fileIndex，失败时交给调用方回退。
   */
  async function importFromContentInternal(
    content: string,
    fileName: string,
    lastModified: number,
    importMode: 'build-data' | 'record',
    itemCount?: number
  ): Promise<boolean> {
    if (!watchState.value.isActive) {
      notification.warning(t('fileOps.importWatched.notStarted'))
      return false
    }

    try {
      const uid = extractUidFromSaveDataFilename(fileName) || 'unknown'
      console.log(`[FileWatch] Importing content: ${fileName} (UID: ${uid})`)

      // 调用 editorStore 解析 JSON 并创建/更新对应的 scheme tab
      const importResult = await importGameJSON(content, fileName, lastModified)

      if (importResult.success) {
        console.log(`[FileWatch] Successfully imported: ${fileName}`)
        if (importMode === 'build-data') {
          const cached = watchState.value.fileIndex.get(fileName)
          const finalItemCount = itemCount ?? getItemCountFromContent(content)
          watchState.value.fileIndex.set(fileName, {
            lastModified: lastModified,
            lastContent: content,
            itemCount: finalItemCount,
            firstDetectedAt: cached?.firstDetectedAt ?? lastModified,
          })
        }

        notification.success(importResult.message)
        // 提前预加载当前 scheme 所需的 3D 资源
        preloadActiveSchemeResources()
        if (importResult.schemeId) onSchemeImported?.(importResult.schemeId)
        return true
      } else {
        if (importMode === 'build-data') {
          notification.error(
            t('fileOps.import.failed', { reason: importResult.error || 'Unknown error' })
          )
        }
      }
    } catch (error: any) {
      console.error('[FileWatch] Failed to import:', error)
      if (importMode === 'build-data') {
        notification.error(t('fileOps.import.failed', { reason: error.message || 'Unknown error' }))
      }
    }

    return false
  }

  /** 从 BuildData JSON 文件内容导入（更新 fileIndex） */
  function importFromContent(
    content: string,
    fileName: string,
    lastModified: number,
    itemCount?: number
  ): Promise<boolean> {
    return importFromContentInternal(content, fileName, lastModified, 'build-data', itemCount)
  }

  /** 从 BuildRecord 文件内容导入（不更新 fileIndex，避免污染 BuildData 索引） */
  function importFromRecordContent(
    content: string,
    fileName: string,
    lastModified: number
  ): Promise<boolean> {
    return importFromContentInternal(content, fileName, lastModified, 'record')
  }

  /**
   * 将当前活跃 scheme 的数据写回游戏存档文件。
   *
   * 写入目标文件的优先级：
   *   1. scheme 的 filePath 对应的合法存档文件（UID 不是 13 位时视为普通 ID）
   *   2. BuildData 目录中最新的存档文件（默认回退目标）
   *
   * 写入存档后，若找到了 BuildRecord 目录，还会同步更新最新的 .record 文件。
   */
  async function saveToGame(): Promise<void> {
    if (!watchState.value.isActive || !watchState.value.dirHandle) {
      notification.warning(t('fileOps.saveToGame.noDir'))
      return
    }

    const scheme = editorStore.activeScheme
    if (!scheme?.items.value.length) {
      notification.warning(t('fileOps.saveToGame.noData'))
      return
    }

    // 准备经过验证、修正后的导出数据
    const gameItems = await prepareDataForSave(scheme)
    if (!gameItems) return

    let handle: FileSystemFileHandle | null = null
    let finalFileName = ''

    const currentFileName = scheme.filePath.value
    const match = currentFileName?.match(SAVE_DATA_FILENAME_REGEX)

    // UID 恰好为 13 位时通常是游戏自动生成的临时 ID，不作为写入目标
    const isValidName = !!(match?.[2] && match[2].length !== 13)

    try {
      // 按优先级确定写入目标文件句柄
      if (isValidName && currentFileName) {
        handle = await watchState.value.dirHandle.getFileHandle(currentFileName, {
          create: true,
        })
        finalFileName = currentFileName
      } else {
        const latest = await findLatestBuildOnlySaveData(watchState.value.dirHandle)
        if (latest) {
          handle = latest.handle
          finalFileName = latest.file.name
        }
      }

      if (!handle) {
        notification.error(t('fileOps.saveToGame.noData'))
        return
      }

      const jsonString = serializeBuildData(gameItems)

      // 写入前确保拥有写权限
      const permission = await verifyPermission(handle)
      if (!permission) {
        notification.error(t('fileOps.saveToGame.noPermission'))
        return
      }

      // 写入存档 JSON
      const writable = await handle.createWritable()
      await writable.write(jsonString)
      await writable.close()

      settingsStore.settings.lastSavedToGameSchemeId = scheme.id

      // 读取写入后的实际 lastModified，加 1000ms 偏移量防止轮询误判为外部变更
      const updatedFile = await handle.getFile()
      const cached = watchState.value.fileIndex.get(finalFileName)
      watchState.value.fileIndex.set(finalFileName, {
        lastModified: updatedFile.lastModified + 1000,
        lastContent: jsonString,
        itemCount: gameItems.length,
        firstDetectedAt: cached?.firstDetectedAt ?? updatedFile.lastModified,
      })

      // 如果有 BuildRecord 目录，同步写入最新的 .record 文件（懒加载，游戏运行后自动发现）
      const recordDir = await getOrFindBuildRecordDir()
      if (recordDir) {
        try {
          const latestRecord = await findLatestBuildRecord(recordDir)
          if (latestRecord) {
            const recordPermission = await verifyPermission(latestRecord.handle)
            if (recordPermission) {
              const recordString = serializeBuildRecord(gameItems)
              const recordWritable = await latestRecord.handle.createWritable()
              await recordWritable.write(recordString)
              await recordWritable.close()
              console.log(`[FileOps] Synced save to latest BuildRecord: ${latestRecord.file.name}`)
            } else {
              console.warn('[FileOps] No write permission for latest BuildRecord file')
              notification.warning(t('fileOps.saveToGame.recordSyncFailed'))
            }
          }
        } catch (recordError) {
          console.warn('[FileOps] Failed to sync latest BuildRecord file:', recordError)
          notification.warning(t('fileOps.saveToGame.recordSyncFailed'))
        }
      }

      console.log(`[FileOps] Successfully saved to game: ${finalFileName}`)
      notification.success(t('fileOps.saveToGame.success'))
    } catch (error: any) {
      console.error('[FileOps] Failed to save to game:', error)
      notification.error(
        t('fileOps.saveToGame.failed', { reason: error.message || 'Unknown error' })
      )
    }
  }

  /**
   * 单次文件变更检测。
   * 遍历 BuildData 目录中所有存档文件，与 fileIndex 中的缓存比较 lastModified。
   * 有变更时读取内容，过滤掉内容未实际改变的情况（时间戳更新但内容相同）。
   * 多个文件同时更新时只取 lastModified 最新的一个触发导入通知。
   * 返回 true 表示本次检测检到了真实内容变更。
   */
  async function checkFileUpdate(): Promise<boolean> {
    if (!watchState.value.isActive || !watchState.value.dirHandle) {
      return false
    }

    try {
      watchState.value.lastCheckedTime = Date.now()

      // 第一轮：找出所有 lastModified 有变化的文件
      const updates: Array<{ name: string; file: File; handle: FileSystemFileHandle }> = []

      for await (const entry of (watchState.value.dirHandle as any).values()) {
        if (entry.kind !== 'file' || !isBuildSaveDataFile(entry.name)) continue

        const fileHandle = entry as FileSystemFileHandle
        const file = await fileHandle.getFile()
        const cached = watchState.value.fileIndex.get(entry.name)

        if (!cached || file.lastModified > cached.lastModified) {
          updates.push({ name: entry.name, file, handle: fileHandle })
        }
      }

      if (updates.length === 0) {
        return false
      }

      // 第二轮：读取内容，过滤内容不变的情况，找出真正更新的最新文件
      let latestFile: {
        name: string
        file: File
        handle: FileSystemFileHandle
        content: string
        itemCount: number
      } | null = null
      let latestModified = 0

      for (const { name, file, handle } of updates) {
        const content = await file.text()
        const cached = watchState.value.fileIndex.get(name)

        if (content === cached?.lastContent) {
          // 文件被触碰（如 saveToGame 写入后），但内容相同，仅更新时间戳缓存
          console.log(`[FileWatch] File touched but content identical: ${name}`)
          watchState.value.fileIndex.set(name, {
            lastModified: file.lastModified,
            lastContent: cached.lastContent,
            itemCount: cached.itemCount ?? 0,
            firstDetectedAt: cached.firstDetectedAt ?? file.lastModified,
          })
          continue
        }

        try {
          const parsed = parseGameDataContent(content)
          const itemCount = parsed.items.length
          // 只有 NeedRestore === true 的文件才视为有效的游戏存档变更
          if (parsed.needRestore === true) {
            if (file.lastModified > latestModified) {
              latestModified = file.lastModified
              latestFile = { name, file, handle, content, itemCount }
            }
          }

          watchState.value.fileIndex.set(name, {
            lastModified: file.lastModified,
            lastContent: content,
            itemCount,
            firstDetectedAt: cached?.firstDetectedAt ?? file.lastModified,
          })
        } catch (parseError) {
          console.error(`[FileWatch] Failed to parse JSON for ${name}:`, parseError)
          watchState.value.fileIndex.set(name, {
            lastModified: file.lastModified,
            lastContent: content,
            itemCount: 0,
            firstDetectedAt: cached?.firstDetectedAt ?? file.lastModified,
          })
        }
      }

      if (latestFile) {
        console.log(
          `[FileWatch] File updated: ${latestFile.name}, lastModified: ${new Date(latestFile.file.lastModified).toLocaleString()}`
        )
        // 若启用了更新通知，弹出确认对话框；用户确认后导入
        if (settingsStore.settings.enableWatchNotification) {
          notification
            .fileUpdate(latestFile.name, latestFile.file.lastModified)
            .then((confirmed) => {
              if (confirmed) {
                importFromContent(
                  latestFile.content,
                  latestFile.name,
                  latestFile.file.lastModified
                ).catch((err) => {
                  console.error('[FileWatch] Failed to import from content:', err)
                })
              }
            })
            .catch((err) => {
              console.error('[FileWatch] File update notification error:', err)
            })
        }
        return true
      }

      return false
    } catch (error) {
      console.error('[FileWatch] Failed to check file update:', error)
      return false
    }
  }

  /** 页面从后台切回前台时立即触发一次检测，避免等待下一个轮询周期 */
  function handleVisibilityChange() {
    if (document.visibilityState === 'visible' && watchState.value.isActive) {
      console.log('[FileWatch] Page visible, checking for updates...')
      checkFileUpdate()
    }
  }

  /**
   * 启动轮询循环。
   * 采用自适应间隔：页面可见时 3s，隐藏时 10s。
   * 重复调用不会创建多个计时器。
   */
  function startPolling() {
    if (pollTimer !== null) {
      return
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange)
    }

    const poll = async () => {
      await checkFileUpdate()
      const interval = document.hidden ? POLL_INTERVAL_HIDDEN : POLL_INTERVAL_ACTIVE
      pollTimer = window.setTimeout(poll, interval)
    }

    poll()
  }

  /** 停止轮询并移除 visibilitychange 监听器 */
  function stopPolling() {
    if (pollTimer !== null) {
      clearTimeout(pollTimer)
      pollTimer = null
    }

    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }

  /**
   * 启动监听模式的完整流程：
   *   1. 主动弹出目录选择器，让用户显式选择监控目录
   *   2. 在目录中定位 BuildData（必须）和 BuildRecord（可选）子目录
   *   3. 扫描并缓存 BuildData 中所有现有存档文件的快照（fileIndex）
   *   4. 保存目录句柄（访问权限是否跨会话保留由浏览器决定）
   *   5. 启动轮询
   *   6. 若存在最新存档且 NeedRestore 为 true，询问用户是否立即导入
   */
  async function startWatchMode(): Promise<void> {
    if (!('showDirectoryPicker' in window)) {
      notification.error(t('fileOps.watch.notSupported'))
      return
    }

    if (watchState.value.isActive || isPickingWatchDirectory.value) {
      return
    }

    // 主动重选目录允许随时打断后台静默恢复或挂起中的授权请求。
    const opId = ++watchOperationId
    activeSilentOpId = null
    activeRestoreOpId.value = null
    activePickOpId.value = opId
    const isCurrent = () => opId === watchOperationId

    try {
      ensureResourcesReady()
      const resolved = await pickWatchDirectories(isCurrent)
      if (!resolved || !isCurrent()) return

      console.log('[FileWatch] Directory handle saved:', resolved.rootDirHandle.name)
      await activateWatchModeFromDirectories(resolved, 'interactive', isCurrent)
    } catch (error: any) {
      if (!isCurrent()) return
      if (error.name === 'AbortError') {
        // 用户主动取消目录选择，不报错
        console.log('[FileWatch] User cancelled directory picker')
        return
      }
      console.error('[FileWatch] Failed to start watch mode:', error)
      notification.error(
        t('fileOps.watch.startFailed', { reason: error.message || 'Unknown error' })
      )
    } finally {
      if (activePickOpId.value === opId) {
        activePickOpId.value = null
      }
    }
  }

  /** 仅由用户操作触发：对缓存的旧句柄重新授权，不重新打开目录选择器。 */
  async function restoreWatchMode(): Promise<boolean> {
    const storedHandle = storedRootHandle.value
    if (!storedHandle || isRestoringWatchMode.value || isPickingWatchDirectory.value) return false
    if (watchState.value.isActive) return true

    const opId = ++watchOperationId
    activeSilentOpId = null
    activeRestoreOpId.value = opId
    const isCurrent = () => opId === watchOperationId

    try {
      // 此调用前不能等待 IndexedDB、目录扫描或其他异步工作，以保留用户手势。
      // 先用 read 触发旧授权恢复：WebView2 同时请求读写可能重复弹窗。
      // 恢复提示可一并恢复原有写权限，只有确实仍缺写权限时才追加申请。
      const permission = await (storedHandle as any).requestPermission({ mode: 'read' })
      if (!isCurrent()) return false
      if (permission !== 'granted' || !(await verifyPermission(storedHandle))) {
        if (!isCurrent()) return false
        notification.warning(t('fileOps.watch.permissionRequired'))
        return false
      }
      if (!isCurrent()) return false

      ensureResourcesReady()
      const restored = await resolveStoredWatchDirectories(storedHandle, isCurrent)
      if (!isCurrent()) return false
      if (!restored) {
        notification.warning(t('fileOps.watch.directoryUnavailable'))
        return false
      }

      return await activateWatchModeFromDirectories(restored, 'interactive', isCurrent)
    } catch (error: any) {
      if (!isCurrent()) return false
      console.warn('[FileWatch] Interactive restore failed:', error)
      notification.error(
        t('fileOps.watch.startFailed', { reason: error.message || 'Unknown error' })
      )
      return false
    } finally {
      if (activeRestoreOpId.value === opId) {
        activeRestoreOpId.value = null
      }
    }
  }

  async function restoreWatchModeSilently(): Promise<boolean> {
    if (!('showDirectoryPicker' in window)) {
      return false
    }

    if (watchState.value.isActive) {
      return true
    }
    if (
      activeSilentOpId !== null ||
      activeRestoreOpId.value !== null ||
      activePickOpId.value !== null
    ) {
      return false
    }

    const opId = ++watchOperationId
    activeSilentOpId = opId
    const isCurrent = () => opId === watchOperationId
    let storedHandle: FileSystemDirectoryHandle | null = null

    try {
      ensureResourcesReady()
      storedHandle = (await WatchHandleStore.getRootHandle()) ?? null
      if (!isCurrent() || !storedHandle) return false

      const permission = await withTimeout(
        queryPermissionState(storedHandle),
        SILENT_PERMISSION_QUERY_TIMEOUT_MS,
        'queryPermission'
      )
      if (!isCurrent()) return false
      if (permission !== 'granted') {
        storedRootHandle.value = storedHandle
        console.log('[FileWatch] Stored directory requires authorization:', permission)
        return false
      }

      const restored = await withTimeout(
        resolveStoredWatchDirectories(storedHandle, isCurrent),
        SILENT_DIRECTORY_RESOLVE_TIMEOUT_MS,
        'resolveDirectories'
      )
      if (!isCurrent() || !restored) return false

      const activated = await withTimeout(
        activateWatchModeFromDirectories(restored, 'silent', isCurrent),
        SILENT_ACTIVATE_TIMEOUT_MS,
        'activate'
      )
      if (!isCurrent() || !activated) return false

      storedRootHandle.value = restored.rootDirHandle
      console.log('[FileWatch] Silently restored watch mode')
      return true
    } catch (error) {
      if (!isCurrent()) return false
      if (error instanceof WatchOperationTimeoutError) {
        // 作废超时的静默恢复代际，防止底层挂起的 Promise 事后 resolve 误改状态。
        watchOperationId++
        if (storedHandle) {
          storedRootHandle.value = storedHandle
        }
        console.warn(
          `[FileWatch] Silent restore timed out at ${error.stage} (${error.timeoutMs}ms), keeping handle for manual restore`
        )
        return false
      }
      if (storedHandle) {
        storedRootHandle.value = storedHandle
      }
      console.warn('[FileWatch] Silent restore failed:', error)
      return false
    } finally {
      if (activeSilentOpId === opId) {
        activeSilentOpId = null
      }
    }
  }

  /** 停止监听模式并清除已保存目录句柄 */
  async function stopWatchMode(): Promise<void> {
    ++watchOperationId
    activeSilentOpId = null
    activeRestoreOpId.value = null
    activePickOpId.value = null
    stopPolling()
    rootDirHandle = null
    buildRecordDirHandle = null
    storedRootHandle.value = null
    watchState.value = {
      isActive: false,
      dirHandle: null,
      dirPath: '',
      lastCheckedTime: 0,
      fileIndex: new Map(),
    }
    await WatchHandleStore.clearRootHandle()
    console.log('[FileWatch] Watch mode stopped')
  }

  /**
   * 手动触发"从监听目录导入最新文件"。
   *
   * 优先尝试从 BuildRecord（.record 文件）导入，因为它包含更完整的游戏状态；
   * 若 BuildRecord 不存在或解析失败，则回退到 BuildData 中的最新 JSON 存档。
   */
  async function importFromWatchedFile(): Promise<void> {
    if (!watchState.value.isActive || !watchState.value.dirHandle) {
      notification.warning(t('fileOps.importWatched.notStarted'))
      return
    }

    try {
      // 优先路径：尝试从 BuildRecord 中读取最新的 .record 文件（懒加载，游戏运行后自动发现）
      const recordDir = await getOrFindBuildRecordDir()
      if (recordDir) {
        const latestRecord = await findLatestBuildRecord(recordDir)
        if (latestRecord) {
          try {
            console.log('[FileWatch] Found latest BuildRecord:', latestRecord.file.name)
            const recordContent = await latestRecord.file.text()
            // 导入失败时回退到 BuildData，record 内容只解析一次。
            const imported = await importFromRecordContent(
              recordContent,
              latestRecord.file.name,
              latestRecord.file.lastModified
            )
            if (imported) return
          } catch (recordParseError) {
            console.warn(
              '[FileWatch] Failed to parse latest BuildRecord, fallback to BuildData:',
              recordParseError
            )
          }
        }
      }

      // 回退路径：直接读取 BuildData 中最新的存档 JSON
      const result = await findLatestBuildSaveData(watchState.value.dirHandle)
      if (!result) {
        notification.warning(t('fileOps.importWatched.notFound'))
        return
      }

      const content = await result.file.text()
      await importFromContent(content, result.file.name, result.file.lastModified)
    } catch (error: any) {
      console.error('[FileWatch] Failed to import from watched file:', error)
      notification.error(t('fileOps.import.failed', { reason: error.message || 'Unknown error' }))
    }
  }

  /**
   * 解析手动导出时的下载文件名。
   * 优先级：合法存档名 → 监听目录最新 BUILD 存档 → 时间戳兜底。
   */
  async function resolveManualExportFileName(filePath?: string): Promise<string> {
    if (filePath && isValidSaveDataExportFileName(filePath)) {
      return filePath
    }

    if (watchState.value.isActive && watchState.value.dirHandle) {
      const latest = await findLatestBuildOnlySaveData(watchState.value.dirHandle)
      if (latest) {
        return latest.file.name
      }
    }

    return createDefaultManualExportFileName()
  }

  return {
    watchState,
    canRestoreWatchMode,
    isRestoringWatchMode,
    isPickingWatchDirectory,
    startWatchMode,
    restoreWatchMode,
    restoreWatchModeSilently,
    stopWatchMode,
    importFromWatchedFile,
    checkFileUpdate,
    saveToGame,
    resolveManualExportFileName,
    getRootDirHandle: () => rootDirHandle,
    cleanup: stopPolling,
  }
}
