import 'fake-indexeddb/auto'
import { expect, it } from 'vitest'
import { evaluateScript } from '@/lib/ai/scriptRuntime'
import { createWorkbenchTools } from '@/lib/ai/tools'
import { workbenchFixture } from '../../fixtures/ai'
import type { ToolRecord } from '@/lib/ai/types'

const localScript = async (code: string, values: any, call: any) =>
  evaluateScript(code, values, call)

async function setup() {
  const fixture = await workbenchFixture()
  let index = 0
  async function run(code: string) {
    const tool: ToolRecord = {
      id: `tool:${fixture.records.conversation.id}:${index++}`,
      conversationId: fixture.records.conversation.id,
      messageId: 'm',
      providerCallId: 'call',
      name: 'execute_js',
      input: { code },
      state: 'requested',
      assets: [],
      edits: [],
    }
    fixture.records.tools.push(tool)
    const output = await createWorkbenchTools(
      fixture.records,
      fixture.repository,
      fixture.scene,
      'zh',
      localScript
    ).execute(tool, new AbortController().signal)
    const { variables, attachments, ...result } = output
    tool.result = result
    tool.state = output.ok ? 'succeeded' : 'failed'
    await fixture.repository.save(fixture.records.conversation, [
      tool,
      ...(variables ? [variables] : []),
    ])
    if (variables) fixture.records.variables = variables
    return { output, tool }
  }
  return { ...fixture, run }
}

it('gives JS the full furniture catalog with localized names', async () => {
  const f = await setup()
  const { output } = await f.run(
    'const all=await api.catalog({query:"椅子"}); console.log(all.length, all[0].name, all[0].gameId)'
  )
  expect(output.ok).toBe(true)
  expect(output.data).toMatchObject({ logs: [[1, '椅子', 1]] })
})

it('reads live camera metadata without capturing an image and renders viewport panels through api.render', async () => {
  const f = await setup()
  const { output } = await f.run(`
    const cam = await api.camera()
    const board = await api.render([{ kind: 'viewport', label: '当前画布' }])
    console.log(cam.projection, cam.azimuth, board.width, board.height)
  `)
  expect(output.ok).toBe(true)
  expect(output.data).toMatchObject({ logs: [['perspective', 0, 100, 100]] })
  expect(f.scene.camera).toHaveBeenCalledOnce()
  expect(f.scene.render).toHaveBeenCalledWith(
    null,
    [{ label: '当前画布', kind: 'viewport' }],
    expect.any(AbortSignal)
  )
  expect(output.attachments).toHaveLength(1)
})

it('projects edited furniture into an explicit-member command and records one edit', async () => {
  const f = await setup()
  const { output, tool } = await f.run(
    'vars.sel=await api.selection(); vars.sel[0].position.z+=100; await api.edit([vars.sel[0]])'
  )
  expect(output.ok).toBe(true)
  expect(f.scene.apply).toHaveBeenCalledWith(
    'scheme-1',
    {
      kind: 'edit',
      items: [
        {
          itemId: 'a',
          position: { x: 0, y: -20, z: 202 },
          rotation: { x: 0, y: 0, z: 0 },
          scale: { x: 1, y: 1, z: 1 },
          colors: {},
          gameId: 1170000010,
          groupId: 7,
        },
      ],
    },
    'v1'
  )
  expect(tool.edits).toHaveLength(1)
  expect(tool.edits[0]?.state).toBe('succeeded')
})

it('places new furniture on the default scheme with only the required fields', async () => {
  const f = await setup()
  const { output } = await f.run(
    'const placed=await api.place([{gameId:1,position:{x:0,y:0,z:0}}]); console.log(placed[0].ref, placed[0].instanceId)'
  )
  expect(output.ok).toBe(true)
  expect(output.data).toMatchObject({ logs: [[1, 1000]] })
  expect(f.scene.apply).toHaveBeenCalledWith(
    'scheme-1',
    { kind: 'place', items: [{ gameId: 1, position: { x: 0, y: 0, z: 0 } }] },
    'v1'
  )
})

it('routes relative transforms through explicit members and a world pivot', async () => {
  const f = await setup()
  const { output } = await f.run(
    'vars.sel=await api.selection(); await api.rotate(vars.sel,{delta:{x:0,y:0,z:90},pivot:{x:0,y:0,z:0}})'
  )
  expect(output.ok).toBe(true)
  expect(f.scene.apply).toHaveBeenCalledWith(
    'scheme-1',
    {
      kind: 'rotate',
      itemIds: ['a', 'b'],
      delta: { x: 0, y: 0, z: 90 },
      pivot: { x: 0, y: 0, z: 0 },
    },
    'v1'
  )
})

