import type {
  WorkspaceTabLockChannel,
  WorkspaceTabLockMessage,
} from '@/lib/persistence/workspaceTabLock'

interface FakeLockWaiter {
  callback: (lock: Lock | null) => void | Promise<void>
  resolveRequest: (value: unknown) => void
  rejectRequest: (reason?: unknown) => void
}

export function createFakeLockManager(): Pick<LockManager, 'request'> {
  const held = new Map<string, boolean>()
  const queues = new Map<string, FakeLockWaiter[]>()

  function dispatchNext(name: string) {
    if (held.get(name)) return
    const queue = queues.get(name)
    const next = queue?.shift()
    if (!next) return

    held.set(name, true)
    const lock = { name, mode: 'exclusive' } as Lock
    Promise.resolve()
      .then(() => next.callback(lock))
      .then(
        (result) => {
          held.delete(name)
          next.resolveRequest(result)
          dispatchNext(name)
        },
        (error) => {
          held.delete(name)
          next.rejectRequest(error)
          dispatchNext(name)
        }
      )
  }

  return {
    request(name: string, optionsOrCallback: unknown, maybeCallback?: unknown): Promise<any> {
      const hasOptions = typeof optionsOrCallback !== 'function'
      const options = hasOptions ? (optionsOrCallback as LockOptions) : {}
      const callback = (hasOptions ? maybeCallback : optionsOrCallback) as (
        lock: Lock | null
      ) => void | Promise<void>

      if (options.ifAvailable && held.get(name)) {
        return Promise.resolve().then(() => callback(null))
      }

      return new Promise((resolveRequest, rejectRequest) => {
        let queue = queues.get(name)
        if (!queue) {
          queue = []
          queues.set(name, queue)
        }
        queue.push({ callback, resolveRequest, rejectRequest })
        dispatchNext(name)
      })
    },
  }
}

export function createFakeBroadcastHub() {
  const peers = new Set<{
    closed: boolean
    listeners: Set<(event: MessageEvent<WorkspaceTabLockMessage>) => void>
  }>()

  return {
    createChannel: (_name: string): WorkspaceTabLockChannel => {
      const peer = {
        closed: false,
        listeners: new Set<(event: MessageEvent<WorkspaceTabLockMessage>) => void>(),
      }
      peers.add(peer)

      return {
        postMessage(message) {
          if (peer.closed) return
          for (const other of peers) {
            if (other === peer || other.closed) continue
            for (const listener of other.listeners) {
              listener({ data: message } as MessageEvent<WorkspaceTabLockMessage>)
            }
          }
        },
        addEventListener(_type, listener) {
          peer.listeners.add(listener)
        },
        removeEventListener(_type, listener) {
          peer.listeners.delete(listener)
        },
        close() {
          peer.closed = true
          peer.listeners.clear()
          peers.delete(peer)
        },
      }
    },
  }
}
