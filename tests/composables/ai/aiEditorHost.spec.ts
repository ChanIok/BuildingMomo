import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { effectScope } from 'vue'
import { Box3, Vector3 } from 'three'
import { useAiEditorHost } from '@/composables/ai/useAiEditorHost'
import { furnitureRender } from '@/composables/renderer/furnitureRenderState'
import { useEditorStore } from '@/stores/editorStore'
import { useGameDataStore } from '@/stores/gameDataStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { makeAppItem } from '../../fixtures/item'
import { analysisInput } from '../../fixtures/sceneAnalysis'
import { createAnalysisSnapshot } from '@/lib/sceneAnalysis/snapshot'
import type { AnalysisCaptureProvider, AnalysisImageOutput } from '@/lib/sceneAnalysis/images'

vi.mock('@/composables/app/useI18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }))
const scopes: ReturnType<typeof effectScope>[] = []
beforeEach(() => {
  vi.stubEnv('VITE_ENABLE_SECURE_MODE', 'true')
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() })
  setActivePinia(createPinia())
  useSettingsStore().isAuthenticated = true
})
afterEach(() => {
  furnitureRender.value = null
  scopes.splice(0).forEach((scope) => scope.stop())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

function setup(options?: Parameters<typeof useAiEditorHost>[0]) {
  const store = useEditorStore()
  store.createScheme('house')
  const scheme = store.activeScheme!
  scheme.items.value = [
    makeAppItem({ internalId: 'a', groupId: 7 }),
    makeAppItem({ internalId: 'b', instanceId: 1001 }),
  ]
  scheme.selectedItemIds.value = new Set(['a'])
  const scope = effectScope()
  scopes.push(scope)
  const { host } = scope.run(() => useAiEditorHost(options))!
  return { store, scheme, host, scope }
}
it('captures selection cheaply per operation, excluding selection and camera from scene revision', () => {
  const { store, scheme, host } = setup(),
    before = host.revision(scheme.id),
    items = scheme.items.value
  const first = host.selection(scheme.id)
  scheme.selectedItemIds.value = new Set(['b'])
  store.triggerSelectionUpdate()
  scheme.viewState.value = { position: [1, 2, 3], target: [0, 0, 0], preset: null, zoom: 1 }
  expect(host.selection(scheme.id)).toEqual(['b'])
  expect(first).toEqual(['a'])
  expect(host.revision(scheme.id)).toBe(before)
  expect(host.snapshot(scheme.id, first).items.map((i) => i.id)).toEqual(['a'])
  expect(scheme.items.value).toBe(items)
  expect(scheme.history.value).toBeUndefined()
})
it.each(['items', 'metadata', 'hidden', 'locked', 'catalog', 'dispose'])(
  'invalidates pending evidence on %s changes',
  (action) => {
    const { store, scheme, host, scope } = setup(),
      version = host.revision(scheme.id)
    if (action === 'items') scheme.items.value = scheme.items.value.map((i) => ({ ...i, x: 10 }))
    if (action === 'metadata')
      scheme.collectionTree.value = {
        nodes: [],
        groups: [{ groupId: 7, name: 'New', collectionId: null, order: 0 }],
      }
    if (action === 'hidden') scheme.hiddenGroupIds.value = new Set([7])
    if (action === 'locked') scheme.lockedGroupIds.value = new Set([7])
    if (action === 'catalog') useGameDataStore().furnitureDBRevision++
    if (action === 'dispose') scope.stop()
    if (action === 'dispose') expect(() => host.revision(scheme.id)).toThrow()
    else expect(host.revision(scheme.id)).not.toBe(version)
  }
)
it('rejects the whole explicit set instead of silently filtering missing/hidden/locked members', () => {
  const { scheme, host } = setup()
  scheme.hiddenGroupIds.value = new Set([7])
  expect(() => host.snapshot(scheme.id, ['a', 'b'])).toThrow(/visible and unlocked/)
  scheme.hiddenGroupIds.value = new Set()
  scheme.lockedGroupIds.value = new Set([7])
  expect(() => host.snapshot(scheme.id, ['a'])).toThrow()
  expect(() => host.snapshot(scheme.id, ['missing', 'b'])).toThrow()
  expect(host.snapshot(scheme.id, ['b']).items).toHaveLength(1)
})
it.each(['abort', 'edit', 'dispose', 'time', 'map'])(
  'rejects a pending capture after %s, before composing or publishing',
  async (action) => {
    let release!: (output: AnalysisImageOutput) => void
    const render = vi.fn(
      () =>
        new Promise<AnalysisImageOutput>((resolve) => {
          release = resolve
        })
    )
    const provider = { render, offscreenRevision: () => useSettingsStore().settings.todMinute }
    const { host, scheme, scope } = setup({ getCaptureProvider: () => provider }),
      controller = new AbortController()
    const run = host.render(
      scheme.id,
      [{ label: 'Only A', kind: 'scene', members: ['a'] }],
      controller.signal
    )
    expect(render).toHaveBeenCalledOnce()
    expect(Object.isFrozen(render.mock.calls[0]?.[0])).toBe(true)
    if (action === 'time') useSettingsStore().settings.todMinute++
    if (action === 'map') scheme.filePath.value = 'WORLDBUILD_test'
    if (action === 'abort') controller.abort()
    if (action === 'edit') scheme.items.value = scheme.items.value.map((i) => ({ ...i, x: 1 }))
    if (action === 'dispose') scope.stop()
    release({ blob: new Blob(['png']), width: 10, height: 10, details: {} })
    if (action === 'abort') await expect(run).rejects.toMatchObject({ name: 'AbortError' })
    else
      await expect(run).rejects.toMatchObject({
        code: action === 'dispose' ? 'cancelled' : 'stale',
      })
    expect(scheme.history.value).toBeUndefined()
  }
)

it('keeps per-scheme data revisions stable across focus and render-policy changes and reads the named scheme', () => {
  const { store, scheme, host } = setup()
  const before = host.revision(scheme.id)
  store.createScheme('Other')
  useSettingsStore().settings.todMinute++
  expect(host.revision(scheme.id)).toBe(before)
  expect(host.selection(scheme.id)).toEqual(['a'])
  expect(host.snapshot(scheme.id).items).toHaveLength(2)
  expect(host.snapshot(scheme.id, []).items).toEqual([])
  expect(host.schemes()).toHaveLength(2)
})

it('renders background scheme scene panels with that scheme’s own items and options without switching viewport', async () => {
  const environment = {
    lightingMode: 'home',
    todMinute: 1320,
    shadows: true,
    furnitureLighting: 'standard',
  }
  const render = vi.fn(async (_snapshot, request) => ({
    ...sceneImage(),
    details: {
      environment,
      renderedItemIds: request.itemIds,
      missingItemIds: [],
    },
  }))
  const provider = { render }
  const { store, scheme, host } = setup({ getCaptureProvider: () => provider })
  const otherId = store.createScheme('Other')
  store.activeScheme!.items.value = [makeAppItem({ internalId: 'a', gameId: 99, x: 500 })]

  // Background scheme renders offscreen with its own gameId/items, never borrowing active scheme's overlapping 'a'.
  const result = await host.render(
    scheme.id,
    [
      {
        label: 'BG Whole',
        todMinute: 1320,
        kind: 'scene',
        schemeId: scheme.id,
      },
    ],
    new AbortController().signal
  )
  expect(store.activeSchemeId).toBe(otherId)
  expect(render).toHaveBeenCalledOnce()
  const [descriptor, request] = render.mock.calls[0]!
  expect(descriptor.items.map((item: { gameId: number }) => item.gameId)).toEqual([
    scheme.items.value[0]!.gameId,
    scheme.items.value[1]!.gameId,
  ])
  expect(request).toMatchObject({
    schemeId: scheme.id,
    itemIds: ['a', 'b'],
    worldBuild: false,
    todMinute: 1320,
  })
  expect(result.details).toMatchObject({
    panels: [
      {
        panel: 1,
        environment,
        schemeId: scheme.id,
      },
    ],
  })
})

it('prefetches unseen background model bounds before snapshotting and supports multi-scheme boards', async () => {
  const env = imageEnvironment()
  const game = useGameDataStore()
  const bgGameId = 222222
  game.furnitureData = {
    1170000010: {
      name_cn: '木箱',
      name_en: 'Crate',
      icon: '',
      size: [100, 100, 100],
      scaleRange: [0.5, 2],
      rotationAllowed: { x: true, y: true, z: true },
      categoryId: 1,
    },
    [bgGameId]: {
      name_cn: '花亭',
      name_en: 'Pavilion',
      icon: '',
      size: [300, 300, 260],
      scaleRange: [0.5, 2],
      rotationAllowed: { x: true, y: true, z: true },
      categoryId: 1,
    },
  }
  game.furnitureDB = new Map([
    [1170000010, { meshes: [{}] } as never],
    [bgGameId, { meshes: [{}] } as never],
  ])

  const loadedBounds = new Map<number, Box3>([
    [1170000010, new Box3(new Vector3(-10, -10, 0), new Vector3(10, 10, 20))],
  ])
  const ensureModelBounds = vi.fn(async (assetIds: readonly number[]) => {
    for (const id of assetIds) {
      loadedBounds.set(id, new Box3(new Vector3(-50, -50, 0), new Vector3(50, 50, 80)))
    }
  })
  const render = vi.fn(async (_snapshot, request) => ({
    ...sceneImage(),
    details: { renderedItemIds: request.itemIds, missingItemIds: [] },
  }))
  const provider = {
    render,
    ensureModelBounds,
    getModelBounds: (id: number) => loadedBounds.get(id) ?? null,
  }
  const { store, scheme, host } = setup({ getCaptureProvider: () => provider })

  const bgSummary = await host.createScheme('BG', { activate: false })
  expect(bgSummary.active).toBe(false)
  expect(store.activeSchemeId).toBe(scheme.id)
  const bgScheme = store.getSchemeById(bgSummary.id)!
  bgScheme.items.value = [makeAppItem({ internalId: 'bg-1', gameId: bgGameId, instanceId: 2001 })]

  const board = await host.render(
    null,
    [
      { label: 'FG', kind: 'scene', schemeId: scheme.id, members: ['a'] },
      { label: 'BG', kind: 'scene', schemeId: bgScheme.id },
    ],
    new AbortController().signal,
    { columns: 2 }
  )
  expect(ensureModelBounds).toHaveBeenCalledWith([bgGameId], expect.any(AbortSignal), bgScheme.id)
  expect(render).toHaveBeenCalledTimes(2)
  expect(render.mock.calls[1]![0].items[0]).toMatchObject({
    itemId: 'bg-1',
    gameId: bgGameId,
    bounds: { source: 'model-aabb' },
  })
  expect(render.mock.calls[1]![0].items[0]?.worldMatrix).toHaveLength(16)
  expect(board.details.panels).toHaveLength(2)
  expect(env.encode).toHaveBeenCalledOnce()
})

it('allows background scheme edits concurrently while foreground sceneVersion advances', async () => {
  const { store, scheme, host } = setup()
  const game = useGameDataStore()
  game.furnitureData = {
    1170000010: {
      name_cn: '木箱',
      name_en: 'Crate',
      icon: '',
      size: [100, 100, 100],
      scaleRange: [0.5, 2],
      rotationAllowed: { x: true, y: true, z: true },
      categoryId: 1,
    },
  }
  game.isInitialized = true

  const bg = await host.createScheme('Background', { activate: false })
  const bgScheme = store.getSchemeById(bg.id)!
  bgScheme.items.value = [makeAppItem({ internalId: 'bg-a', instanceId: 1001, gameId: 1170000010 })]
  const bgRevision = host.revision(bg.id)

  // Foreground edits advance global editor.sceneVersion while background scheme stays untouched.
  scheme.items.value = scheme.items.value.map((item) => ({ ...item, x: item.x + 50 }))
  store.triggerSceneUpdate(scheme)

  const editRes = host.apply(
    bg.id,
    { kind: 'edit', items: [{ itemId: 'bg-a', position: { x: 10, y: 20, z: 30 } }] },
    bgRevision
  )
  expect(editRes.ok).toBe(true)
  expect(bgScheme.items.value[0]?.x).toBe(10)

  const orgRes = host.apply(
    bg.id,
    {
      collections: [],
      groups: [{ id: 'g0', name: 'BG Group', collectionId: null, itemIds: ['bg-a'] }],
    },
    host.revision(bg.id)
  )
  expect(orgRes.ok).toBe(true)
  expect(bgScheme.items.value[0]?.groupId).toBeGreaterThan(0)
})

function imageEnvironment() {
  const context = {
    fillStyle: '',
    font: '',
    textAlign: '',
    fillRect: vi.fn(),
    fillText: vi.fn(),
    drawImage: vi.fn(),
    save() {},
    restore() {},
    translate() {},
    scale() {},
    measureText: (text: string) => ({ width: text.length * 8 }),
  }
  const encode = vi.fn(),
    close = vi.fn()
  const canvases: { width: number; height: number }[] = []
  const createElement = vi.fn(() => {
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => context,
      toBlob(callback: (blob: Blob) => void) {
        encode()
        callback(new Blob([JSON.stringify({ width: canvas.width, height: canvas.height })]))
      },
    }
    canvases.push(canvas)
    return canvas
  })
  vi.stubGlobal('document', { createElement })
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (blob: Blob) => ({ ...JSON.parse(await blob.text()), close }))
  )
  return { context, encode, close, canvases, createElement }
}
const sceneImage = (): AnalysisImageOutput => ({
  blob: new Blob([JSON.stringify({ width: 320, height: 240 })], { type: 'image/webp' }),
  width: 320,
  height: 240,
  details: { renderedItemIds: ['a'], missingItemIds: [], camera: { azimuth: 0 } },
})

