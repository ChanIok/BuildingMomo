export const WORKSPACE_WRITER_LOCK_NAME = 'building-momo:workspace-writer'

const DEFAULT_YIELD_TIMEOUT_MS = 1500
const TAKEOVER_RETRY_INTERVAL_MS = 400

export type WorkspaceTabOwnershipState = 'idle' | 'owner' | 'paused'

export type WorkspaceTabLockAcquireResult = 'acquired' | 'conflict'

export type WorkspaceTabLockTakeoverResult = 'acquired' | 'cancelled'

export interface WorkspaceTabLockMessage {
  type: 'yield-request'
  requesterId: string
}

export interface WorkspaceTabLockChannel {
  postMessage(message: WorkspaceTabLockMessage): void
  addEventListener(
    type: 'message',
    listener: (event: MessageEvent<WorkspaceTabLockMessage>) => void
  ): void
  removeEventListener(
    type: 'message',
    listener: (event: MessageEvent<WorkspaceTabLockMessage>) => void
  ): void
  close(): void
}

export interface WorkspaceTabLockOptions {
  tabId?: string
  lockName?: string
  locks?: Pick<LockManager, 'request'> | null
  createChannel?: (name: string) => WorkspaceTabLockChannel | null
  yieldTimeoutMs?: number
  takeoverRetryIntervalMs?: number
  onBeforeYield?: () => void | Promise<void>
  onYielded?: () => void
  onSuspend?: () => void
}

export interface WorkspaceTabLock {
  getState(): WorkspaceTabOwnershipState
  getEpoch(): number
  isOwnerEpoch(epoch: number): boolean
  tryAcquireInitial(): Promise<WorkspaceTabLockAcquireResult>
  takeOver(): Promise<WorkspaceTabLockTakeoverResult>
  release(): void
  dispose(): void
}

function createId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  return (error as { name?: unknown }).name === 'AbortError'
}

