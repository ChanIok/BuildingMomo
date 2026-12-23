import { readonly, ref, type Ref } from 'vue'

const autoSavePausedByOtherTab = ref(false)
const takingOverAutoSave = ref(false)
const hydratingWorkspace = ref(false)
let activeTakeoverHandler: (() => Promise<boolean>) | null = null

/** 当前标签页因其他标签页持有写入锁而暂停自动保存（供 StatusBar 与 schemeHistory 轻量读取，不触发 Worker 初始化）。 */
export const isAutoSavePausedByOtherTab: Readonly<Ref<boolean>> = readonly(autoSavePausedByOtherTab)

/** 当前标签页是否正在执行多标签页自动保存接管流程。 */
export const isTakingOverAutoSave: Readonly<Ref<boolean>> = readonly(takingOverAutoSave)

/** 是否正在将 IndexedDB 快照回灌到内存工作区（供 schemeHistory 等监听器跳过恢复期误标脏）。 */
export const isHydratingWorkspace: Readonly<Ref<boolean>> = readonly(hydratingWorkspace)

export function setWorkspaceTabPaused(paused: boolean): void {
  autoSavePausedByOtherTab.value = paused
}

export function setWorkspaceTabTakingOver(takingOver: boolean): void {
  takingOverAutoSave.value = takingOver
}

export function setWorkspaceHydrating(hydrating: boolean): void {
  hydratingWorkspace.value = hydrating
}

export function bindWorkspaceTakeoverHandler(handler: () => Promise<boolean>): void {
  activeTakeoverHandler = handler
}

export function unbindWorkspaceTakeoverHandler(handler: () => Promise<boolean>): void {
  if (activeTakeoverHandler !== handler) return
  activeTakeoverHandler = null
  autoSavePausedByOtherTab.value = false
  takingOverAutoSave.value = false
  hydratingWorkspace.value = false
}

/** 请求接管工作区自动保存权（供 StatusBar 点击徽章调用）。 */
export async function requestWorkspaceAutoSaveTakeover(): Promise<boolean> {
  if (!activeTakeoverHandler) return false
  return activeTakeoverHandler()
}
