import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWorkspaceTabLock } from '@/lib/persistence/workspaceTabLock'
import { createFakeBroadcastHub, createFakeLockManager } from '../../fixtures/tabLock'

describe('workspaceTabLock (Web Locks + BroadcastChannel)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('acquires on Tab 1, reports conflict on Tab 2, flushes onBeforeYield before handing off on takeOver, and notifies onYielded', async () => {
    const locks = createFakeLockManager()
    const hub = createFakeBroadcastHub()
    const events: string[] = []

    let finishFlush!: () => void
    const tab1 = createWorkspaceTabLock({
      tabId: 'tab-1',
      locks,
      createChannel: hub.createChannel,
      onBeforeYield: () => {
        events.push('tab1:beforeYield:start')
        return new Promise<void>((resolve) => {
          finishFlush = () => {
            events.push('tab1:beforeYield:done')
            resolve()
          }
        })
      },
      onYielded: () => {
        events.push('tab1:yielded')
      },
    })

    const tab2 = createWorkspaceTabLock({
      tabId: 'tab-2',
      locks,
      createChannel: hub.createChannel,
    })

    expect(await tab1.tryAcquireInitial()).toBe('acquired')
    expect(tab1.getState()).toBe('owner')

    expect(await tab2.tryAcquireInitial()).toBe('conflict')
    expect(tab2.getState()).toBe('paused')

    let tab2Acquired = false
    const takeoverPromise = tab2.takeOver().then((res) => {
      tab2Acquired = true
      events.push('tab2:acquired')
      return res
    })

    // Tab 1 正在执行 onBeforeYield 刷盘期间，Tab 2 不得提前获得锁。
    await vi.waitFor(() => expect(events).toContain('tab1:beforeYield:start'))
    expect(tab2Acquired).toBe(false)
    expect(tab2.getState()).toBe('paused')

    // 刷盘完成后，Tab 1 释放锁并转入 paused，Tab 2 立即获得写入权。
    finishFlush()
    expect(await takeoverPromise).toBe('acquired')
    expect(tab1.getState()).toBe('paused')
    expect(tab2.getState()).toBe('owner')
    expect(events.indexOf('tab1:beforeYield:done')).toBeLessThan(events.indexOf('tab2:acquired'))
    expect(events).toContain('tab1:yielded')

    tab1.dispose()
    tab2.dispose()
  })

  it('keeps paused Tab 2 paused when Tab 1 closes until explicit takeOver is invoked', async () => {
    const locks = createFakeLockManager()
    const hub = createFakeBroadcastHub()

    const tab1 = createWorkspaceTabLock({ tabId: 'tab-1', locks, createChannel: hub.createChannel })
    const tab2 = createWorkspaceTabLock({ tabId: 'tab-2', locks, createChannel: hub.createChannel })

    expect(await tab1.tryAcquireInitial()).toBe('acquired')
    expect(await tab2.tryAcquireInitial()).toBe('conflict')
    expect(tab2.getState()).toBe('paused')

    // Tab 1 关闭并释放锁：Tab 2 必须继续保持 paused，防止陈旧标签页静默抢锁覆盖。
    tab1.dispose()
    await Promise.resolve()
    await Promise.resolve()
    expect(tab2.getState()).toBe('paused')

    // 用户显式点击接管后才获得锁。
    expect(await tab2.takeOver()).toBe('acquired')
    expect(tab2.getState()).toBe('owner')

    tab2.dispose()
  })

  it('bounds hung onBeforeYield by yieldTimeoutMs and coalesces concurrent takeOver calls', async () => {
    vi.useFakeTimers()
    const locks = createFakeLockManager()
    const hub = createFakeBroadcastHub()
    const onYielded = vi.fn()

    const tab1 = createWorkspaceTabLock({
      tabId: 'tab-1',
      locks,
      createChannel: hub.createChannel,
      yieldTimeoutMs: 500,
      onBeforeYield: () => new Promise<void>(() => {}),
      onYielded,
    })
    const tab2 = createWorkspaceTabLock({ tabId: 'tab-2', locks, createChannel: hub.createChannel })

    await tab1.tryAcquireInitial()
    await tab2.tryAcquireInitial()

    const p1 = tab2.takeOver()
    const p2 = tab2.takeOver()
    expect(p1).toBe(p2)

    await vi.advanceTimersByTimeAsync(500)
    expect(await p1).toBe('acquired')
    expect(tab1.getState()).toBe('paused')
    expect(tab2.getState()).toBe('owner')
    expect(onYielded).toHaveBeenCalledOnce()

    tab1.dispose()
    tab2.dispose()
  })

  it('defaults trivially to acquired when navigator.locks is unavailable', async () => {
    const lock = createWorkspaceTabLock({ locks: null, createChannel: () => null })
    expect(await lock.tryAcquireInitial()).toBe('acquired')
    expect(lock.getState()).toBe('owner')
    expect(await lock.takeOver()).toBe('acquired')
    lock.dispose()
  })
})
