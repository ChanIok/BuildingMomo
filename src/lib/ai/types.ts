import type {
  AssistantModelMessage,
  ModelMessage,
  LanguageModelUsage,
  ToolCallPart,
  TextStreamPart,
  ToolSet,
  CallWarning,
} from 'ai'
import type { AiProvider, AiReasoning } from './connection'

export interface UserImageInput {
  blob: Blob
  width: number
  height: number
}

export interface ImageReference {
  id: string
  width: number
  height: number
  bytes: number
  mediaType?: string
  /** Compact render receipt, retained independently of script return/log output. */
  details?: Record<string, unknown>
}
export interface RequestDiagnostics {
  phase?: 'connecting' | 'waiting' | 'reasoning' | 'text' | 'tool_arguments'
  httpStatus?: number
  firstOutputMs?: number
  finishReason?: string
  usage?: LanguageModelUsage
  toolCalls?: ToolCallPart[]
  warnings?: CallWarning[]
}
export interface Failure {
  code: string
  name: string
}
export type RunState = 'running' | 'completed' | 'interrupted' | 'failed'
export interface Conversation {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  nextSequence: number
  /** Stamped on every storage write so in-memory caches can validate in O(1). */
  etag?: string
  lastRun?: { id: string; state: RunState; error?: Failure; warnings?: CallWarning[] }
  checkpointId?: string
  /** Absent for existing built-in chats. External contexts never contain model messages. */
  external?: { schemeId: string | null }
}
export interface MessageRecord {
  id: string
  conversationId: string
  sequence: number
  runId: string
  role: 'user' | 'assistant'
  /** SDK text/reasoning parts and continuation metadata. Calls live in ToolRecord. */
  content: AssistantModelMessage['content']
  state: 'streaming' | 'complete' | 'interrupted'
  toolIds: string[]
  /** References attached by the user, in insertion order. */
  assets?: ImageReference[]
  acknowledges?: string[]
  source?: { provider: AiProvider; endpoint: string; model: string }
  /** Frozen host facts sent immediately before this assistant attempt, not player input. */
  hostContext?: HostContextRecord
}
/** Text is derived for display/search, never stored as a parallel message representation. */
export function messageText(
  message: Pick<ModelMessage, 'content'>,
  type: 'text' | 'reasoning' = 'text'
) {
  return typeof message.content === 'string'
    ? type === 'text'
      ? message.content
      : ''
    : message.content
        .filter((part) => part.type === type)
        .map((part) => ('text' in part ? part.text : ''))
        .join('')
}
export interface HostContextRecord {
  scene: unknown
  outcomes: { recordId: string; state: string; verification: string }[]
  text: string
  checkpointId?: string
}
export interface ToolResult {
  ok: boolean
  data?: unknown
  error?: { code: string; message: string }
}
export interface EditOutcome {
  schemeId: string
  transactionId?: string
  postcondition: string
  /** Host-only IDs used to materialize newly placed script references. */
  itemIds?: string[]
  itemIdGroups?: string[][]
}
export interface ToolRecord {
  id: string
  conversationId: string
  messageId: string
  providerCallId: string
  name: string
  input: ToolCallPart['input']
  inputError?: string
  providerOptions?: ToolCallPart['providerOptions']
  state: 'requested' | 'prepared' | 'succeeded' | 'failed' | 'interrupted' | 'uncertain'
  result?: ToolResult
  assets: ImageReference[]
  edits: EditRecord[]
}
export interface ImageAttachment {
  imageId: string
  blob: Blob
  width: number
  height: number
  details?: Record<string, unknown>
}
export interface ToolOutput extends ToolResult {
  attachments?: ImageAttachment[]
  variables?: VariablesRecord
  edit?: EditOutcome
}
export interface AssetRecord extends ImageReference {
  conversationId: string
  blob: Blob
}
export interface ContextCheckpoint {
  id: string
  conversationId: string
  throughSequence: number
  text: string
  requestId: string
}
export interface RequestRecord {
  id: string
  conversationId: string
  runId: string
  kind: 'chat' | 'summary'
  startedAt: number
  endedAt?: number
  endpoint: string
  model: string
  provider: AiProvider
  reasoning?: AiReasoning
  maxOutputTokens: number
  /** Actual provider request captured before sending. Image data is replaced with local asset URLs. */
  body?: unknown
  /** Native SDK input events retain incomplete arguments for failed-request diagnostics. */
  toolInput?: Extract<
    TextStreamPart<ToolSet>,
    { type: 'tool-input-start' | 'tool-input-delta' | 'tool-input-end' }
  >[]
  diagnostics: RequestDiagnostics
  estimatedTokens: number
  imageCount?: number
  /** Local estimate at the measured request boundary; actual usage stays in diagnostics. */
  usageBaseline?: { key: string; local: number; sequence: number }
  policy: import('./context').ContextPolicy
  compactionReason?: 'capacity' | 'context_overflow'
  error?: Failure
}
export interface ConversationRecords {
  conversation: Conversation
  messages: MessageRecord[]
  tools: ToolRecord[]
  variables: VariablesRecord
  checkpoint?: ContextCheckpoint
}
export type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
export interface ItemReference {
  /** Monotonic host-assigned ref ID; legacy records without ref fall back to index + 1. */
  ref?: number
  schemeId: string
  internalId: string
  revision: string
}
export interface VariablesRecord {
  id: string
  conversationId: string
  values: Record<string, JsonValue>
  references: ItemReference[]
  /** Next monotonic ref ID to allocate; prevents shifted/reused IDs after compaction. */
  nextRef?: number
}
export interface EditRecord {
  id: string
  state: 'prepared' | 'succeeded' | 'failed' | 'uncertain'
  schemeId: string
  input: unknown
  result?: unknown
  outcome?: EditOutcome
}
export interface ScriptItem {
  ref: number
  instanceId: number
  gameId: number
  name: string | null
  groupId: number
  position: import('@/lib/sceneAnalysis/types').AnalysisVector3
  rotation: import('@/lib/sceneAnalysis/types').AnalysisVector3
  scale: import('@/lib/sceneAnalysis/types').AnalysisVector3
  colors: Record<string, number>
  bounds: import('@/lib/sceneAnalysis/types').AnalysisBounds | null
  load: number
  localLoad: number
}
export interface CatalogCategory {
  id: number
  nameZh: string | null
  nameEn: string | null
  parentId: number | null
  itemCount: number
}
/** 完整物品库目录条目；场景里没有的家具也能被检索到。 */
export type FurnitureHiddenFace = import('@/types/furniture').FurnitureHiddenFace

