import { readonly, ref, type Ref } from 'vue'

const sharedAutoSavePaused = ref(false)
const sharedTakingOver = ref(false)
let activeHostToken: symbol | null = null
let activeTakeoverHandler: (() => Promise<boolean>) | null = null

/** 当前标签页因其他标签页持有写入锁而暂停自动保存（供 StatusBar 与 schemeHistory 轻量读取，不触发 Worker 初始化）。 */
export const isAutoSavePausedByOtherTab: Readonly<Ref<boolean>> = readonly(sharedAutoSavePaused)

/** 当前标签页是否正在执行多标签页自动保存接管流程。 */
export const isTakingOverAutoSave: Readonly<Ref<boolean>> = readonly(sharedTakingOver)

/** 请求接管工作区自动保存权（供 StatusBar 点击徽章调用）。 */
export async function requestWorkspaceAutoSaveTakeover(): Promise<boolean> {
  if (!activeTakeoverHandler) return false
  return activeTakeoverHandler()
}

export function bindWorkspaceTabStateHost(token: symbol, handler: () => Promise<boolean>): void {
  activeHostToken = token
  activeTakeoverHandler = handler
}

export function syncWorkspaceTabStateHost(
  token: symbol,
  paused: boolean,
  takingOver: boolean
): void {
  if (activeHostToken !== token) return
  sharedAutoSavePaused.value = paused
  sharedTakingOver.value = takingOver
}

export function unbindWorkspaceTabStateHost(token: symbol): void {
  if (activeHostToken !== token) return
  activeHostToken = null
  activeTakeoverHandler = null
  sharedAutoSavePaused.value = false
  sharedTakingOver.value = false
}
