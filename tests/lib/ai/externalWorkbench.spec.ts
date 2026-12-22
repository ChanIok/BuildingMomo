import { expect, it, vi } from 'vitest'
import { createExternalWorkbench } from '@/lib/ai/externalWorkbench'
import { evaluateScript } from '@/lib/ai/scriptRuntime'
import {
  acquireAiExecution,
  aiExecutionActiveCount,
  aiExecutionBusy,
  isAiContextBusy,
} from '@/lib/ai/executionGate'
import { createScriptedRunner, workbenchFixture } from '../../fixtures/ai'
import { createPolicy } from '@/lib/ai/context'

async function setup() {
  const f = await workbenchFixture()
  const workbench = createExternalWorkbench({
    ...f,
    host: f.scene,
    script: (code, values, call) => evaluateScript(code, values, call),
  })
  const run = (code: string, contextId?: string) =>
    workbench.run({ code, ...(contextId ? { contextId } : {}) }, new AbortController().signal)
  return { ...f, workbench, run }
}

it('persists independent vars, references and records without model messages or requests', async () => {
  const f = await setup()
  const a = await f.run('vars.value="A";vars.selected=await api.selection()')
  const b = await f.run('vars.value="B"')
  expect(a.conversation.id).not.toBe(b.conversation.id)
  expect(a.variables.references).toHaveLength(2)
  expect(b.variables.references).toHaveLength(0)
  const resumed = await f.run('console.log(vars.value,vars.selected.length)', a.conversation.id)
  expect(resumed.tools.at(-1)?.result?.data).toMatchObject({ logs: [['A', 2]] })
  expect((await f.workbench.load(b.conversation.id)).variables.values).toEqual({ value: 'B' })
  expect(resumed.messages).toEqual([])
  expect(await f.repository.requests(a.conversation.id)).toEqual([])
})

it('never falls back for an unknown, deleted or built-in context', async () => {
  const f = await setup()
  await expect(f.run('vars.x=1', 'missing')).rejects.toMatchObject({ code: 'scope' })
  await expect(f.run('vars.x=1', f.records.conversation.id)).rejects.toMatchObject({
    code: 'scope',
  })
  const a = await f.run('vars.x=1')
  await f.workbench.remove(a.conversation.id)
  await expect(f.run('vars.x=2', a.conversation.id)).rejects.toMatchObject({ code: 'scope' })
  expect(aiExecutionBusy.value).toBe(false)
})

it('keeps its default scheme when the active tab changes', async () => {
  const f = await setup()
  const a = await f.run('vars.selected=await api.selection()')
  vi.spyOn(f.scene, 'context').mockReturnValue({ schemeId: 'another', title: 'Other' })
  await f.run('await api.selection()', a.conversation.id)
  expect(f.scene.selection).toHaveBeenLastCalledWith('scheme-1')
  const b = await f.run('await api.selection()')
  expect(b.conversation.external?.schemeId).toBe('another')
  expect(f.scene.selection).toHaveBeenLastCalledWith('another')
})

it('shares actual edits but rejects stale furniture from the other task until refreshed', async () => {
  const f = await setup()
  const a = await f.run('vars.selected=await api.selection()')
  await f.run('await api.organize([{name:"B",items:await api.selection()}])')
  const stale = await f.run(
    'await api.organize([{name:"A",items:vars.selected}])',
    a.conversation.id
  )
  expect(stale.tools.at(-1)?.result?.error).toMatchObject({ code: 'stale' })
  expect(f.scene.apply).toHaveBeenCalledOnce()
  const next = await f.run(
    'vars.selected=await api.refresh(vars.selected);await api.organize([{name:"A",items:vars.selected}])',
    a.conversation.id
  )
  expect(next.tools.at(-1)?.state).toBe('succeeded')
  expect(f.scene.apply).toHaveBeenCalledTimes(2)
})