async function runWithTimeout(fn: () => void | Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    await Promise.race([
      Promise.resolve().then(fn),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
      }),
    ])
  } catch {
    // 移交前刷盘失败或超时不应阻塞目标标签页接管写入锁。
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

/**
 * 基于 Web Locks API 与 BroadcastChannel 的多标签页单写者锁。
 * - Web Locks 保证标签页关闭、刷新或崩溃时由浏览器自动释放锁，无陈旧锁残留。
 * - 单调递增的 epoch 对异步接管过程做代际围栏，避免过期的接管协程继续提交写入。
 * - BroadcastChannel 负责通知当前写者刷盘并让出锁，并周期重试以处理多标签页竞争。
 * - 在无 navigator.locks 的单测环境中退化为无锁直通（acquired）。
 */
export function createWorkspaceTabLock(options: WorkspaceTabLockOptions = {}): WorkspaceTabLock {
  const tabId = options.tabId ?? createId()
  const lockName = options.lockName ?? WORKSPACE_WRITER_LOCK_NAME
  const yieldTimeoutMs = options.yieldTimeoutMs ?? DEFAULT_YIELD_TIMEOUT_MS
  const retryIntervalMs = options.takeoverRetryIntervalMs ?? TAKEOVER_RETRY_INTERVAL_MS
  const locks = options.locks !== undefined ? options.locks : (globalThis.navigator?.locks ?? null)

  const channel: WorkspaceTabLockChannel | null =
    options.createChannel !== undefined
      ? options.createChannel(lockName)
      : locks && typeof BroadcastChannel !== 'undefined'
        ? (new BroadcastChannel(lockName) as unknown as WorkspaceTabLockChannel)
        : null

  let state: WorkspaceTabOwnershipState = 'idle'
  let currentEpoch = 0
  let disposed = false
  let yielding = false
  let yieldRequestedWhileQueued = false
  let releaseHeldLock: (() => void) | null = null
  let pendingTakeOver: Promise<WorkspaceTabLockTakeoverResult> | null = null
  let pendingTakeOverAbort: AbortController | null = null

  function setState(next: WorkspaceTabOwnershipState): void {
    if (state === next) return
    state = next
    currentEpoch += 1
  }

  function releaseCurrentLock(): void {
    const release = releaseHeldLock
    releaseHeldLock = null
    release?.()
  }

  function holdAcquiredLock(): Promise<void> {
    return new Promise<void>((resolveLock) => {
      releaseHeldLock = () => {
        releaseHeldLock = null
        resolveLock()
      }
    })
  }

  function postYieldRequest(): void {
    try {
      channel?.postMessage({
        type: 'yield-request',
        requesterId: tabId,
      })
    } catch {
      // 即使广播通道关闭，排队的 Web Lock 仍会在前持有者关闭或释放后自动授予。
    }
  }

  async function handleYieldRequest(): Promise<void> {
    if (disposed || yielding || state !== 'owner') return

    const yieldEpoch = currentEpoch
    yielding = true
    let yieldedCurrentEpoch = false
    try {
      if (options.onBeforeYield) {
        await runWithTimeout(options.onBeforeYield, yieldTimeoutMs)
      }
    } finally {
      yielding = false
      if (!disposed && currentEpoch === yieldEpoch) {
        setState('paused')
        releaseCurrentLock()
        yieldedCurrentEpoch = true
      }
    }

    if (!disposed && yieldedCurrentEpoch) {
      options.onYielded?.()
    }
  }

  const onChannelMessage = (event: MessageEvent<WorkspaceTabLockMessage>) => {
    if (disposed) return
    const message = event.data
    if (!message || message.type !== 'yield-request') return
    if (message.requesterId === tabId) return

    if (state === 'owner') {
      void handleYieldRequest()
      return
    }
    if (pendingTakeOver !== null) {
      yieldRequestedWhileQueued = true
    }
  }

  channel?.addEventListener('message', onChannelMessage)

  function handleSuspend(): void {
    if (disposed) return
    pendingTakeOverAbort?.abort()
    pendingTakeOverAbort = null
    yieldRequestedWhileQueued = false
    state = 'paused'
    currentEpoch += 1
    releaseCurrentLock()
    options.onSuspend?.()
  }

  const onPageHide = () => {
    handleSuspend()
  }

  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) {
      handleSuspend()
    }
  }

  const hasWindowEvents =
    typeof window !== 'undefined' && typeof window.addEventListener === 'function'
  if (hasWindowEvents) {
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('pageshow', onPageShow)
  }

  async function tryAcquireInitial(): Promise<WorkspaceTabLockAcquireResult> {
    if (disposed) return 'conflict'
    if (state === 'owner') return 'acquired'
    if (!locks) {
      setState('owner')
      return 'acquired'
    }

    return new Promise<WorkspaceTabLockAcquireResult>((resolve) => {
      Promise.resolve(
        locks.request(lockName, { ifAvailable: true }, (lock) => {
          if (!lock || disposed) {
            if (!disposed) setState('paused')
            resolve('conflict')
            return
          }

          setState('owner')
          resolve('acquired')
          return holdAcquiredLock()
        })
      ).catch(() => {
        // 极端环境（如受限沙箱）禁用 Web Locks 时退化为本地可用。
        if (!disposed) setState('owner')
        resolve('acquired')
      })
    })
  }

  function takeOver(): Promise<WorkspaceTabLockTakeoverResult> {
    if (disposed) return Promise.resolve('cancelled')
    if (state === 'owner') return Promise.resolve('acquired')
    if (!locks) {
      setState('owner')
      return Promise.resolve('acquired')
    }
    if (pendingTakeOver) return pendingTakeOver

    const abortController = new AbortController()
    pendingTakeOverAbort = abortController
    yieldRequestedWhileQueued = false

    let retryTimer: ReturnType<typeof setInterval> | null = null
    const stopRetry = () => {
      if (retryTimer !== null) {
        clearInterval(retryTimer)
        retryTimer = null
      }
    }

    const attempt = new Promise<WorkspaceTabLockTakeoverResult>((resolve) => {
      // 先将锁请求排入 Web Locks 队列，再广播让锁请求，避免当前持有者同步让锁时错过接管。
      Promise.resolve(
        locks.request(lockName, { signal: abortController.signal }, () => {
          stopRetry()
          if (pendingTakeOverAbort === abortController) {
            pendingTakeOverAbort = null
          }
          if (disposed || abortController.signal.aborted) {
            resolve('cancelled')
            return
          }

          setState('owner')
          const hold = holdAcquiredLock()
          resolve('acquired')

          // 若本标签页排队期间已有第三标签页请求让锁，在获得锁后尽快响应让渡，防止第三标签页永久挂起。
          if (yieldRequestedWhileQueued) {
            yieldRequestedWhileQueued = false
            queueMicrotask(() => {
              void handleYieldRequest()
            })
          }

          return hold
        })
      ).catch((error) => {
        stopRetry()
        if (pendingTakeOverAbort === abortController) {
          pendingTakeOverAbort = null
        }
        if (disposed || abortController.signal.aborted || isAbortError(error)) {
          resolve('cancelled')
          return
        }
        // 非取消类异常（如受限沙箱禁用 Web Locks）退化为本地可用。
        setState('owner')
        resolve('acquired')
      })

      postYieldRequest()
      if (retryIntervalMs > 0) {
        retryTimer = setInterval(() => {
          if (disposed || abortController.signal.aborted || state === 'owner') {
            stopRetry()
            return
          }
          postYieldRequest()
        }, retryIntervalMs)
      }
    }).finally(() => {
      stopRetry()
      if (pendingTakeOver === attempt) {
        pendingTakeOver = null
      }
      if (pendingTakeOverAbort === abortController) {
        pendingTakeOverAbort = null
      }
    })

    pendingTakeOver = attempt
    return attempt
  }

  function release(): void {
    pendingTakeOverAbort?.abort()
    pendingTakeOverAbort = null
    yieldRequestedWhileQueued = false
    if (state === 'owner') {
      setState('idle')
    }
    releaseCurrentLock()
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    currentEpoch += 1
    if (hasWindowEvents) {
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('pageshow', onPageShow)
    }
    pendingTakeOverAbort?.abort()
    pendingTakeOverAbort = null
    yieldRequestedWhileQueued = false
    state = 'idle'
    releaseCurrentLock()
    channel?.removeEventListener('message', onChannelMessage)
    try {
      channel?.close()
    } catch {
      // Ignore already-closed channel.
    }
  }

  return {
    getState: () => state,
    getEpoch: () => currentEpoch,
    isOwnerEpoch: (epoch: number) => !disposed && state === 'owner' && currentEpoch === epoch,
    tryAcquireInitial,
    takeOver,
    release,
    dispose,
  }
}
