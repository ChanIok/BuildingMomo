export interface PhaseStats {
  count: number
  totalMs: number
  avgMs: number
  minMs: number
  p50Ms: number
  p95Ms: number
  p99Ms: number
  maxMs: number
  lastMs: number
  recentCount: number
}

export type PerfEventDetail = Record<string, number | string | boolean>

export interface PerfEventRecord {
  name: string
  atMs: number
  durationMs?: number
  detail?: PerfEventDetail
}

export interface RenderPerfSnapshot {
  enabled: boolean
  marks: boolean
  uptimeMs: number
  capturedAt: number
  phases: Record<string, PhaseStats>
  counters: Record<string, number>
  events: PerfEventRecord[]
}

export interface RenderPerfDevBridge {
  importJson?: (content: string, name?: string) => Promise<{ success: boolean; error?: string }>
  getState?: () => Record<string, unknown>
  setViewportConfig?: (patch: Record<string, unknown>) => void
  getWebGpuStats?: () => Record<string, unknown> | null
}

export interface RenderProfilerHandle {
  enable: (options?: { marks?: boolean }) => void
  disable: () => void
  reset: () => void
  isEnabled: () => boolean
  snapshot: () => RenderPerfSnapshot
  recordPhase: (name: string, durationMs: number) => void
  incrementCounter: (name: string, delta?: number) => void
  recordEvent: (name: string, durationMs?: number, detail?: PerfEventDetail) => void
  dev?: RenderPerfDevBridge
}

declare global {
  interface Window {
    __bmPerf?: RenderProfilerHandle
  }
}

const RING_CAPACITY = 512
const MAX_EVENTS = 128

interface PhaseBucket {
  ring: Float64Array
  cursor: number
  filled: number
  count: number
  totalMs: number
  minMs: number
  maxMs: number
  lastMs: number
}

let enabled = false
let emitMarks = false
let startedAt = 0
let pendingFirstFrameStart = -1
let pendingFirstFrameSource = ''

const phases = new Map<string, PhaseBucket>()
const counters = new Map<string, number>()
const events: PerfEventRecord[] = []

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

function getOrCreateBucket(name: string): PhaseBucket {
  let bucket = phases.get(name)
  if (bucket) return bucket

  bucket = {
    ring: new Float64Array(RING_CAPACITY),
    cursor: 0,
    filled: 0,
    count: 0,
    totalMs: 0,
    minMs: Infinity,
    maxMs: -Infinity,
    lastMs: 0,
  }
  phases.set(name, bucket)
  return bucket
}

function percentile(sorted: Float64Array, p: number): number {
  const len = sorted.length
  if (len === 0) return 0
  const idx = Math.min(len - 1, Math.max(0, Math.ceil(len * p) - 1))
  return sorted[idx]!
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}

export function isPerfEnabled(): boolean {
  return enabled
}

export function beginPhase(_name: string): number {
  if (!enabled) return -1
  return nowMs()
}

export function endPhase(name: string, startMs: number): number {
  if (startMs < 0) return 0
  const endMs = nowMs()
  const duration = Math.max(0, endMs - startMs)
  recordPhaseInternal(name, duration, startMs, endMs)
  return duration
}

export function recordPhase(name: string, durationMs: number): void {
  if (!enabled || !Number.isFinite(durationMs)) return
  recordPhaseInternal(name, Math.max(0, durationMs))
}

function recordPhaseInternal(
  name: string,
  durationMs: number,
  startMs?: number,
  endMs?: number
): void {
  const bucket = getOrCreateBucket(name)
  bucket.ring[bucket.cursor] = durationMs
  bucket.cursor = (bucket.cursor + 1) % RING_CAPACITY
  if (bucket.filled < RING_CAPACITY) bucket.filled++
  bucket.count++
  bucket.totalMs += durationMs
  bucket.lastMs = durationMs
  if (durationMs < bucket.minMs) bucket.minMs = durationMs
  if (durationMs > bucket.maxMs) bucket.maxMs = durationMs

  if (
    emitMarks &&
    startMs !== undefined &&
    endMs !== undefined &&
    typeof performance !== 'undefined' &&
    typeof performance.measure === 'function'
  ) {
    try {
      performance.measure(`bm:${name}`, { start: startMs, end: endMs })
    } catch {
      // Ignore browsers/environments without object-form performance.measure.
    }
  }
}

