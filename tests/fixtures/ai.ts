import { streamText, type ToolCallPart } from 'ai'
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test'
import { createAgentRunner } from '@/lib/ai/runner'
import type { ModelRequest } from '@/lib/ai/model'
import 'fake-indexeddb/auto'
import { createStore } from 'idb-keyval'
import { vi } from 'vitest'
import { createConversationRepository } from '@/lib/ai/repository'
import { AiError, type ConversationRecords, type EditorHost } from '@/lib/ai/types'
import { analyzeHomeLoad } from '@/lib/scheme/homeLoad'
import { analysisSnapshot } from './sceneAnalysis'

export async function workbenchFixture() {
  const repository = createConversationRepository(
    createStore(`workbench-${crypto.randomUUID()}`, 'records')
  )
  const conversation = await repository.create('House')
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
  let version = 'v1'
  const scene: EditorHost = {
    context: () => ({ schemeId: 'scheme-1', title: 'House' }),
    schemes: () => [{ id: 'scheme-1', name: 'House', active: true, source: 'local', itemCount: 2 }],
    createScheme: vi.fn(async (name?: string) => ({
      id: 'scheme-2',
      name: name ?? 'Untitled',
      active: true,
      source: 'local',
      itemCount: 0,
    })),
    switchScheme: vi.fn(async (schemeId: string) => ({
      id: schemeId,
      name: schemeId === 'scheme-2' ? 'Garden' : 'House',
      active: true,
      source: 'local',
      itemCount: schemeId === 'scheme-2' ? 0 : 2,
    })),
    revision: () => version,
    selection: vi.fn(() => ['a', 'b']),
    structure: () => ({ groups: [], collections: [] }),
    snapshot: vi.fn((_id, members) => {
      const s = analysisSnapshot()
      members ??= s.items.map((i) => i.id)
      if (members.some((id) => !s.items.some((i) => i.id === id))) throw new AiError('scope')
      return { ...s, id: version, items: s.items.filter((i) => members.includes(i.id)) }
    }),
    categories: () => [
      { id: 10, nameZh: '家具', nameEn: 'Furniture', parentId: null, itemCount: 2 },
      { id: 11, nameZh: '座椅', nameEn: 'Chairs', parentId: 10, itemCount: 1 },
      { id: 20, nameZh: '建筑', nameEn: 'Architecture', parentId: null, itemCount: 1 },
    ],
    catalog: () => [
      {
        gameId: 1,
        nameZh: '椅子',
        nameEn: 'Chair',
        categoryId: 11,
        categoryZh: '座椅',
        categoryEn: 'Chairs',
        iconUrl: null,
        sizeCm: [100, 100, 150],
        scaleRange: [0.7, 1.3],
        rotationAllowed: { x: true, y: true, z: true },
        colors: { '1': [1, 2], '2': [1, 3] },
        load: 50,
        localLoad: 3,
        combination: false,
        combinationColorPresets: null,
        tags: ['木质', '框架', '曲面'],
        hiddenFaces: { bottom: ['木质', '平板', '素面', '大理石纹'] },
      },
      {
        gameId: 2,
        nameZh: '飞檐',
        nameEn: 'Eave',
        categoryId: 20,
        categoryZh: '建筑',
        categoryEn: 'Architecture',
        iconUrl: null,
        sizeCm: [200, 120, 80],
        scaleRange: [0.5, 2],
        rotationAllowed: { x: false, y: false, z: true },
        colors: null,
        load: 120,
        localLoad: 6,
        combination: false,
        combinationColorPresets: null,
        tags: ['石材', '曲面', '雕花'],
      },
    ],
    buildArea: () => ({
      loaded: true,
      coordinateSystem: 'world-z-up',
      zRange: { min: -3500, max: 10200 },
      maxGroupSize: 50,
      bounds: { min: { x: -500, y: -500, z: -3500 }, max: { x: 500, y: 500, z: 10200 } },
      polygons: [
        {
          id: 'main',
          bounds: { min: { x: -500, y: -500 }, max: { x: 500, y: 500 } },
          points: [
            { x: -500, y: -500 },
            { x: 500, y: -500 },
            { x: 500, y: 500 },
            { x: -500, y: 500 },
          ],
        },
      ],
    }),
    validate: vi.fn((_schemeId, options) => ({
      ok: true,
      limitDetectionEnabled: true,
      checks: {
        rotation: options?.checkRotation ?? true,
        groupSize: options?.checkGroupSize ?? true,
      },
      buildAreaLoaded: true,
      coordinateChecksSkipped: false,
      totalItems: 2,
      outOfBounds: [],
      oversizedGroups: [],
      invalidScale: [],
      invalidRotation: [],
      invalidColor: [],
      conflictingColor: [],
      duplicates: [],
    })),
    load: vi.fn((options = {}, language = 'zh') => {
      const catalogById = new Map([
        [1, { name: language === 'en' ? 'Chair' : '椅子', load: 50, localLoad: 3 }],
        [2, { name: language === 'en' ? 'Eave' : '飞檐', load: 120, localLoad: 6 }],
        [
          1170000010,
          { name: language === 'en' ? 'Pastoral Floor' : '田园地板', load: 65, localLoad: 2 },
        ],
      ])
      const entries = options.items
        ? options.items.map((item) => ({
            gameId: item.gameId,
            count: item.count,
            dataPosition: item.position
              ? { x: item.position.x, y: -item.position.y, z: item.position.z }
              : null,
          }))
        : analysisSnapshot().items.map((item) => ({
            gameId: item.gameId,
            dataPosition: { x: item.position.x, y: -item.position.y, z: item.position.z },
          }))
      return analyzeHomeLoad(entries, (gameId) => catalogById.get(gameId) ?? null, {
        mode: options.mode,
        scope: options.items ? 'items' : 'scheme',
        maxTotalLoad: options.maxTotalLoad,
        topCells: options.topCells,
        topSpecies: options.topSpecies,
      })
    }),
    camera: vi.fn(() => ({
      projection: 'perspective' as const,
      position: { x: 1000, y: 0, z: 500 },
      forward: { x: -0.894, y: 0, z: -0.447 },
      azimuth: 0,
      elevation: 26.57,
      fov: 45,
      viewMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      projectionMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    })),
    render: vi.fn(async () => ({
      blob: new Blob(['png'], { type: 'image/png' }),
      width: 100,
      height: 100,
      details: {},
    })),
    apply: vi.fn((_schemeId: string, command: unknown) => {
      version = 'v2'
      const kind =
        command && typeof command === 'object' && !Array.isArray(command)
          ? (command as { kind?: unknown }).kind
          : undefined
      return {
        ok: true,
        data: { regroupedItemCount: 2, groups: [{ groupId: 1 }], collections: [] },
        edit: {
          schemeId: 'scheme-1',
          transactionId: 'tx',
          postcondition: 'groups',
          itemIds: kind === 'place' || kind === 'duplicate' ? ['a'] : undefined,
          itemIdGroups: kind === 'duplicate' ? [['a']] : undefined,
        },
      }
    }),
    verify: () => true,
  }
  return {
    repository,
    records,
    scene,
    invalidate: () => {
      version = 'external'
    },
  }
}
export interface ScriptedReply {
  text: string
  toolCalls: ToolCallPart[]
  reasoning?: string
  inputTokens?: number
}