it('retains completed edits and old vars after a later script failure', async () => {
  const f = await setup()
  const a = await f.run('vars.keep=1')
  const next = await f.run(
    'await api.organize([{name:"Roof",items:await api.selection()}]);vars.keep=2;throw Error("later")',
    a.conversation.id
  )
  expect(next.variables.values).toEqual({ keep: 1 })
  expect(next.tools.at(-1)).toMatchObject({ state: 'failed', edits: [{ state: 'succeeded' }] })
  const restored = await f.workbench.load(a.conversation.id)
  expect(restored.tools.at(-1)?.edits[0]?.state).toBe('succeeded')
  expect(f.scene.apply).toHaveBeenCalledOnce()
})

it('recovers prepared edits without replaying and requires user acknowledgement for writes', async () => {
  const f = await setup()
  const a = await f.run('vars.selected=await api.selection()')
  const tool = {
    ...a.tools[0]!,
    state: 'prepared' as const,
    edits: [{ id: 'uncertain', schemeId: 'scheme-1', state: 'prepared' as const, input: {} }],
  }
  await f.repository.save(a.conversation, [tool])
  const restored = await f.workbench.load(a.conversation.id)
  expect(restored.tools[0]?.state).toBe('uncertain')
  expect(f.scene.apply).not.toHaveBeenCalled()
  const next = await f.run(
    'await api.organize([{name:"Roof",items:vars.selected}])',
    a.conversation.id
  )
  expect(next.tools.at(-1)?.result?.error).toMatchObject({ code: 'uncertain_edit' })
  await f.workbench.acknowledge(a.conversation.id, 'Checked the scene')
  await f.run('await api.organize([{name:"Roof",items:vars.selected}])', a.conversation.id)
  expect(f.scene.apply).toHaveBeenCalledOnce()
})

it('runs multiple external contexts and the built-in runner concurrently while guarding same-context reentry and exclusive barriers', async () => {
  const f = await workbenchFixture()
  const resolvers = new Map<string, () => void>()
  const workbench = createExternalWorkbench({
    repository: f.repository,
    host: f.scene,
    script: (code, values, _call, signal) =>
      new Promise((resolve) => {
        const finish = () => resolve({ ok: true, values: { ...values }, logs: [[code]] })
        resolvers.set(code, finish)
        signal.addEventListener(
          'abort',
          () => resolve({ ok: false, logs: [], error: { code: 'cancelled', message: 'Stopped' } }),
          { once: true }
        )
      }),
  })

  const ctxB = (await workbench.createContext()).conversation.id
  const ctxC = (await workbench.createContext()).conversation.id
  const ctxIdle = (await workbench.createContext()).conversation.id

  const runB = workbench.run({ code: 'task-b', contextId: ctxB }, new AbortController().signal)
  await vi.waitFor(() => expect(resolvers.has('task-b')).toBe(true))
  expect(aiExecutionBusy.value).toBe(true)
  expect(aiExecutionActiveCount.value).toBe(1)
  expect(isAiContextBusy(ctxB)).toBe(true)
  expect(isAiContextBusy(ctxC)).toBe(false)

  // Re-entering the exact same contextId must still reject with busy.
  await expect(
    workbench.run({ code: 'task-b-dup', contextId: ctxB }, new AbortController().signal)
  ).rejects.toMatchObject({ code: 'busy' })
  await expect(workbench.remove(ctxB)).rejects.toMatchObject({ code: 'busy' })

  // A different external contextId (ctxC) runs concurrently without busy.
  const runC = workbench.run({ code: 'task-c', contextId: ctxC }, new AbortController().signal)
  await vi.waitFor(() => expect(resolvers.has('task-c')).toBe(true))
  expect(aiExecutionActiveCount.value).toBe(2)

  // Deleting an unrelated idle context succeeds while ctxB & ctxC run.
  await workbench.remove(ctxIdle)

  // Exclusive global barrier (e.g. clear all AI history) must reject while any context runs.
  expect(() => acquireAiExecution(undefined, { exclusive: true })).toThrow(/busy/)

  // Built-in runner runs concurrently alongside external contexts.
  const generate = vi.fn(async () => ({ text: 'Done', toolCalls: [] }))
  await createScriptedRunner(f.repository, generate).run({
    records: f.records,
    scene: f.scene,
    connection: {
      provider: 'compatible',
      apiUrl: 'https://example.test/v1',
      apiKey: '',
      model: 'm',
    },
    policy: createPolicy(16000, 4000),
    system: '',
    onChange: () => {},
    onProgress: () => {},
  })
  expect(generate).toHaveBeenCalledOnce()

  // Stopping only ctxB leaves ctxC alive; resolving ctxC completes cleanly.
  await workbench.stop(ctxB)
  expect((await runB).tools.at(-1)?.state).toBe('interrupted')
  expect(isAiContextBusy(ctxB)).toBe(false)
  expect(isAiContextBusy(ctxC)).toBe(true)

  resolvers.get('task-c')!()
  expect((await runC).tools.at(-1)?.state).toBe('succeeded')
  expect(aiExecutionBusy.value).toBe(false)
  expect(aiExecutionActiveCount.value).toBe(0)

  // Exclusive barrier blocks new contexts until released.
  const releaseExclusive = acquireAiExecution(undefined, { exclusive: true })
  try {
    await expect(
      workbench.run({ code: 'blocked', contextId: ctxB }, new AbortController().signal)
    ).rejects.toMatchObject({ code: 'busy' })
  } finally {
    releaseExclusive()
  }
  expect(aiExecutionBusy.value).toBe(false)
})