it('renders six panels in order into one full-resolution board with matching titles and views', async () => {
  const env = imageEnvironment()
  const render = vi.fn(async (_snapshot, request) => ({
    ...sceneImage(),
    details: {
      renderedItemIds: request.itemIds,
      missingItemIds: [],
      camera: request.camera,
    },
  }))
  const provider = { render }
  const actual = setup({ getCaptureProvider: () => provider })
  const snapshot = vi.spyOn(actual.host, 'snapshot')
  const panels = ['a', 'b'].flatMap((id) =>
    [0, 90, 180].map((azimuth) => ({
      label: `${id} · ${azimuth}`,
      kind: 'scene' as const,
      members: [id],
      camera: { azimuth, elevation: 25 },
      width: 320,
      height: 240,
    }))
  )
  const result = await actual.host.render(actual.scheme.id, panels, new AbortController().signal)
  expect(render).toHaveBeenCalledTimes(6)
  expect(snapshot).toHaveBeenCalledTimes(2)
  expect(render.mock.calls[0]![0]).toBe(render.mock.calls[2]![0])
  expect(render.mock.calls[3]![0]).toBe(render.mock.calls[5]![0])
  expect(render.mock.calls.map(([, request]) => request.itemIds)).toEqual([
    ['a'],
    ['a'],
    ['a'],
    ['b'],
    ['b'],
    ['b'],
  ])
  expect(render.mock.calls.map(([, request]) => request.camera.azimuth)).toEqual([
    0, 90, 180, 0, 90, 180,
  ])
  expect(result).toMatchObject({
    width: 640,
    height: 816,
    details: {
      layout: { mode: 'adaptive', columns: 2 },
      panels: panels.map((p, i) => ({
        panel: i + 1,
        label: p.label,
        requested: 1,
        rendered: 1,
        camera: p.camera,
        width: 320,
        height: 240,
      })),
    },
  })
  expect(env.context.drawImage).toHaveBeenCalledTimes(6)
  expect(env.context.drawImage.mock.calls[5]?.slice(1)).toEqual([320, 576, 320, 240])
  expect(env.context.fillText.mock.calls.map(([text]) => text)).toEqual(
    panels.map((p, i) => `${i + 1} · ${p.label}`)
  )
  expect(env.encode).toHaveBeenCalledOnce()
  expect(env.close).toHaveBeenCalledTimes(6)
})

