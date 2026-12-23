import { z } from 'zod'
import { executeInput } from './toolInputs'
import { executeWorkbenchTool, unresolvedEdits } from './execution'
import { acquireAiExecution, aiExecutionExclusive } from './executionGate'
import type { ConversationRepository } from './repository'
import type { ScriptExecutor } from './scriptClient'
import {
  AiError,
  assertNotAborted,
  failure,
  type ConversationRecords,
  type EditorHost,
  type ToolRecord,
} from './types'

export const externalExecuteInput = executeInput.extend({
  contextId: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Omit only on the first call of a new task. Reuse the returned contextId on every subsequent call.'
    ),
})

interface ActiveExternalTask {
  controller: AbortController
  done: Promise<ConversationRecords>
  contextId?: string
  releaseLock: () => void
}

export function createExternalWorkbench(options: {
  repository: ConversationRepository
  host: EditorHost
  script?: ScriptExecutor
  onChange?: (records: ConversationRecords) => void
}) {
  const { repository, host } = options
  const activeTasks = new Map<string, ActiveExternalTask>()
  const runningByContextId = new Map<string, ActiveExternalTask>()
  const recordsCache = new Map<string, ConversationRecords>()

  const publish = (records: ConversationRecords) => {
    recordsCache.set(records.conversation.id, records)
    options.onChange?.(records)
  }

  async function createContext() {
    const context = host.context()
    const conversation = await repository.create(context.title ?? 'BuildingMomo', {
      schemeId: context.schemeId,
    })
    const records: ConversationRecords = {
      conversation,
      messages: [],
      tools: [],
      variables: {
        id: `vars:${conversation.id}`,
        conversationId: conversation.id,
        values: {},
        references: [],
      },
    }
    records.conversation = await repository.save(conversation, [records.variables])
    publish(records)
    return records
  }

  async function load(contextId: string) {
    // Loading a live record from storage would run crash recovery on a healthy task.
    const cached = recordsCache.get(contextId)
    if (runningByContextId.has(contextId) && cached) return cached
    // Check meta BEFORE repository.load so passing a live internal chat UUID never triggers crash recovery on it.
    const meta = await repository.meta(contextId)
    if (!meta?.external)
      throw new AiError(
        'scope',
        'Unknown external contextId; create a new context by omitting contextId.'
      )
    if (
      cached &&
      meta.etag &&
      meta.etag === cached.conversation.etag &&
      meta.lastRun?.state !== 'running'
    )
      return cached
    const records = await repository.load(contextId)
    if (!records?.conversation.external)
      throw new AiError(
        'scope',
        'Unknown external contextId; create a new context by omitting contextId.'
      )
    return records
  }

  async function execute(
    input: z.infer<typeof externalExecuteInput>,
    signal: AbortSignal,
    language: string,
    task: ActiveExternalTask
  ) {
    assertNotAborted(signal)
    const records = input.contextId ? await load(input.contextId) : await createContext()
    const resolvedContextId = records.conversation.id
    if (!input.contextId) {
      // Promote pending lock to resolvedContextId without dropping active count to 0.
      const releaseResolved = acquireAiExecution(resolvedContextId)
      const releasePending = task.releaseLock
      task.releaseLock = releaseResolved
      releasePending()
    }
    task.contextId = resolvedContextId
    runningByContextId.set(resolvedContextId, task)

    assertNotAborted(signal)
    const runId = crypto.randomUUID()
    const sequence = records.conversation.nextSequence
    const tool: ToolRecord = {
      id: `tool:${resolvedContextId}:${String(sequence).padStart(12, '0')}:000000`,
      conversationId: resolvedContextId,
      messageId: '',
      providerCallId: runId,
      name: 'execute_js',
      input: { code: input.code },
      state: 'requested',
      assets: [],
      edits: [],
    }
    const nextConversation = {
      ...records.conversation,
      nextSequence: sequence + 1,
      lastRun: { id: runId, state: 'running' as const },
    }
    records.conversation = await repository.save(nextConversation, [tool])
    records.tools = [...records.tools, tool]
    publish(records)

    try {
      assertNotAborted(signal)
      await executeWorkbenchTool({
        records,
        repository,
        host,
        tool,
        signal,
        language,
        script: options.script,
        defaultSchemeId: records.conversation.external!.schemeId,
        onChange: () => publish(records),
      })
      records.conversation.lastRun = {
        id: runId,
        state: tool.result?.ok ? 'completed' : signal.aborted ? 'interrupted' : 'failed',
      }
    } catch (error) {
      if (tool.state === 'requested') {
        tool.state = 'interrupted'
        tool.result = {
          ok: false,
          error: {
            code: failure(error).code,
            message: error instanceof Error ? error.message : String(error),
          },
        }
      }
      records.conversation.lastRun = {
        id: runId,
        state: signal.aborted ? 'interrupted' : 'failed',
        error: failure(error),
      }
    }

    records.conversation = await repository.save(records.conversation, [tool])
    publish(records)
    return records
  }

  return {
    async createContext() {
      if (aiExecutionExclusive.value) throw new AiError('busy')
      return createContext()
    },
    load,
    reset() {
      recordsCache.clear()
    },
    async run(value: unknown, signal: AbortSignal, language = 'zh') {
      const input = externalExecuteInput.parse(value)
      if (input.contextId && runningByContextId.has(input.contextId)) {
        throw new AiError('busy')
      }
      const lockKey = input.contextId ?? `pending:${crypto.randomUUID()}`
      const release = acquireAiExecution(lockKey)
      const controller = new AbortController()
      const task: ActiveExternalTask = {
        controller,
        done: null as unknown as Promise<ConversationRecords>,
        contextId: input.contextId,
        releaseLock: release,
      }

      try {
        const done = execute(input, AbortSignal.any([signal, controller.signal]), language, task)
        task.done = done
        activeTasks.set(lockKey, task)
        return await done
      } catch (error) {
        // An uncaught storage failure may leave in-memory records ahead of storage.
        const affectedId = task.contextId ?? input.contextId
        if (affectedId) recordsCache.delete(affectedId)
        throw error
      } finally {
        activeTasks.delete(lockKey)
        if (task.contextId && runningByContextId.get(task.contextId) === task) {
          runningByContextId.delete(task.contextId)
        }
        task.releaseLock()
      }
    },
    async stop(contextId?: string) {
      if (contextId) {
        const task = runningByContextId.get(contextId) ?? activeTasks.get(contextId)
        if (!task) return
        task.controller.abort()
        await task.done.catch(() => {})
        return
      }
      const tasks = [...activeTasks.values()]
      for (const task of tasks) task.controller.abort()
      await Promise.allSettled(tasks.map((task) => task.done))
    },
    async remove(contextId: string) {
      if (runningByContextId.has(contextId)) {
        throw new AiError('busy')
      }
      const release = acquireAiExecution(contextId)
      try {
        const records = await load(contextId)
        await repository.remove(records.conversation)
        recordsCache.delete(contextId)
      } finally {
        release()
      }
    },
    async acknowledge(contextId: string, text: string) {
      if (runningByContextId.has(contextId)) {
        throw new AiError('busy')
      }
      const release = acquireAiExecution(contextId)
      try {
        const records = await load(contextId)
        const next = await repository.append(records.conversation, {
          role: 'user',
          content: text,
          state: 'complete',
          runId: crypto.randomUUID(),
          toolIds: [],
          acknowledges: unresolvedEdits(records).map((edit) => edit.id),
        })
        records.conversation = next.conversation
        records.messages.push(next.message)
        publish(records)
      } finally {
        release()
      }
    },
  }
}
