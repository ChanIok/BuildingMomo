import { describe, expect, it, vi } from 'vitest'
import { createWorkbenchTools } from '@/lib/ai/tools'
import { evaluateScript } from '@/lib/ai/scriptRuntime'
import { workbenchFixture } from '../../fixtures/ai'

describe('AI tools: background createScheme, render options, multi-scheme render & help("render")', () => {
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

  it('returns render documentation for api.help("render") and api.help("guide:render")', async () => {
    const res1 = await runCode('return await api.help("render")')
    expect(res1.output.ok).toBe(true)
    expect(JSON.stringify(res1.output.data)).toContain('moundGrass')
    expect(JSON.stringify(res1.output.data)).toContain('todMinute')

    const res2 = await runCode('return await api.help("guide:render")')
    expect(res2.output.ok).toBe(true)
    expect(JSON.stringify(res2.output.data)).toContain('lightingMode')
  })

  it('forwards schemeId-only scene panels, multi-scheme panels, and all render controls while validating inputs', async () => {
    const ok = await runCode(`
      const items = await api.items()
      return await api.render([
        {
          items,
          label: "FG Studio",
          lights: false,
          shadows: true,
          ao: true,
          lightingMode: "studio",
          moundGrass: true,
          background: "#1a2b3c",
        },
        {
          schemeId: "scheme-bg",
          label: "BG Night",
          lights: true,
          shadows: true,
          lightingMode: "home",
          todMinute: 1260,
          moundGrass: false,
          background: "sky",
        },
      ])
    `)
    expect(ok.output.ok).toBe(true)
    expect(ok.host.render).toHaveBeenCalledOnce()
    const [topSchemeId, panels] = vi.mocked(ok.host.render).mock.calls[0]!
    expect(topSchemeId).toBeNull()
    expect(panels).toHaveLength(2)
    expect(panels[0]).toMatchObject({
      label: 'FG Studio',
      schemeId: 'scheme-1',
      lights: false,
      shadows: true,
      ao: true,
      lightingMode: 'studio',
      moundGrass: true,
      background: '#1a2b3c',
    })
    expect(panels[1]).toMatchObject({
      label: 'BG Night',
      schemeId: 'scheme-bg',
      lights: true,
      shadows: true,
      lightingMode: 'home',
      todMinute: 1260,
      moundGrass: false,
      background: 'sky',
    })
    expect(panels[1]!.members).toBeUndefined()

    const badTod = await runCode(
      'await api.render([{ schemeId: "scheme-1", label: "x", todMinute: 1500 }])'
    )
    expect(badTod.output.ok).toBe(false)
    expect(badTod.output.error?.message).toContain('todMinute')

    const badBg = await runCode(
      'await api.render([{ schemeId: "scheme-1", label: "x", background: "red" }])'
    )
    expect(badBg.output.ok).toBe(false)
    expect(badBg.output.error?.message).toContain('background')

    const badMode = await runCode(
      'await api.render([{ schemeId: "scheme-1", label: "x", lightingMode: "neon" }])'
    )
    expect(badMode.output.ok).toBe(false)
    expect(badMode.output.error?.message).toContain('lightingMode')

    const badAtlas = await runCode(
      'await api.render([{ kind: "atlas", gameIds: [1170000010], label: "a", shadows: true }])'
    )
    expect(badAtlas.output.ok).toBe(false)
    expect(badAtlas.output.error?.message).toContain('atlas only accepts')
  })
})