it('returns the original single scene blob, with panel metadata and no composition work', async () => {
  const env = imageEnvironment(),
    output = sceneImage(),
    provider = { render: vi.fn(async () => output) }
  const { host, scheme } = setup({ getCaptureProvider: () => provider })
  const result = await host.render(
    scheme.id,
    [{ label: 'Selected', kind: 'scene', members: ['a'] }],
    new AbortController().signal
  )
  expect(result.blob).toBe(output.blob)
  expect(result.details).toMatchObject({
    panels: [{ panel: 1, label: 'Selected', requested: 1, rendered: 1, width: 320, height: 240 }],
  })
  expect(env.createElement).not.toHaveBeenCalled()
  expect(env.encode).not.toHaveBeenCalled()
})

it('reads live camera metadata via camera() and captures viewport panels via render()', async () => {
  const getCamera = vi.fn(() => ({
    projection: 'perspective' as const,
    position: { x: 100, y: 0, z: 50 },
    forward: { x: -1, y: 0, z: 0 },
    azimuth: 0,
    elevation: 0,
    fov: 45,
    viewMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    projectionMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  }))
  const captureViewport = vi.fn(async () => ({
    ...sceneImage(),
    details: { camera: { projection: 'perspective' } },
  }))
  const provider = { render: vi.fn(), getCamera, captureViewport }
  const { host, scheme } = setup({ getCaptureProvider: () => provider })

  expect(host.camera()).toMatchObject({ projection: 'perspective', azimuth: 0, fov: 45 })
  expect(getCamera).toHaveBeenCalledOnce()

  const result = await host.render(
    null,
    [{ label: '当前画布', kind: 'viewport' }],
    new AbortController().signal
  )
  expect(captureViewport).toHaveBeenCalledOnce()
  expect(result.details).toMatchObject({
    panels: [{ panel: 1, label: '当前画布', schemeId: scheme.id, revision: expect.any(String) }],
  })
  expect(captureViewport.mock.calls[0]).toHaveLength(1)
})

