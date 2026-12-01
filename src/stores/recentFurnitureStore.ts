import { defineStore } from 'pinia'
import { ref, watch } from 'vue'
import { useEditorStore } from './editorStore'
import { useGameDataStore } from './gameDataStore'
import { SLIDE_PATH_GAME_ID } from '@/lib/geometry/slidePath'

/** 会话级快捷入口，不随方案保存，也不参与撤销和云同步。 */
export const useRecentFurnitureStore = defineStore('recentFurniture', () => {
  const editorStore = useEditorStore()
  const gameDataStore = useGameDataStore()
  const recentIds = ref<number[]>([])

  watch(
    [
      () => {
        const scheme = editorStore.activeScheme
        const ids = scheme?.selectedItemIds.value
        return scheme && ids?.size === 1 ? `${scheme.id}:${ids.values().next().value}` : null
      },
      // 家具目录可能晚于恢复的选区加载完成。
      () => gameDataStore.furnitureData,
    ],
    ([selection]) => {
      if (!selection) return
      const id = editorStore.activeScheme?.selectedItemIds.value.values().next().value
      if (!id) return
      const item = editorStore.itemsMap.get(id)
      if (!item || item.gameId === SLIDE_PATH_GAME_ID) return
      const furniture = gameDataStore.getFurniture(item.gameId)
      if (!furniture || furniture.combination || recentIds.value[0] === item.gameId) return

      recentIds.value = [
        item.gameId,
        ...recentIds.value.filter((gameId) => gameId !== item.gameId),
      ].slice(0, 10)
    },
    { immediate: true }
  )

  return { recentIds }
})