export function incrementCounter(name: string, delta = 1): void {
  if (!enabled) return
  counters.set(name, (counters.get(name) ?? 0) + delta)
}

export function recordEvent(name: string, durationMs?: number, detail?: PerfEventDetail): void {
  if (!enabled) return
  const atMs = round3(Math.max(0, nowMs() - startedAt))
  if (events.length >= MAX_EVENTS) events.shift()
  events.push({
    name,
    atMs,
    ...(durationMs !== undefined ? { durationMs: round3(Math.max(0, durationMs)) } : {}),
    ...(detail ? { detail } : {}),
  })
}

export function markPendingFirstFrame(source: string): void {
  if (!enabled) return
  pendingFirstFrameStart = nowMs()
  pendingFirstFrameSource = source
}

export function completePendingFirstFrame(): void {
  if (pendingFirstFrameStart < 0) return
  const start = pendingFirstFrameStart
  const source = pendingFirstFrameSource
  pendingFirstFrameStart = -1
  pendingFirstFrameSource = ''
  if (!enabled) return
  const duration = endPhase('scene.firstFrame', start)
  recordEvent('scene.firstFrame', duration, { source })
}

export function enablePerf(options?: { marks?: boolean }): void {
  if (!enabled) startedAt = nowMs()
  enabled = true
  emitMarks = Boolean(options?.marks)
}

export function disablePerf(): void {
  enabled = false
  emitMarks = false
  pendingFirstFrameStart = -1
  pendingFirstFrameSource = ''
}

export function resetPerf(): void {
  phases.clear()
  counters.clear()
  events.length = 0
  startedAt = nowMs()
  pendingFirstFrameStart = -1
  pendingFirstFrameSource = ''
  if (typeof performance !== 'undefined' && typeof performance.clearMeasures === 'function') {
    try {
      performance.clearMeasures()
    } catch {
      // ignore
    }
  }
}

export function snapshotPerf(): RenderPerfSnapshot {
  const phaseSummary: Record<string, PhaseStats> = {}
  for (const [name, bucket] of phases) {
    const sample = bucket.ring.slice(0, bucket.filled)
    sample.sort()
    phaseSummary[name] = {
      count: bucket.count,
      totalMs: round3(bucket.totalMs),
      avgMs: round3(bucket.count > 0 ? bucket.totalMs / bucket.count : 0),
      minMs: round3(bucket.count > 0 ? bucket.minMs : 0),
      p50Ms: round3(percentile(sample, 0.5)),
      p95Ms: round3(percentile(sample, 0.95)),
      p99Ms: round3(percentile(sample, 0.99)),
      maxMs: round3(bucket.count > 0 ? bucket.maxMs : 0),
      lastMs: round3(bucket.lastMs),
      recentCount: bucket.filled,
    }
  }

  const counterSummary: Record<string, number> = {}
  for (const [name, value] of counters) counterSummary[name] = value

  const current = nowMs()
  return {
    enabled,
    marks: emitMarks,
    uptimeMs: startedAt > 0 ? round3(Math.max(0, current - startedAt)) : 0,
    capturedAt: Date.now(),
    phases: phaseSummary,
    counters: counterSummary,
    events: events.map((entry) => ({
      ...entry,
      ...(entry.detail ? { detail: { ...entry.detail } } : {}),
    })),
  }
}

export const renderProfiler: RenderProfilerHandle = {
  enable: enablePerf,
  disable: disablePerf,
  reset: resetPerf,
  isEnabled: isPerfEnabled,
  snapshot: snapshotPerf,
  recordPhase,
  incrementCounter,
  recordEvent,
}

export function registerPerfDevBridge(bridge: RenderPerfDevBridge | undefined): void {
  renderProfiler.dev = bridge
}

export function setPerfWebGpuStatsGetter(
  getter: (() => Record<string, unknown> | null) | undefined
): void {
  if (renderProfiler.dev) {
    renderProfiler.dev.getWebGpuStats = getter
  }
}

if (typeof window !== 'undefined') {
  window.__bmPerf = renderProfiler
  try {
    const mode = new URLSearchParams(window.location.search).get('bmPerf')
    if (mode === '1' || mode === 'true') enablePerf({ marks: false })
    else if (mode === 'marks') enablePerf({ marks: true })
  } catch {
    // Ignore non-standard location objects in test environments.
  }
}