it('preflights a later inaccessible member set before capturing the first panel', async () => {
  const provider = { render: vi.fn(async () => sceneImage()) }
  const { host, scheme } = setup({ getCaptureProvider: () => provider })
  await expect(
    host.render(
      scheme.id,
      [
        { label: 'Valid', kind: 'scene', members: ['a'] },
        { label: 'Missing', kind: 'scene', members: ['missing'] },
      ],
      new AbortController().signal
    )
  ).rejects.toThrow('Members must exist')
  expect(provider.render).not.toHaveBeenCalled()
})

it('composes scene and atlas panels with atlas columns and adaptive board packing', async () => {
  const env = imageEnvironment(),
    provider = { render: vi.fn(async () => sceneImage()) }
  const { host, scheme } = setup({ getCaptureProvider: () => provider })
  vi.spyOn(host, 'snapshot').mockImplementation((_id, members) => {
    const input = analysisInput()
    return createAnalysisSnapshot({
      ...input,
      itemIds: members ?? input.itemIds,
      getFurniture(id) {
        const furniture = input.getFurniture(id)
        return furniture ? { ...furniture, iconUrl: null } : null
      },
    })
  })
  const result = await host.render(
    scheme.id,
    [
      { label: 'Shape', kind: 'scene', members: ['a'] },
      { label: 'Dictionary', kind: 'atlas', members: ['b'], columns: 1 },
    ],
    new AbortController().signal
  )
  expect(result).toMatchObject({
    width: 279,
    height: 542,
    details: {
      layout: { mode: 'adaptive', columns: 1 },
      panels: [
        { panel: 1, label: 'Shape', rendered: 1 },
        { panel: 2, label: 'Dictionary', labels: [{ gameId: 1170000010, instanceCount: 1 }] },
      ],
    },
  })
  expect(env.canvases).toMatchObject([
    { width: 240, height: 232 },
    { width: 279, height: 542 },
  ])
  expect(provider.render).toHaveBeenCalledOnce()
})

