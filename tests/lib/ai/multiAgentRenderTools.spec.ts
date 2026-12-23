import { describe, expect, it, vi } from 'vitest'
import { createWorkbenchTools, workbenchTools } from '@/lib/ai/tools'
import { evaluateScript } from '@/lib/ai/scriptRuntime'
import { workbenchFixture } from '../../fixtures/ai'

describe('AI tools: background createScheme, render options, multi-scheme render', () => {
  async function runCode(code: string) {
    const f = await workbenchFixture()
    const createSchemeSpy = vi.fn(async (name?: string, options?: { activate?: boolean }) => ({
      id: 'scheme-bg',
      name: name ?? 'Untitled',
      active: options?.activate !== false,
      source: 'local' as const,
      itemCount: 0,
    }))
    f.scene.createScheme = createSchemeSpy
    const tools = createWorkbenchTools(
      f.records,
      f.repository,
      f.scene,
      'zh',
      (script, values, call) => evaluateScript(script, values, call)
    )
    const tool = {
      id: `tool:${crypto.randomUUID()}`,
      conversationId: f.records.conversation.id,
      messageId: 'm1',
      providerCallId: 'c1',
      name: 'execute_js',
      input: { code },
      state: 'requested' as const,
      assets: [],
      edits: [],
    }
    const output = await tools.execute(tool, new AbortController().signal)
    return { output, host: f.scene, createSchemeSpy }
  }

  it('supports createScheme(name, { activate: false }) and object form', async () => {
    const res1 = await runCode('return await api.createScheme("BG Draft", { activate: false })')
    expect(res1.output.ok).toBe(true)
    expect(res1.createSchemeSpy).toHaveBeenCalledWith('BG Draft', { activate: false })

    const res2 = await runCode('return await api.createScheme({ name: "BG2", activate: false })')
    expect(res2.output.ok).toBe(true)
    expect(res2.createSchemeSpy).toHaveBeenCalledWith('BG2', { activate: false })

    const bad = await runCode('return await api.createScheme("Bad", { activate: "no" })')
    expect(bad.output.ok).toBe(false)
    expect(bad.output.error?.message).toContain('activate must be boolean')
  })

  it('includes rendering in execute_js without separate render help topics', async () => {
    const description = workbenchTools.execute_js.description
    expect(description).toContain('api.render(')
    expect(description).toContain('todMinute')
    expect(description).toContain('environment')
    expect(description).not.toContain('api.help("render")')
    for (const topic of ['render', 'guide:render']) {
      const { output } = await runCode('return await api.help("' + topic + '")')
      expect(output.ok).toBe(false)
      expect(output.error?.code).toBe('invalid_input')
    }
  })

  it('forwards schemeId-only scene panels, multi-scheme panels, and rejects removed render controls while validating inputs', async () => {
    const ok = await runCode(`
      const items = await api.items()
      return await api.render([
        {
          items,
        },
        {
          schemeId: "scheme-bg",
          label: "BG Night", todMinute: 0,
        },
      ])
    `)
    expect(ok.output.ok).toBe(true)
    expect(ok.host.render).toHaveBeenCalledOnce()
    const [topSchemeId, panels] = vi.mocked(ok.host.render).mock.calls[0]!
    expect(topSchemeId).toBeNull()
    expect(panels).toHaveLength(2)
    expect(panels[0]).toMatchObject({
      label: '1',
      schemeId: 'scheme-1',
    })
    expect(panels[1]).toMatchObject({
      label: 'BG Night',
      todMinute: 0,
      schemeId: 'scheme-bg',
    })
    expect(panels[1]!.members).toBeUndefined()

    for (const [key, value] of Object.entries({
      lights: true,
      shadows: true,
      ao: true,
      lightingMode: 'home',
      moundGrass: false,
      background: 'sky',
    })) {
      const bad = await runCode(
        `await api.render([{ schemeId: "scheme-1", label: "x", ${key}: ${JSON.stringify(value)} }])`
      )
      expect(bad.output.ok).toBe(false)
      expect(bad.output.error?.message).toContain('Unknown parameter')
      expect(bad.host.render).not.toHaveBeenCalled()
    }
    for (const panel of [
      ...['-1', '1441', 'NaN', 'Infinity', '"720"', 'null'].map(
        (value) => 'schemeId: "s", todMinute: ' + value
      ),
      'kind: "atlas", gameIds: [1170000010], todMinute: 720',
      'kind: "viewport", todMinute: 720',
    ]) {
      const bad = await runCode('await api.render([{label: "x", ' + panel + '}])')
      expect(bad.output.ok).toBe(false)
      expect(bad.host.render).not.toHaveBeenCalled()
    }
    const badAtlas = await runCode(
      'await api.render([{ kind: "atlas", gameIds: [1170000010], label: "a", labels: true }])'
    )
    expect(badAtlas.output.ok).toBe(false)
    expect(badAtlas.output.error?.message).toContain('atlas only accepts')
  })
})