/** Real SDK generation with a scripted provider; runner tests don't mock SDK results. */
export function createScriptedRunner(
  repository: ReturnType<typeof createConversationRepository>,
  script: (request: ModelRequest) => Promise<ScriptedReply>
) {
  return createAgentRunner(repository, (request) =>
    streamText({
      model: new MockLanguageModelV4({
        doStream: async () => {
          const reply = await script(request)
          return {
            stream: simulateReadableStream({
              initialDelayInMs: null,
              chunkDelayInMs: null,
              chunks: [
                ...(reply.reasoning
                  ? [
                      { type: 'reasoning-start' as const, id: 'reasoning' },
                      { type: 'reasoning-delta' as const, id: 'reasoning', delta: reply.reasoning },
                      { type: 'reasoning-end' as const, id: 'reasoning' },
                    ]
                  : []),
                { type: 'text-start', id: 'text' },
                { type: 'text-delta', id: 'text', delta: reply.text },
                { type: 'text-end', id: 'text' },
                ...reply.toolCalls.map((call) => ({ ...call, input: JSON.stringify(call.input) })),
                {
                  type: 'finish',
                  finishReason: {
                    unified: reply.toolCalls.length ? 'tool-calls' : 'stop',
                    raw: reply.toolCalls.length ? 'tool_calls' : 'stop',
                  },
                  usage: {
                    inputTokens: {
                      total: reply.inputTokens ?? 100,
                      noCache: reply.inputTokens ?? 100,
                      cacheRead: 0,
                      cacheWrite: 0,
                    },
                    outputTokens: { total: 10, text: 10, reasoning: 0 },
                  },
                },
              ],
            }),
          }
        },
      }),
      messages: request.messages,
      tools: request.tools,
      toolChoice: request.toolChoice,
      maxOutputTokens: request.maxOutputTokens,
      reasoning: request.connection.reasoning,
      abortSignal: request.abortSignal,
      maxRetries: 0,
      allowSystemInMessages: true,
      experimental_download: async (requests) =>
        Promise.all(
          requests.map(async ({ url }) => ({
            data: new Uint8Array(await (await request.resolveAsset(url.pathname))!.arrayBuffer()),
            mediaType: 'image/png',
          }))
        ),
    })
  )
}