it.each(['abort', 'edit', 'resources'])(
  'discards the whole scene batch after %s, without rendering later panels or encoding a partial board',
  async (action) => {
    const env = imageEnvironment(),
      controller = new AbortController()
    let generation = 0,
      change!: () => void
    const render = vi.fn(async () => {
      if (render.mock.calls.length === 2) change()
      return sceneImage()
    })
    const provider = { render, revision: () => generation }
    const { host, scheme } = setup({ getCaptureProvider: () => provider })
    change = () => {
      if (action === 'abort') controller.abort()
      if (action === 'edit')
        scheme.items.value = scheme.items.value.map((item) => ({ ...item, x: 1 }))
      if (action === 'resources') generation++
    }
    await expect(
      host.render(
        scheme.id,
        [0, 90, 180].map((azimuth) => ({
          kind: 'scene',
          label: String(azimuth),
          members: ['a'],
          camera: { azimuth },
        })),
        controller.signal
      )
    ).rejects.toBeDefined()
    expect(render).toHaveBeenCalledTimes(2)
    expect(env.encode).not.toHaveBeenCalled()
    expect(env.createElement).not.toHaveBeenCalled()
  }
)

it('invalidates viewport capture when active scheme switches mid-capture, while allowing scene render to continue', async () => {
  const env = imageEnvironment()
  let releaseViewport!: (output: AnalysisImageOutput) => void
  const captureViewport = vi.fn(
    () =>
      new Promise<AnalysisImageOutput>((resolve) => {
        releaseViewport = resolve
      })
  )
  const render = vi.fn(async () => sceneImage())
  const provider = { render, captureViewport }
  const { host, scheme, store } = setup({ getCaptureProvider: () => provider })

  const vpRun = host.render(
    null,
    [{ kind: 'viewport', label: 'Live' }],
    new AbortController().signal
  )
  store.createScheme('Switched')
  releaseViewport(sceneImage())
  await expect(vpRun).rejects.toMatchObject({ code: 'stale' })

  // Switching to yet another scheme mid-scene-batch does NOT invalidate the offscreen target scheme.
  let switchedOnce = false
  render.mockImplementation(async () => {
    if (!switchedOnce) {
      switchedOnce = true
      store.createScheme('Third')
    }
    return sceneImage()
  })
  const sceneRun = await host.render(
    scheme.id,
    [
      { kind: 'scene', label: 'V1', members: ['a'], camera: { azimuth: 0 } },
      { kind: 'scene', label: 'V2', members: ['a'], camera: { azimuth: 90 } },
    ],
    new AbortController().signal
  )
  expect(sceneRun.details.panels).toHaveLength(2)
  expect(env.encode).toHaveBeenCalledOnce()
})

