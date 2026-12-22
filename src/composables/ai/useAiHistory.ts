import { computed, inject } from 'vue'
import { acquireAiExecution, aiExecutionBusy } from '@/lib/ai/executionGate'
import { createConversationRepository } from '@/lib/ai/repository'
import { aiChatKey } from './chatContext'
import { externalAiKey } from './useExternalAi'

export function useAiHistory() {
  const chat = inject(aiChatKey)!
  const external = inject(externalAiKey)!
  const repository = createConversationRepository()
  const busy = computed(
    () =>
      aiExecutionBusy.value ||
      chat.isRunning.value ||
      chat.isLoading.value ||
      external.running.value
  )

  async function clear() {
    if (busy.value) return false
    const release = acquireAiExecution(undefined, { exclusive: true })
    try {
      await repository.clear()
      external.resetHistory()
      await chat.reset()
      return true
    } finally {
      release()
    }
  }

  return { busy, usage: repository.usage, clear }
}