it('filters catalog queries in the host and returns duplicate batches as new refs', async () => {
  const f = await setup()
  const catalog = await f.run(
    'const roofs=await api.catalog({query:"椅子"}); console.log(roofs.length)'
  )
  expect(catalog.output.ok).toBe(true)
  expect(catalog.output.data).toMatchObject({ logs: [[1]] })
  const duplicate = await f.run(
    'vars.sel=await api.selection(); const copies=await api.duplicate(vars.sel,{offsets:[{x:100,y:0,z:0}]}); console.log(copies.length,copies[0].length,copies[0][0].ref)'
  )
  expect(duplicate.output.ok).toBe(true)
  expect(duplicate.output.data).toMatchObject({ logs: [[1, 1, 3]] })
  expect(f.scene.apply).toHaveBeenCalledWith(
    'scheme-1',
    {
      kind: 'duplicate',
      itemIds: ['a', 'b'],
      offsets: [{ x: 100, y: 0, z: 0 }],
    },
    expect.any(String)
  )
})

it('removes furniture by explicit refs', async () => {
  const f = await setup()
  const { output } = await f.run(
    'vars.sel=await api.selection(); await api.remove(vars.sel.slice(0,1))'
  )
  expect(output.ok).toBe(true)
  expect(f.scene.apply).toHaveBeenCalledWith('scheme-1', { kind: 'remove', itemIds: ['a'] }, 'v1')
})

it('rejects edits based on a stale furniture snapshot before any write', async () => {
  const f = await setup()
  await f.run('vars.sel=await api.selection()')
  f.invalidate()
  const { output } = await f.run('await api.edit(vars.sel)')
  expect(output.ok).toBe(false)
  expect(output.error?.code).toBe('stale')
  expect(f.scene.apply).not.toHaveBeenCalled()
})

it('browses categories, paginates catalog by parent category, and renders catalog gameIds atlas', async () => {
  const f = await setup()
  const { output } = await f.run(`
    const cats = await api.categories()
    const inParent = await api.catalog({ categoryId: 10, offset: 0, limit: 10 })
    const atlas = await api.render([{ gameIds: [1, 2], kind: 'atlas' }])
    console.log(cats.length, inParent.map((x) => x.gameId), inParent[0].colors, atlas.width)
  `)
  expect(output.ok).toBe(true)
  expect(output.data).toMatchObject({
    logs: [[3, [1], { '1': [1, 2], '2': [1, 3] }, 100]],
  })
  expect(f.scene.render).toHaveBeenCalledWith(
    null,
    [{ label: '1', kind: 'atlas', gameIds: [1, 2] }],
    expect.any(AbortSignal)
  )
})

it('exposes buildArea with math.inBuildArea, scheme validation, dye placement, and group origin', async () => {
  const f = await setup()
  const { output } = await f.run(`
    const area = await api.buildArea()
    const inside = api.math.inBuildArea({ x: 0, y: 0, z: 100 }, area)
    const outside = api.math.inBuildArea({ x: 1000, y: 0, z: 100 }, area)
    const report = await api.validate()
    const relaxed = await api.validate({ checkRotation: false, checkGroupSize: false })
    const placed = await api.place([{ gameId: 1, position: { x: 0, y: 0, z: 0 }, colors: { 1: 2 } }])
    const sel = await api.selection()
    await api.organize([{ name: '亭子', items: sel, origin: sel[0] }])
    console.log(inside, outside, report.ok, relaxed.checks.rotation, placed.length)
  `)
  expect(output.ok).toBe(true)
  expect(output.data).toMatchObject({ logs: [[true, false, true, false, 1]] })
  expect(f.scene.validate).toHaveBeenNthCalledWith(1, 'scheme-1', undefined)
  expect(f.scene.validate).toHaveBeenNthCalledWith(2, 'scheme-1', {
    checkRotation: false,
    checkGroupSize: false,
  })
  expect(f.scene.apply).toHaveBeenNthCalledWith(
    1,
    'scheme-1',
    { kind: 'place', items: [{ gameId: 1, position: { x: 0, y: 0, z: 0 }, colors: { '1': 2 } }] },
    'v1'
  )
  expect(f.scene.apply).toHaveBeenNthCalledWith(
    2,
    'scheme-1',
    expect.objectContaining({
      groups: [expect.objectContaining({ name: '亭子', originItemId: 'a' })],
    }),
    'v2'
  )
})

it('creates and switches schemes without altering the fixed default scheme', async () => {
  const f = await setup()
  const { output } = await f.run(`
    const before = await api.schemes()
    const created = await api.createScheme('江南园林')
    const switched = await api.switchScheme('scheme-1')
    console.log(before[0].active, before[0].itemCount, created.id, created.name, switched.id)
  `)
  expect(output.ok).toBe(true)
  expect(output.data).toMatchObject({
    logs: [[true, 2, 'scheme-2', '江南园林', 'scheme-1']],
  })
  expect(f.scene.createScheme).toHaveBeenCalledWith('江南园林')
  expect(f.scene.switchScheme).toHaveBeenCalledWith('scheme-1')
})