it('exposes categories, world-space buildArea, full scheme validate, catalog atlas, and group origins', async () => {
  const env = imageEnvironment()
  const { host, scheme } = setup()
  const game = useGameDataStore()
  game.furnitureCategories = {
    1: { id: 1, name_cn: '园林', name_en: 'Garden', iconId: 1, parentId: null },
    2: { id: 2, name_cn: '假山', name_en: 'Rock', iconId: 2, parentId: 1 },
  }
  game.furnitureData = {
    100: {
      name_cn: '太湖石',
      name_en: 'Taihu Rock',
      icon: '',
      size: [100, 80, 120],
      scaleRange: [0.5, 2],
      rotationAllowed: { x: false, y: false, z: true },
      categoryId: 2,
      colors: { 1: { 1: { idx: 1 }, 2: { idx: 2 } } },
    },
  }
  game.isInitialized = true
  // Data-space square [0..100] x [10..110] -> world-space Y negated to [-110..-10]
  game.buildableAreas = {
    main: [
      [0, 10],
      [100, 10],
      [100, 110],
      [0, 110],
    ],
  }

  expect(host.categories()).toEqual([
    { id: 1, nameZh: '园林', nameEn: 'Garden', parentId: null, itemCount: 1 },
    { id: 2, nameZh: '假山', nameEn: 'Rock', parentId: 1, itemCount: 1 },
  ])
  expect(host.catalog()).toMatchObject([
    { gameId: 100, categoryId: 2, colors: { '1': [1, 2] }, combination: false },
  ])

  const area = host.buildArea()
  expect(area.loaded).toBe(true)
  expect(area.bounds).toEqual({
    min: { x: 0, y: -110, z: -3500 },
    max: { x: 100, y: -10, z: 10200 },
  })

  // Render catalog atlas without a scheme or capture provider
  const atlas = await host.render(
    null,
    [{ label: '山石', kind: 'atlas', gameIds: [100], columns: 1 }],
    new AbortController().signal
  )
  expect(atlas.details).toMatchObject({
    panels: [{ panel: 1, label: '山石', labels: [{ label: 'C1', gameId: 100, nameZh: '太湖石' }] }],
  })
  expect(env.canvases[0]).toMatchObject({ width: 240, height: 232 })

  // Place invalid items to verify validate() reports all violations in real time
  scheme.items.value = [
    makeAppItem({
      internalId: 'ok-1',
      instanceId: 10,
      gameId: 100,
      x: 50,
      y: 50,
      z: 0,
      rotation: { x: 25, y: 0, z: 0 },
      extra: { Scale: { X: 5, Y: 1, Z: 1 }, AttachID: 0, TempInfo: {}, ColorMap: { '1': 19 } },
    }),
    makeAppItem({
      internalId: 'oob-1',
      instanceId: 11,
      gameId: 100,
      x: 500,
      y: 50,
      z: 0,
    }),
  ]
  const report = host.validate(scheme.id)
  expect(report.ok).toBe(false)
  expect(report.checks).toEqual({ rotation: true, groupSize: true })
  expect(report.outOfBounds).toEqual([{ instanceId: 11, gameId: 100, reason: 'xy' }])
  expect(report.invalidScale).toHaveLength(1)
  expect(report.invalidRotation).toHaveLength(1)
  expect(report.invalidColor).toEqual([{ instanceId: 10, gameId: 100 }])

  // When enableLimitDetection is off, rotation & >50 group checks default off, but can be forced on
  const settings = useSettingsStore()
  const oversized = Array.from({ length: 51 }, (_, index) =>
    makeAppItem({
      internalId: `g-${index}`,
      instanceId: 200 + index,
      gameId: 100,
      groupId: 9,
      x: 50,
      y: 50 + index * 0.1,
      z: 0,
      rotation: { x: 20, y: 0, z: 0 },
    })
  )
  scheme.items.value = oversized
  settings.settings.enableLimitDetection = false
  const relaxed = host.validate(scheme.id)
  expect(relaxed.ok).toBe(true)
  expect(relaxed.checks).toEqual({ rotation: false, groupSize: false })
  expect(relaxed.invalidRotation).toEqual([])
  expect(relaxed.oversizedGroups).toEqual([])

  const forced = host.validate(scheme.id, { checkRotation: true, checkGroupSize: true })
  expect(forced.ok).toBe(false)
  expect(forced.checks).toEqual({ rotation: true, groupSize: true })
  expect(forced.invalidRotation).toHaveLength(51)
  expect(forced.oversizedGroups).toEqual([{ groupId: 9, count: 51, max: 50 }])

  // Restore original two items for group origin verification below
  settings.settings.enableLimitDetection = true
  scheme.items.value = [
    makeAppItem({ internalId: 'ok-1', instanceId: 10, gameId: 100, x: 50, y: 50, z: 0 }),
    makeAppItem({ internalId: 'oob-1', instanceId: 11, gameId: 100, x: 500, y: 50, z: 0 }),
  ]

  // Organizing with originItemId exposes originInstanceId in structure()
  host.apply(
    scheme.id,
    {
      collections: [],
      groups: [
        {
          id: 'g0',
          name: '假山组',
          collectionId: null,
          itemIds: ['ok-1', 'oob-1'],
          originItemId: 'ok-1',
        },
      ],
    },
    host.revision(scheme.id)
  )
  expect(host.structure(scheme.id).groups).toMatchObject([{ name: '假山组', originInstanceId: 10 }])
})

it('creates and switches local schemes', async () => {
  const { host, scheme, store } = setup()
  expect(host.schemes()).toEqual([
    { id: scheme.id, name: 'house', active: true, source: 'local', itemCount: 2 },
  ])

  const created = await host.createScheme('园林草稿')
  expect(created).toMatchObject({
    name: '园林草稿',
    active: true,
    source: 'local',
    itemCount: 0,
  })
  expect(store.activeSchemeId).toBe(created.id)
  expect(host.schemes().find((entry) => entry.id === scheme.id)?.active).toBe(false)

  const switched = await host.switchScheme(scheme.id)
  expect(switched).toEqual({
    id: scheme.id,
    name: 'house',
    active: true,
    source: 'local',
    itemCount: 2,
  })
  expect(store.activeSchemeId).toBe(scheme.id)
})

it('waits for model readiness before snapshotting bounds and sampling captureRevision', async () => {
  const gameId = 1170000010
  const game = useGameDataStore()
  game.furnitureData = {
    [gameId]: {
      name_cn: '木箱',
      name_en: 'Crate',
      icon: '',
      size: [100, 100, 100],
      scaleRange: [0.5, 2],
      rotationAllowed: { x: true, y: true, z: true },
      categoryId: 1,
    },
  }
  game.furnitureDB = new Map([[gameId, { meshes: [{}] } as never]])
  let loaded = false
  let generation = 0
  furnitureRender.value = {
    getModelBounds: (id: number) =>
      loaded && id === gameId
        ? new Box3(new Vector3(-10, -10, 0), new Vector3(10, 10, 20))
        : undefined,
  } as never

  const render = vi.fn<AnalysisCaptureProvider['render']>(async () => sceneImage())
  const waitUntilReady = vi.fn<NonNullable<AnalysisCaptureProvider['waitUntilReady']>>(async () => {
    loaded = true
    generation++
  })
  const provider = { render, waitUntilReady, revision: () => generation }
  const { host, scheme } = setup({ getCaptureProvider: () => provider })

  const result = await host.render(
    scheme.id,
    [{ label: 'Cold model', kind: 'scene', members: ['a'] }],
    new AbortController().signal
  )
  expect(waitUntilReady).toHaveBeenCalledWith('scene', expect.any(AbortSignal), {
    remainingMs: 10_000,
  })
  expect(render).toHaveBeenCalledOnce()
  expect(render.mock.calls[0]![2].waitBudget).toBe(waitUntilReady.mock.calls[0]![2])
  const descriptor = render.mock.calls[0]![0]
  expect(descriptor.items[0]).toMatchObject({
    itemId: 'a',
    bounds: { source: 'model-aabb' },
  })
  expect(descriptor.items[0]?.worldMatrix).toHaveLength(16)
  expect(result.details).toMatchObject({ panels: [{ panel: 1, rendered: 1 }] })
})