it('does not publish new vars or images when the outcome batch fails to save', async () => {
  const f = await setup()
  const a = await f.run('vars.keep=1')
  const save = f.repository.save.bind(f.repository)
  vi.spyOn(f.repository, 'save').mockImplementation((conversation, changed = []) => {
    if (changed.some((record) => 'blob' in record)) throw Error('Storage failed')
    return save(conversation, changed)
  })
  const next = await f.run(
    'vars.keep=2;await api.render([{items:await api.selection(),label:"view"}])',
    a.conversation.id
  )
  expect(next.variables.values).toEqual({ keep: 1 })
  expect(next.tools.at(-1)).toMatchObject({ state: 'interrupted', assets: [] })
})

it('reuses cached records via etag until storage changes externally', async () => {
  const f = await setup()
  const first = await f.run('vars.step=1')
  const loadSpy = vi.spyOn(f.repository, 'load')
  const second = await f.run('vars.step=2', first.conversation.id)
  expect(loadSpy).not.toHaveBeenCalled()
  expect(second.variables.values).toEqual({ step: 2 })
  await f.repository.save(second.conversation)
  const third = await f.run('vars.step=3', first.conversation.id)
  expect(loadSpy).toHaveBeenCalledWith(first.conversation.id)
  expect(third.variables.values).toEqual({ step: 3 })
})

it('compacts dead references without shifting ref IDs and slims external edit records', async () => {
  const f = await setup()
  const first = await f.run('const all=await api.items();vars.first=all[0]')
  expect(first.variables.references).toHaveLength(1)
  expect(first.variables.references[0]).toMatchObject({ ref: 1, internalId: 'a' })
  expect(first.variables.nextRef).toBe(4)
  const second = await f.run(
    'await api.edit([{ref:vars.first.ref,position:{x:1,y:2,z:3}}]);vars.first=(await api.refresh([vars.first]))[0]',
    first.conversation.id
  )
  expect(second.variables.references).toHaveLength(1)
  expect(second.variables.references[0]?.ref).toBe(4)
  expect(second.tools.at(-1)?.edits[0]).toMatchObject({
    input: { kind: 'edit', count: 1 },
  })
  expect(second.tools.at(-1)?.edits[0]?.outcome).toBeUndefined()
})

