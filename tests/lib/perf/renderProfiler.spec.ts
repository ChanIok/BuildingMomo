import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  beginPhase,
  completePendingFirstFrame,
  disablePerf,
  enablePerf,
  endPhase,
  incrementCounter,
  isPerfEnabled,
  markPendingFirstFrame,
  recordEvent,
  recordPhase,
  renderProfiler,
  resetPerf,
  snapshotPerf,
} from '@/lib/perf/renderProfiler'

beforeEach(() => {
  disablePerf()
  resetPerf()
})

afterEach(() => {
  disablePerf()
  resetPerf()
  vi.restoreAllMocks()
})

describe('renderProfiler', () => {
  it('short-circuits with zero recording when disabled', () => {
    expect(isPerfEnabled()).toBe(false)
    const token = beginPhase('frame.total')
    expect(token).toBe(-1)
    expect(endPhase('frame.total', token)).toBe(0)
    recordPhase('frame.webgpu.gpuMs', 3.5)
    incrementCounter('pointer.move.events', 5)
    recordEvent('scheme.import', 12)
    markPendingFirstFrame('scheme.import')
    completePendingFirstFrame()

    const snap = snapshotPerf()
    expect(snap.enabled).toBe(false)
    expect(snap.phases).toEqual({})
    expect(snap.counters).toEqual({})
    expect(snap.events).toEqual([])
  })

  it('computes rolling p50/p95/p99/max/avg/count, counters, events, and firstFrame when enabled', () => {
    enablePerf()
    expect(isPerfEnabled()).toBe(true)

    for (let i = 1; i <= 100; i++) {
      recordPhase('hover.pick', i)
    }
    incrementCounter('pointer.move.events', 10)
    incrementCounter('pointer.move.events', 5)
    recordEvent('model.rebuild', 42.125, { items: 1200 })

    const nowSpy = vi.spyOn(performance, 'now')
    nowSpy.mockReturnValueOnce(1000).mockReturnValueOnce(1018.5)
    markPendingFirstFrame('model.rebuild')
    completePendingFirstFrame()
    // Second completion is a no-op until marked again.
    completePendingFirstFrame()

    const snap = snapshotPerf()
    expect(snap.enabled).toBe(true)
    expect(snap.phases['hover.pick']).toEqual({
      count: 100,
      totalMs: 5050,
      avgMs: 50.5,
      minMs: 1,
      p50Ms: 50,
      p95Ms: 95,
      p99Ms: 99,
      maxMs: 100,
      lastMs: 100,
      recentCount: 100,
    })
    expect(snap.phases['scene.firstFrame']?.count).toBe(1)
    expect(snap.phases['scene.firstFrame']?.lastMs).toBeCloseTo(18.5, 3)
    expect(snap.counters['pointer.move.events']).toBe(15)
    expect(snap.events.map((e) => e.name)).toEqual(['model.rebuild', 'scene.firstFrame'])
    expect(snap.events[0]?.detail).toEqual({ items: 1200 })

    renderProfiler.reset()
    const cleared = renderProfiler.snapshot()
    expect(cleared.phases).toEqual({})
    expect(cleared.counters).toEqual({})
    expect(cleared.events).toEqual([])
  })

  it('emits performance.measure spans only when marks option is enabled', () => {
    const measureSpy = vi.spyOn(performance, 'measure').mockImplementation(() => ({}) as any)
    const nowSpy = vi.spyOn(performance, 'now')
    nowSpy.mockReturnValueOnce(10).mockReturnValueOnce(15)

    enablePerf({ marks: false })
    endPhase('frame.total', beginPhase('frame.total'))
    expect(measureSpy).not.toHaveBeenCalled()

    nowSpy.mockReturnValueOnce(20).mockReturnValueOnce(27)
    enablePerf({ marks: true })
    endPhase('frame.total', beginPhase('frame.total'))
    expect(measureSpy).toHaveBeenCalledWith('bm:frame.total', { start: 20, end: 27 })
  })
})