it('settles the viewport before a mixed board and rejects environment changes during model loading', async () => {
  imageEnvironment()
  let projection = 0
  const provider = {
    render: vi.fn(async () => sceneImage()),
    captureViewport: vi.fn(async () => sceneImage()),
    revision: () => projection,
    offscreenRevision: () => useSettingsStore().settings.todMinute,
    waitUntilReady: vi.fn(async () => {
      projection++
    }),
    ensureModelBounds: vi.fn(async () => {
      projection++
    }),
  }
  const { host, scheme } = setup({ getCaptureProvider: () => provider })
  const render = () =>
    host.render(
      scheme.id,
      [
        { kind: 'viewport', label: 'Live' },
        { kind: 'scene', label: 'Scene', members: ['a'] },
      ],
      new AbortController().signal
    )
  await render()
  expect(provider.waitUntilReady).toHaveBeenCalledWith(
    'viewport',
    expect.any(AbortSignal),
    expect.any(Object)
  )
  provider.ensureModelBounds.mockImplementationOnce(async () => {
    useSettingsStore().settings.todMinute++
  })
  await expect(render()).rejects.toMatchObject({ code: 'stale' })
  expect(provider.captureViewport).toHaveBeenCalledOnce()
  expect(provider.render).toHaveBeenCalledOnce()
})

it.each(['edit', 'provider', 'time'])(
  'rejects as stale when %s changes while waiting for capture readiness',
  async (action) => {
    let release!: () => void
    const render = vi.fn(async () => sceneImage())
    const waitUntilReady = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        })
    )
    let activeProvider: Record<string, unknown> = {
      render,
      waitUntilReady,
      offscreenRevision: () => useSettingsStore().settings.todMinute,
    }
    const { host, scheme } = setup({ getCaptureProvider: () => activeProvider as never })
    const run = host.render(
      scheme.id,
      [{ label: 'A', kind: 'scene', members: ['a'] }],
      new AbortController().signal
    )
    expect(waitUntilReady).toHaveBeenCalledOnce()
    if (action === 'edit')
      scheme.items.value = scheme.items.value.map((item) => ({ ...item, x: 5 }))
    if (action === 'time') useSettingsStore().settings.todMinute++
    if (action === 'provider') activeProvider = { render: vi.fn(), waitUntilReady: vi.fn() }
    release()
    await expect(run).rejects.toMatchObject({ code: 'stale' })
    expect(render).not.toHaveBeenCalled()
  }
)

it('never reuses a revision when a closed scheme ID is reopened', () => {
  const { host, scheme, store } = setup()
  const originalId = scheme.id
  const firstRevision = host.revision(originalId)
  store.closeScheme(originalId)
  store.openArchivedSchemeSnapshot(
    {
      name: 'reopened',
      items: [makeAppItem({ internalId: 'a', instanceId: 1, gameId: 100 })],
      groupOrigins: [],
      collectionTree: { nodes: [], groups: [] },
    },
    { schemeId: originalId }
  )
  const reopenedRevision = host.revision(originalId)
  expect(reopenedRevision).not.toBe(firstRevision)
})