it('persists compact edit inputs and strips transient itemIds from built-in outcomes while keeping postcondition', async () => {
  const f = await setup()
  const { tool, output } = await f.run(`
    const sel = await api.selection()
    const copies = await api.duplicate(sel, { offsets: [{ x: 100, y: 0, z: 0 }] })
    vars.copied = copies[0]
  `)
  expect(output.ok).toBe(true)
  expect(tool.edits[0]).toMatchObject({
    input: { kind: 'duplicate', count: 2, copies: 1 },
    outcome: { schemeId: 'scheme-1', postcondition: 'groups' },
  })
  expect(tool.edits[0]?.outcome?.itemIds).toBeUndefined()
  expect(tool.edits[0]?.outcome?.itemIdGroups).toBeUndefined()
})

it('retains prior logged refs even when future tool calls are already queued in records.tools', async () => {
  const f = await setup()
  const first = await f.run('const all=await api.items();console.log(all[1])')
  const loggedRef = (first.output.data as { logs: [[{ ref: number }]] }).logs[0][0].ref

  // Simulate runner.ts queueing multiple tool calls before executing them sequentially.
  const makePendingTool = (id: string, code: string) => ({
    id,
    conversationId: f.records.conversation.id,
    messageId: 'm-batch',
    providerCallId: id,
    name: 'execute_js',
    input: { code },
    state: 'requested' as const,
    assets: [],
    edits: [],
  })
  const firstQueued = makePendingTool('tool-batch-1', 'console.log("step1")')
  const secondQueued = makePendingTool('tool-batch-2', 'console.log("step2")')
  const thirdQueued = makePendingTool('tool-batch-3', 'console.log("step3")')
  f.records.tools.push(firstQueued, secondQueued, thirdQueued)

  const out1 = await createWorkbenchTools(
    f.records,
    f.repository,
    f.scene,
    'zh',
    localScript
  ).execute(firstQueued, new AbortController().signal)
  expect(out1.ok).toBe(true)
  expect(out1.variables?.references.map((r) => r.ref)).toContain(loggedRef)
})

it('exposes load values on catalog/items and computes scheme & candidate load reports with math helpers', async () => {
  const f = await setup()
  const { output } = await f.run(`
    const cat = await api.catalog({ gameIds: [1, 2] })
    const items = await api.items()
    const schemeLoad = await api.load({ maxTotalLoad: 350000 })
    const peak = schemeLoad.local.peakCell
    const contributors = items.filter((item) => {
      const c = api.math.homeLoadCell(item.position)
      return c.band === peak.band && Math.abs(c.x - peak.x) <= 2 && Math.abs(c.y - peak.y) <= 2
    })
    const whatIf = await api.load([
      ...items,
      { gameId: 2, position: { x: 0, y: -20, z: 102 }, count: 2 },
    ])
    console.log(
      cat.map((c) => [c.gameId, c.load, c.localLoad]),
      items[0].load,
      items[0].localLoad,
      schemeLoad.totalLoad,
      schemeLoad.maxTotalLoad,
      peak.areaLoad,
      contributors.length,
      whatIf.totalLoad,
      api.math.speciesLoad(65, 3)
    )
  `)
  expect(output.ok).toBe(true)
  // Scheme has two 1170000010 (65 + 33 = 98, localLoad 2 + 2 = 4) and one unknown 999 (0).
  // Adding two gameId=2 (120 + 60 = 180) raises totalLoad to 98 + 180 = 278.
  expect(output.data).toMatchObject({
    logs: [
      [
        [
          [1, 50, 3],
          [2, 120, 6],
        ],
        65,
        2,
        98,
        350000,
        4,
        3,
        278,
        65 + 2 * 33,
      ],
    ],
  })

  const bad = await f.run('await api.load({ maxTotalLoad: 0 })')
  expect(bad.output.ok).toBe(false)
  expect(bad.output.error?.code).toBe('invalid_input')
})

it('filters catalog by visual tags (AND substring across tags and hiddenFaces) and query hits tags', async () => {
  const f = await setup()
  const { output } = await f.run(`
    const marble = await api.catalog({ tags: ['木质', '大理石'] })
    const curved = await api.catalog({ tags: '曲面' })
    const none = await api.catalog({ tags: ['木质', '石材'] })
    const byQuery = await api.catalog({ query: '素面' })
    console.log(
      marble.map((x) => [x.gameId, x.tags, x.hiddenFaces]),
      curved.map((x) => [x.gameId, 'hiddenFaces' in x]),
      none.length,
      byQuery.map((x) => x.gameId)
    )
  `)
  expect(output.ok).toBe(true)
  expect(output.data).toMatchObject({
    logs: [
      [
        [[1, ['木质', '框架', '曲面'], { bottom: ['木质', '平板', '素面', '大理石纹'] }]],
        [
          [1, true],
          [2, false],
        ],
        0,
        [1],
      ],
    ],
  })

  const emptyTags = await f.run('await api.catalog({ tags: [] })')
  expect(emptyTags.output.ok).toBe(false)
  expect(emptyTags.output.error?.code).toBe('invalid_input')
})
