import { ref, onUnmounted, toRaw } from 'vue'
import type { useEditorStore } from '@/stores/editorStore'
import type { GameItem, HomeScheme } from '@/types/editor'
import { useNotification } from '@/composables/app/useNotification'
import { useSettingsStore } from '@/stores/settingsStore'
import type { AlertDetailItem } from '@/stores/notificationStore'
import { useValidationStore } from '@/stores/validationStore'
import { useGameDataStore } from '@/stores/gameDataStore'
import { getIconLoader } from '@/composables/renderer/useIconLoader'
import { useI18n } from '@/composables/app/useI18n'
import backgroundUrl from '@/assets/home.webp'
import { createCodeImportOps } from './codeImport'
import { createWatchModeOps } from './watchMode'
import { createArchiveOps } from './archive'
import { createSchemeHistoryOps } from './schemeHistory'
import { createGameImportOps } from './gameImport'
import { buildArchivedSchemeSnapshot } from '@/lib/scheme/schemeSnapshot'
import { serializeBuildData } from '@/lib/scheme/gameDataFormat'
import { getSafeScaleRange } from '@/lib/transform/scaleLimits'
import { cleanFurnitureColors } from '@/lib/scheme/furnitureColorValidation'
import { workerApi } from '@/workers/client'
import { downloadBlob } from './download'
export { downloadBlob } from './download'

// 检查浏览器是否支持 File System Access API
const isFileSystemAccessSupported = 'showDirectoryPicker' in window

// 模块级变量：是否不再提醒保存警告（本次访问有效）
const suppressSaveWarning = ref(false)