it('calculates full-scheme load (including hidden/locked groups), expands combinations, and detects world mode', () => {
  const { host, scheme } = setup()
  const game = useGameDataStore()
  game.furnitureCategories = {
    1: { id: 1, name_cn: '建筑', name_en: 'Architecture', iconId: 1, parentId: null },
  }
  game.furnitureData = {
    101: {
      name_cn: '石柱',
      name_en: 'Stone Pillar',
      icon: '1',
      size: [100, 100, 300],
      scaleRange: [0.5, 2],
      rotationAllowed: { x: true, y: true, z: true },
      categoryId: 1,
      load: 155,
      localLoad: 8,
    },
    102: {
      name_cn: '雕花灯',
      name_en: 'Carved Lamp',
      icon: '2',
      size: [60, 60, 120],
      scaleRange: [0.8, 1.2],
      rotationAllowed: { x: false, y: false, z: true },
      categoryId: 1,
      load: 90,
      localLoad: 5,
    },
    200: {
      name_cn: '石柱组合',
      name_en: 'Pillar Set',
      icon: '3',
      size: [300, 100, 300],
      scaleRange: [1, 1],
      rotationAllowed: { x: false, y: false, z: true },
      categoryId: 1,
      load: 233,
      localLoad: 21,
      combination: [
        { itemId: 101, position: [-100, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
        { itemId: 101, position: [100, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
        { itemId: 102, position: [0, 0, 900], rotation: [0, 0, 0], scale: [1, 1, 1] },
      ],
    },
  }

  expect(host.catalog()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ gameId: 101, load: 155, localLoad: 8, combination: false }),
      expect.objectContaining({ gameId: 200, load: 233, localLoad: 21, combination: true }),
    ])
  )

  // Lock group 7: snapshot() hides locked items from editable list, while load() still counts them
  scheme.items.value = [
    makeAppItem({ internalId: 'a', instanceId: 1, gameId: 101, groupId: 7, x: 500, y: 200, z: 0 }),
    makeAppItem({ internalId: 'b', instanceId: 2, gameId: 101, groupId: 0, x: 600, y: 200, z: 0 }),
  ]
  scheme.lockedGroupIds.value = new Set([7])

  const islandReport = host.load({ schemeId: scheme.id, maxTotalLoad: 400000 }, 'en')
  expect(islandReport).toMatchObject({
    mode: 'island',
    scope: 'scheme',
    totalFurniture: 2,
    hiddenOrLockedFurniture: 1,
    totalLoad: 155 + 78,
    maxTotalLoad: 400000,
  })
  expect(islandReport.topSpecies[0]?.name).toBe('Stone Pillar')
  expect(islandReport.local?.peakAreaLoad).toBe(16)

  // Expanding combination 200 alongside an existing 101 puts the two combo 101s at repeat cost (78 each)
  // and places 102 at z = 900 cm (band 2) while 101s sit at z = 0 cm (band 1)
  const candidateReport = host.load({
    items: [
      { gameId: 101, position: { x: 0, y: 0, z: 0 } },
      { gameId: 200, position: { x: 0, y: 0, z: 0 } },
    ],
  })
  expect(candidateReport.totalFurniture).toBe(4)
  expect(candidateReport.totalLoad).toBe(155 + 78 + 78 + 90)
  expect(candidateReport.local?.bands[0]?.peakAreaLoad).toBe(24) // 3 x 8 in band 1
  expect(candidateReport.local?.bands[1]?.peakAreaLoad).toBe(5) // 1 x 5 in band 2

  // WorldCraft save paths switch automatically to world mode (maxTotalLoad = 100,000, local = null)
  scheme.filePath.value = 'WORLDBUILD_10001.json'
  const worldReport = host.load({ schemeId: scheme.id })
  expect(worldReport.mode).toBe('world')
  expect(worldReport.maxTotalLoad).toBe(100000)
  expect(worldReport.local).toBeNull()
})

it('uses offscreenRevision for scene panels so unrelated foreground viewport revision bumps do not abort background renders', async () => {
  const env = imageEnvironment()
  let fgRev = 0
  let offRev = 0
  const render = vi.fn(async () => {
    fgRev += 1
    return sceneImage()
  })
  const captureViewport = vi.fn(async () => {
    fgRev += 1
    return sceneImage()
  })
  const provider = {
    render,
    captureViewport,
    revision: () => fgRev,
    offscreenRevision: () => offRev,
  }
  const { host, scheme } = setup({ getCaptureProvider: () => provider })

  // Foreground revision bump mid-scene-render must NOT abort scene panels when offscreenRevision stays stable.
  const okBoard = await host.render(
    scheme.id,
    [
      { kind: 'scene', label: 'A', members: ['a'], camera: { azimuth: 0 } },
      { kind: 'scene', label: 'B', members: ['a'], camera: { azimuth: 90 } },
    ],
    new AbortController().signal
  )
  expect(okBoard.details.panels).toHaveLength(2)
  expect(env.encode).toHaveBeenCalledOnce()

  // Bumping offscreenRevision mid-scene-render DOES abort scene panels.
  render.mockImplementationOnce(async () => {
    offRev += 1
    return sceneImage()
  })
  await expect(
    host.render(
      scheme.id,
      [{ kind: 'scene', label: 'A', members: ['a'], camera: { azimuth: 0 } }],
      new AbortController().signal
    )
  ).rejects.toMatchObject({ code: 'stale' })

  // Bumping foreground revision mid-viewport capture DOES abort viewport panels.
  await expect(
    host.render(null, [{ kind: 'viewport', label: 'Live' }], new AbortController().signal)
  ).rejects.toMatchObject({ code: 'stale' })
})

it('loads furniture tags into gameDataStore and attaches them onto host.catalog() entries', async () => {
  const game = useGameDataStore()
  game.furnitureData = {
    1170001384: {
      name_cn: '石制雕饰展台',
      name_en: 'Stone Pedestal',
      icon: '',
      size: [100, 100, 100],
      scaleRange: [0.5, 2],
      rotationAllowed: { x: true, y: true, z: true },
      categoryId: 1,
    },
  }
  const fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      version: 1,
      items: {
        '1170001384': {
          tags: ['石材', '平板'],
          hiddenFaces: { bottom: ['平板', '素面', '大理石纹'] },
        },
      },
    }),
  }))
  vi.stubGlobal('fetch', fetchMock)

  await game.loadFurnitureTags()
  expect(game.isFurnitureTagsLoaded).toBe(true)

  const { host } = setup()
  const [entry] = host.catalog()
  expect(entry?.tags).toEqual(['石材', '平板'])
  expect(entry?.hiddenFaces).toEqual({ bottom: ['平板', '素面', '大理石纹'] })
})
