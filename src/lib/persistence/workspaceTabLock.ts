export const WORKSPACE_WRITER_LOCK_NAME = 'building-momo:workspace-writer'

const DEFAULT_YIELD_TIMEOUT_MS = 1500

export type WorkspaceTabOwnershipState = 'idle' | 'owner' | 'paused'

export type WorkspaceTabLockAcquireResult = 'acquired' | 'conflict'

export interface WorkspaceTabLockMessage {
  type: 'yield-request'
  requesterId: string
  requestId: string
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
  onBeforeYield?: () => void | Promise<void>
  onYielded?: () => void
}

export interface WorkspaceTabLock {
  readonly tabId: string
  getState(): WorkspaceTabOwnershipState
  tryAcquireInitial(): Promise<WorkspaceTabLockAcquireResult>
  takeOver(): Promise<'acquired'>
  release(): void
  dispose(): void
}

function createId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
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
 * - BroadcastChannel 仅负责通知当前写者刷盘并主动让出锁。
 * - 在无 navigator.locks 的单测环境中退化为无锁直通（acquired）。
 */
export function createWorkspaceTabLock(options: WorkspaceTabLockOptions = {}): WorkspaceTabLock {
  const tabId = options.tabId ?? createId()
  const lockName = options.lockName ?? WORKSPACE_WRITER_LOCK_NAME
  const yieldTimeoutMs = options.yieldTimeoutMs ?? DEFAULT_YIELD_TIMEOUT_MS
  const locks =
    options.locks !== undefined
      ? options.locks
      : typeof navigator !== 'undefined' && navigator.locks
        ? navigator.locks
        : null

  const channel: WorkspaceTabLockChannel | null =
    options.createChannel !== undefined
      ? options.createChannel(lockName)
      : locks && typeof BroadcastChannel !== 'undefined'
        ? (new BroadcastChannel(lockName) as unknown as WorkspaceTabLockChannel)
        : null

  let state: WorkspaceTabOwnershipState = 'idle'
  let disposed = false
  let yielding = false
  let releaseHeldLock: (() => void) | null = null
  let pendingTakeOver: Promise<'acquired'> | null = null

  function releaseCurrentLock(): void {
    const release = releaseHeldLock
    releaseHeldLock = null
    release?.()
  }

  async function handleYieldRequest(): Promise<void> {
    if (disposed || yielding || state !== 'owner') return

    yielding = true
    try {
      if (options.onBeforeYield) {
        await runWithTimeout(options.onBeforeYield, yieldTimeoutMs)
      }
    } finally {
      yielding = false
      if (!disposed) {
        state = 'paused'
      }
      releaseCurrentLock()
    }

    if (!disposed) {
      options.onYielded?.()
    }
  }

  const onChannelMessage = (event: MessageEvent<WorkspaceTabLockMessage>) => {
    if (disposed) return
    const message = event.data
    if (!message || message.type !== 'yield-request') return
    if (message.requesterId === tabId) return
    void handleYieldRequest()
  }

  channel?.addEventListener('message', onChannelMessage)

  const onPageHide = () => {
    release()
  }
  const hasWindowListener =
    typeof window !== 'undefined' && typeof window.addEventListener === 'function'
  if (hasWindowListener) {
    window.addEventListener('pagehide', onPageHide)
  }

  async function tryAcquireInitial(): Promise<WorkspaceTabLockAcquireResult> {
    if (disposed) return 'conflict'
    if (state === 'owner') return 'acquired'
    if (!locks) {
      state = 'owner'
      return 'acquired'
    }

    return new Promise<WorkspaceTabLockAcquireResult>((resolve) => {
      let settled = false
      const finish = (result: WorkspaceTabLockAcquireResult) => {
        if (settled) return
        settled = true
        resolve(result)
      }

      Promise.resolve(
        locks.request(lockName, { ifAvailable: true }, (lock) => {
          if (!lock || disposed) {
            if (!disposed) state = 'paused'
            finish('conflict')
            return
          }

          state = 'owner'
          finish('acquired')
          return new Promise<void>((resolveLock) => {
            releaseHeldLock = () => {
              releaseHeldLock = null
              resolveLock()
            }
          })
        })
      ).catch(() => {
        // 极端环境（如受限沙箱）禁用 Web Locks 时退化为本地可用。
        if (!disposed) state = 'owner'
        finish('acquired')
      })
    })
  }

  function takeOver(): Promise<'acquired'> {
    if (disposed || state === 'owner') return Promise.resolve('acquired')
    if (!locks) {
      state = 'owner'
      return Promise.resolve('acquired')
    }
    if (pendingTakeOver) return pendingTakeOver

    const requestId = createId()
    const attempt = new Promise<'acquired'>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        resolve('acquired')
      }

      // 先将锁请求排入 Web Locks 队列，再广播让锁请求，避免当前持有者同步让锁时错过接管。
      Promise.resolve(
        locks.request(lockName, () => {
          if (disposed) {
            finish()
            return
          }

          state = 'owner'
          finish()
          return new Promise<void>((resolveLock) => {
            releaseHeldLock = () => {
              releaseHeldLock = null
              resolveLock()
            }
          })
        })
      ).catch(() => {
        if (!disposed) state = 'owner'
        finish()
      })

      try {
        channel?.postMessage({
          type: 'yield-request',
          requesterId: tabId,
          requestId,
        })
      } catch {
        // 即使广播通道关闭，排队的 Web Lock 仍会在前持有者关闭或释放后自动授予。
      }
    }).finally(() => {
      if (pendingTakeOver === attempt) {
        pendingTakeOver = null
      }
    })

    pendingTakeOver = attempt
    return attempt
  }

  function release(): void {
    if (state === 'owner') {
      state = 'idle'
    }
    releaseCurrentLock()
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    if (hasWindowListener) {
      window.removeEventListener('pagehide', onPageHide)
    }
    release()
    channel?.removeEventListener('message', onChannelMessage)
    try {
      channel?.close()
    } catch {
      // Ignore already-closed channel.
    }
  }

  return {
    tabId,
    getState: () => state,
    tryAcquireInitial,
    takeOver,
    release,
    dispose,
  }
}