it('retains logged refs for recent turns and sweeps them once stale and unreferenced', async () => {
  const f = await setup()
  const first = await f.run('const all=await api.items();console.log(all[1])')
  const loggedRef = (first.tools[0]?.result?.data as { logs: [[{ ref: number }]] }).logs[0][0].ref
  expect(first.variables.references.map((r) => r.ref)).toEqual([loggedRef])
  const edited = await f.run(
    `await api.edit([{ref:${loggedRef},position:{x:5,y:6,z:7}}])`,
    first.conversation.id
  )
  expect(edited.tools.at(-1)?.state).toBe('succeeded')
  await f.run('vars.n=1', first.conversation.id)
  await f.run('vars.n=2', first.conversation.id)
  const swept = await f.run('vars.n=3', first.conversation.id)
  expect(swept.variables.references).toEqual([])
})

it('advances nextRef on failed runs, keeps nested refs on furniture objects, and avoids mutating cached records before save', async () => {
  const f = await setup()
  const failed = await f.run('const all=await api.items();console.log(all[0]);throw Error("boom")')
  expect(failed.variables.values).toEqual({})
  expect(failed.variables.references).toEqual([])
  expect(failed.variables.nextRef).toBe(4)

  // Next run must never reuse ref 1 from the failed log; custom nested furniture props stay reachable.
  const nested = await f.run(
    'const all=await api.items();vars.pair={...all[0],neighbor:all[1]}',
    failed.conversation.id
  )
  expect(nested.variables.references.map((r) => r.ref)).toEqual([4, 5])
  const refreshed = await f.run(
    'vars.neighbor=(await api.refresh([vars.pair.neighbor]))[0]',
    failed.conversation.id
  )
  expect(refreshed.tools.at(-1)?.state).toBe('succeeded')

  // Initial save failure on a cached context must not mutate previously published records.
  const beforeTools = refreshed.tools
  const beforeSeq = refreshed.conversation.nextSequence
  vi.spyOn(f.repository, 'save').mockRejectedValueOnce(new Error('Disk full'))
  await expect(f.run('vars.x=1', failed.conversation.id)).rejects.toThrow('Disk full')
  expect(beforeTools).toHaveLength(refreshed.tools.length)
  expect(refreshed.conversation.nextSequence).toBe(beforeSeq)
})

it('rejects live internal chat UUIDs before repository.load and serializes remove/acknowledge against concurrent runs', async () => {
  const f = await setup()
  const internalConv = await f.repository.create('Live Internal Chat')
  await f.repository.save({
    ...internalConv,
    lastRun: { id: 'live-run', state: 'running' },
  })
  const loadSpy = vi.spyOn(f.repository, 'load')

  // Passing a live internal chat UUID must fail on meta check BEFORE calling repository.load (no crash recovery).
  await expect(f.run('vars.x=1', internalConv.id)).rejects.toMatchObject({ code: 'scope' })
  expect(loadSpy).not.toHaveBeenCalledWith(internalConv.id)
  const metaAfter = await f.repository.meta(internalConv.id)
  expect(metaAfter?.lastRun?.state).toBe('running')

  // While remove() is mid-await on storage, concurrent run() on the same contextId must reject with busy.
  const ctx = (await f.workbench.createContext()).conversation.id
  let finishRemove!: () => void
  const origRemove = f.repository.remove.bind(f.repository)
  vi.spyOn(f.repository, 'remove').mockImplementationOnce(async (conv) => {
    await new Promise<void>((resolve) => {
      finishRemove = resolve
    })
    return origRemove(conv)
  })

  const removing = f.workbench.remove(ctx)
  await vi.waitFor(() => expect(finishRemove).toBeTypeOf('function'))
  await expect(f.run('vars.x=2', ctx)).rejects.toMatchObject({ code: 'busy' })
  finishRemove()
  await removing
})