export interface CatalogEntry {
  gameId: number
  nameZh: string | null
  nameEn: string | null
  categoryId: number | null
  categoryZh: string | null
  categoryEn: string | null
  iconUrl: string | null
  sizeCm: readonly [number, number, number] | null
  scaleRange: readonly [number, number] | null
  rotationAllowed: { x: boolean; y: boolean; z: boolean }
  colors: Record<string, number[]> | null
  load: number
  localLoad: number
  combination: boolean
  combinationColorPresets: number[] | null
  tags?: readonly string[]
  hiddenFaces?: Partial<Record<FurnitureHiddenFace, readonly string[]>>
}
export interface BuildAreaPolygon {
  id: string
  bounds: { min: { x: number; y: number }; max: { x: number; y: number } }
  points: { x: number; y: number }[]
}
export interface BuildAreaInfo {
  loaded: boolean
  coordinateSystem: 'world-z-up'
  zRange: { min: number; max: number }
  maxGroupSize: number
  bounds: {
    min: { x: number; y: number; z: number }
    max: { x: number; y: number; z: number }
  } | null
  polygons: BuildAreaPolygon[]
}
export interface SchemeValidationOptions {
  /** 是否检测游戏内旋转轴限制；省略时跟随编辑器 enableLimitDetection 设置。 */
  checkRotation?: boolean
  /** 是否检测单组 50 件上限；省略时跟随编辑器 enableLimitDetection 设置。 */
  checkGroupSize?: boolean
}
export interface SchemeValidationReport {
  ok: boolean
  limitDetectionEnabled: boolean
  checks: {
    rotation: boolean
    groupSize: boolean
  }
  buildAreaLoaded: boolean
  coordinateChecksSkipped: boolean
  totalItems: number
  outOfBounds: { instanceId: number; gameId: number; reason: 'xy' | 'z' | 'xy+z' }[]
  oversizedGroups: { groupId: number; count: number; max: number }[]
  invalidScale: {
    instanceId: number
    gameId: number
    scale: { x: number; y: number; z: number }
    allowed: [number, number]
  }[]
  invalidRotation: {
    instanceId: number
    gameId: number
    rotation: { x: number; y: number; z: number }
    allowed: { x: boolean; y: boolean; z: boolean }
  }[]
  invalidColor: { instanceId: number; gameId: number }[]
  conflictingColor: { instanceId: number; gameId: number }[]
  duplicates: number[][]
}
export interface LoadCandidateInput {
  gameId: number
  /** 世界空间坐标（world-z-up，cm）；省略时仅计入总负载，不计入局部区块网格。 */
  position?: import('@/lib/sceneAnalysis/types').AnalysisVector3
  count?: number
}
export interface SchemeLoadOptions {
  schemeId?: string
  items?: readonly LoadCandidateInput[]
  mode?: import('@/lib/scheme/homeLoad').HomeLoadMode
  maxTotalLoad?: number
  topCells?: number
  topSpecies?: number
}
export interface RenderPanel {
  label: string
  schemeId?: string
  members?: string[]
  gameIds?: number[]
  kind: 'scene' | 'atlas' | 'viewport'
  focus?: string[]
  todMinute?: number
  camera?: import('@/lib/sceneAnalysis/images').AnalysisCamera
  width?: number
  height?: number
  columns?: number
  color?: string
  labels?: boolean | string[]
}
export interface SchemeSummary {
  id: string
  name: string
  active: boolean
  source: 'local' | 'cloud'
  itemCount: number
}
export interface CreateSchemeOptions {
  activate?: boolean
}
export interface EditorHost {
  context(): { schemeId: string | null; title?: string }
  schemes(): SchemeSummary[]
  createScheme(name?: string, options?: CreateSchemeOptions): Promise<SchemeSummary>
  switchScheme(schemeId: string): Promise<SchemeSummary>
  revision(schemeId: string): string
  selection(schemeId: string): string[]
  structure(schemeId: string): {
    groups: (import('@/lib/scheme/collectionTree').GroupMetadata & {
      originInstanceId: number | null
    })[]
    collections: import('@/lib/scheme/collectionTree').SchemeCollection[]
  }
  snapshot(
    schemeId: string,
    members?: string[]
  ): import('@/lib/sceneAnalysis/types').AnalysisSnapshot
  categories(): CatalogCategory[]
  catalog(): CatalogEntry[]
  buildArea(): BuildAreaInfo
  validate(schemeId: string, options?: SchemeValidationOptions): SchemeValidationReport
  load(
    options?: SchemeLoadOptions,
    language?: string
  ): import('@/lib/scheme/homeLoad').HomeLoadReport
  /** Read the live 3D viewport camera without capturing an image or changing scene state. */
  camera(): import('@/lib/sceneAnalysis/images').ViewportCameraInfo | null
  render(
    schemeId: string | null,
    panels: RenderPanel[],
    signal: AbortSignal
  ): Promise<import('@/lib/sceneAnalysis/images').AnalysisImageOutput>
  apply(schemeId: string, parameters: unknown, version: string): ToolOutput
  verify(edit: EditOutcome): boolean
}

export function conversationImages(records: ConversationRecords) {
  return [
    ...records.messages.flatMap((message) => message.assets ?? []),
    ...records.tools.flatMap((tool) => tool.assets),
  ]
}

export class AiError extends Error {
  readonly code: string
  constructor(code: string, message = code) {
    super(message)
    this.name = 'AiError'
    this.code = code
  }
}
export function assertNotAborted(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
}
export function failure(error: unknown): Failure {
  return {
    code:
      error instanceof AiError
        ? error.code
        : error instanceof Error && error.name === 'AbortError'
          ? 'cancelled'
          : 'unexpected',
    name: error instanceof Error ? error.name : 'UnknownError',
  }
}