export function useFileOperations(editorStore: ReturnType<typeof useEditorStore>) {
  const notification = useNotification()
  const { t } = useI18n()
  const settingsStore = useSettingsStore()
  const { importGameJSON } = createGameImportOps(editorStore, settingsStore, t)
  const gameDataStore = useGameDataStore()
  const validationStore = useValidationStore()

  function preloadImage(url: string) {
    const img = new Image()
    img.src = url
  }

  function preloadActiveSchemeResources() {
    if (editorStore.activeScheme) {
      const uniqueIds = [...new Set(editorStore.activeScheme.items.value.map((i) => i.gameId))]

      // The active renderer owns model preparation and its cancellation. A
      // second fire-and-forget preload would keep superseded schemes queued.
      if (settingsStore.settings.threeDisplayMode === 'icon') {
        getIconLoader().preloadIcons(uniqueIds)
      }
    }
  }

  function ensureResourcesReady() {
    gameDataStore.initialize()
    preloadImage(backgroundUrl)
  }

  async function prepareDataForSave(
    scheme: HomeScheme | null = editorStore.activeScheme
  ): Promise<GameItem[] | null> {
    // 数据与目标方案绑定；校验或确认弹窗期间切换标签不改变本次保存。
    const items = scheme?.items.value ?? []
    // 保存不能依赖防抖中的旧检测结果，否则提示与实际修正可能不一致。
    if (settingsStore.settings.enableLimitDetection) {
      await gameDataStore.initialize()
      await workerApi.updateFurnitureConstraints(
        Object.fromEntries(gameDataStore.getFurnitureConstraintsMap())
      )
    }
    const validation = await workerApi.validate(
      toRaw(items),
      {
        enableDuplicateDetection: settingsStore.settings.enableDuplicateDetection,
        enableLimitDetection: settingsStore.settings.enableLimitDetection,
      },
      scheme?.filePath.value
    )
    if (editorStore.activeScheme?.id === scheme?.id)
      validationStore.setValidationResults(validation)
    const saveIssues = validation.limitIssues

    const details: AlertDetailItem[] = []

    if (settingsStore.settings.enableDuplicateDetection && validation.duplicateGroups.length > 0) {
      const duplicateItemCount = validation.duplicateGroups.reduce(
        (count, group) => count + group.length - 1,
        0
      )
      details.push({
        type: 'warning',
        title: t('fileOps.duplicate.title'),
        text: `${t('fileOps.duplicate.desc', { n: duplicateItemCount })}\n${t('fileOps.duplicate.detail')}`,
      })
    }

    if (Object.values(saveIssues).some((ids) => ids.length > 0)) {
      const { outOfBoundsItemIds, oversizedGroups, invalidScaleItemIds, invalidRotationItemIds } =
        saveIssues
      const limitMsgs: string[] = []

      if (outOfBoundsItemIds.length > 0) {
        limitMsgs.push(t('fileOps.limit.outOfBounds', { n: outOfBoundsItemIds.length }))
      }
      if (oversizedGroups.length > 0) {
        limitMsgs.push(t('fileOps.limit.oversized', { n: oversizedGroups.length }))
      }
      if (invalidScaleItemIds.length > 0) {
        limitMsgs.push(t('fileOps.limit.invalidScale', { n: invalidScaleItemIds.length }))
      }
      if (invalidRotationItemIds.length > 0) {
        limitMsgs.push(t('fileOps.limit.invalidRotation', { n: invalidRotationItemIds.length }))
      }

      if (limitMsgs.length > 0) {
        details.push({
          type: 'info',
          title: t('fileOps.limit.title'),
          text: t('fileOps.limit.desc'),
          list: limitMsgs,
        })
      }
    }

    const colorMsgs: string[] = []
    if (saveIssues.invalidColorItemIds.length > 0) {
      colorMsgs.push(t('fileOps.color.invalidColor', { n: saveIssues.invalidColorItemIds.length }))
    }
    if (saveIssues.conflictingColorItemIds.length > 0) {
      colorMsgs.push(
        t('fileOps.color.conflictingColor', { n: saveIssues.conflictingColorItemIds.length })
      )
    }
    if (colorMsgs.length > 0) {
      details.push({
        type: 'warning',
        title: t('fileOps.color.title'),
        text: t('fileOps.color.desc'),
        list: colorMsgs,
      })
    }

    if (details.length > 0 && !suppressSaveWarning.value) {
      const { confirmed, checked } = await notification.confirmWithCheckbox({
        title: t('fileOps.save.confirmTitle'),
        description: t('fileOps.save.confirmDesc'),
        details: details,
        confirmText: t('fileOps.save.continue'),
        cancelText: t('common.cancel'),
        checkboxLabel: t('fileOps.save.dontShowAgain'),
      })

      if (!confirmed) {
        return null
      }

      if (checked) {
        suppressSaveWarning.value = true
      }
    }

    const outOfBoundsIds = new Set(saveIssues.outOfBoundsItemIds)
    const oversizedGroupIds = new Set(saveIssues.oversizedGroups)
    const invalidRotationIds = new Set(saveIssues.invalidRotationItemIds)

    const gameItems: GameItem[] = items
      .filter((item) => !outOfBoundsIds.has(item.internalId))
      .map((item) => {
        const originalGroupId = item.groupId
        let newGroupId = originalGroupId

        if (originalGroupId > 0 && oversizedGroupIds.has(originalGroupId)) {
          newGroupId = 0
        }

        const finalScale = { ...item.extra.Scale }
        let finalColors = item.extra.ColorMap
        // 保留转成 float32 后合法的原值，仅裁剪服务端会拒绝的缩放。
        if (settingsStore.settings.enableLimitDetection) {
          const furniture = gameDataStore.getFurniture(item.gameId)
          if (furniture) finalColors = cleanFurnitureColors(finalColors, furniture.colors)
          if (furniture?.scaleRange) {
            const [min, max] = getSafeScaleRange(furniture.scaleRange)
            finalScale.X = Math.max(min, Math.min(max, finalScale.X))
            finalScale.Y = Math.max(min, Math.min(max, finalScale.Y))
            finalScale.Z = Math.max(min, Math.min(max, finalScale.Z))
          }
        }

        let finalRotation = { ...item.rotation }
        if (invalidRotationIds.has(item.internalId)) {
          const furniture = gameDataStore.getFurniture(item.gameId)
          if (furniture?.rotationAllowed) {
            if (!furniture.rotationAllowed.x) finalRotation.x = 0
            if (!furniture.rotationAllowed.y) finalRotation.y = 0
          }
        }

        return {
          ...item.extra,
          ItemID: item.gameId,
          InstanceID: item.instanceId,
          GroupID: newGroupId,
          Location: {
            X: item.x,
            Y: item.y,
            Z: item.z,
          },
          Rotation: {
            Roll: finalRotation.x,
            Pitch: finalRotation.y,
            Yaw: finalRotation.z,
          },
          Scale: finalScale,
          ColorMap: finalColors,
        }
      })

    return gameItems
  }

  async function importJSON(): Promise<void> {
    ensureResourcesReady()

    return new Promise((resolve) => {
      const input = document.createElement('input')
      input.type = 'file'
      input.accept = '.json'

      input.onchange = (event: Event) => {
        const target = event.target as HTMLInputElement
        const file = target.files?.[0]

        if (!file) {
          resolve()
          return
        }

        const reader = new FileReader()
        reader.onload = async (e) => {
          const content = e.target?.result as string
          const result = await importGameJSON(content, file.name, file.lastModified)

          if (result.success) {
            console.log(`[FileOps] Successfully imported scheme: ${file.name}`)
            notification.success(result.message)
            preloadActiveSchemeResources()
            if (result.schemeId) schemeHistoryOps.markImported(result.schemeId)
          } else {
            notification.error(
              t('fileOps.import.failed', { reason: result.error || 'Unknown error' })
            )
          }

          resolve()
        }

        reader.onerror = () => {
          notification.error(t('fileOps.import.readFailed'))
          resolve()
        }

        reader.readAsText(file)
      }

      input.click()
    })
  }

  // 方案历史：目录句柄就绪后自动把编辑过的方案落盘到 BuildingMomo/history。
  // 先于 watchOps 创建，好把「导入即备份」的回调传给下面两个工厂。
  const schemeHistoryOps = createSchemeHistoryOps({
    editorStore,
    settingsStore,
    notification,
    t,
    getRootDirHandle: () => watchOps.getRootDirHandle(),
  })
  schemeHistoryOps.start()

  const watchOps = createWatchModeOps({
    editorStore,
    settingsStore,
    notification,
    t,
    ensureResourcesReady,
    preloadActiveSchemeResources,
    prepareDataForSave,
    onSchemeImported: schemeHistoryOps.markImported,
  })

  const archiveOps = createArchiveOps({
    editorStore,
    notification,
    t,
    isWatchActive: () => watchOps.watchState.value.isActive,
    getRootDirHandle: watchOps.getRootDirHandle,
  })

  function duplicateScheme(schemeId: string) {
    const scheme = editorStore.getSchemeById(schemeId)
    if (!scheme) return
    const snapshot = buildArchivedSchemeSnapshot(scheme)
    return editorStore.openArchivedSchemeSnapshot(snapshot, {
      archiveName: t('scheme.copyName', { name: snapshot.name || t('scheme.unnamed') }),
    })
  }

  async function exportJSON(filename?: string): Promise<void> {
    const scheme = editorStore.activeScheme
    if (!scheme?.items.value.length) {
      notification.warning(t('fileOps.export.noData'))
      return
    }

    const gameItems = await prepareDataForSave(scheme)
    if (!gameItems) return

    const jsonString = serializeBuildData(gameItems)
    const blob = new Blob([jsonString], { type: 'application/json' })
    const downloadName =
      filename ?? (await watchOps.resolveManualExportFileName(scheme.filePath.value))
    downloadBlob(blob, downloadName)

    console.log(`[FileOps] Exported ${gameItems.length} items to ${downloadName}`)
  }

  async function startWatchMode() {
    await watchOps.startWatchMode()

    if (watchOps.watchState.value.isActive) {
      await archiveOps.loadArchiveIndex()
    }
  }

  async function restoreWatchModeSilently(): Promise<boolean> {
    const restored = await watchOps.restoreWatchModeSilently()

    if (restored && watchOps.watchState.value.isActive) {
      await archiveOps.loadArchiveIndex()
    }

    return restored
  }

  async function restoreWatchMode(): Promise<boolean> {
    const restored = await watchOps.restoreWatchMode()

    if (restored && watchOps.watchState.value.isActive) {
      await archiveOps.loadArchiveIndex()
    }

    return restored
  }

  const { importFromCode, importFromPublicSchemeCode } = createCodeImportOps({
    editorStore,
    notification,
    t,
    ensureResourcesReady,
    preloadActiveSchemeResources,
    onSchemeImported: schemeHistoryOps.markImported,
  })

  onUnmounted(() => {
    watchOps.cleanup()
    schemeHistoryOps.stop()
  })

  return {
    importJSON,
    importFromCode,
    importFromPublicSchemeCode,
    exportJSON,
    duplicateScheme,
    saveToGame: watchOps.saveToGame,
    isFileSystemAccessSupported,
    watchState: watchOps.watchState,
    canRestoreWatchMode: watchOps.canRestoreWatchMode,
    isRestoringWatchMode: watchOps.isRestoringWatchMode,
    isPickingWatchDirectory: watchOps.isPickingWatchDirectory,
    startWatchMode,
    restoreWatchMode,
    restoreWatchModeSilently,
    stopWatchMode() {
      archiveOps.resetArchive()
      return watchOps.stopWatchMode()
    },
    importFromWatchedFile: watchOps.importFromWatchedFile,
    checkFileUpdate: watchOps.checkFileUpdate,
    schemeHistoryState: schemeHistoryOps.entries,
    schemeHistoryLoading: schemeHistoryOps.isLoading,
    schemeHistoryAvailable: schemeHistoryOps.isDirectoryAvailable,
    loadSchemeHistory: schemeHistoryOps.loadHistoryList,
    openSchemeHistory: schemeHistoryOps.openHistoryFile,
    deleteSchemeHistory: schemeHistoryOps.deleteHistoryFile,
    clearSchemeHistory: schemeHistoryOps.clearHistory,
    archiveState: archiveOps.archiveState,
    loadArchiveIndex: archiveOps.loadArchiveIndex,
    setArchiveGroup: archiveOps.setSelectedGroup,
    getArchiveEntries: archiveOps.getArchiveEntries,
    createArchiveGroup: archiveOps.createGroup,
    renameArchiveGroup: archiveOps.renameGroup,
    deleteArchiveGroup: archiveOps.deleteGroup,
    moveArchiveGroup: archiveOps.moveGroup,
    archiveScheme: archiveOps.archiveScheme,
    openArchiveEntry: archiveOps.openArchiveEntry,
    updateArchiveEntryFromScheme: archiveOps.updateArchiveEntryFromScheme,
    renameArchiveEntry: archiveOps.renameEntry,
    deleteArchiveEntry: archiveOps.deleteEntry,
    moveArchiveEntry: archiveOps.moveEntry,
    moveArchiveEntryToGroup: archiveOps.moveEntryToGroup,
  }
}
