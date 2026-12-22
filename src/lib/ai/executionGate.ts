import { computed, shallowRef } from 'vue'
import { AiError } from './types'

const activeContexts = shallowRef<ReadonlySet<string>>(new Set())
const exclusiveActive = shallowRef(false)

/** Number of currently running AI executions (internal chats, external MCP contexts, or exclusive barrier). */
export const aiExecutionActiveCount = computed(
  () => activeContexts.value.size + (exclusiveActive.value ? 1 : 0)
)

/** True when any AI execution or exclusive barrier is active. */
export const aiExecutionBusy = computed(() => aiExecutionActiveCount.value > 0)

/** True only when a global exclusive barrier (e.g. clearing all AI history) is active. */
export const aiExecutionExclusive = computed(() => exclusiveActive.value)

export function isAiContextBusy(contextId: string): boolean {
  return exclusiveActive.value || activeContexts.value.has(contextId)
}

export function acquireAiExecution(
  contextId?: string,
  options?: { exclusive?: boolean }
): () => void {
  if (options?.exclusive) {
    if (exclusiveActive.value || activeContexts.value.size > 0) {
      throw new AiError('busy')
    }
    exclusiveActive.value = true
    let released = false
    return () => {
      if (released) return
      released = true
      exclusiveActive.value = false
    }
  }

  if (exclusiveActive.value) {
    throw new AiError('busy')
  }

  const key = contextId ?? `anon:${crypto.randomUUID()}`
  if (activeContexts.value.has(key)) {
    throw new AiError('busy')
  }

  const next = new Set(activeContexts.value)
  next.add(key)
  activeContexts.value = next

  let released = false
  return () => {
    if (released) return
    released = true
    if (!activeContexts.value.has(key)) return
    const updated = new Set(activeContexts.value)
    updated.delete(key)
    activeContexts.value = updated
  }
}
