import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createWorkspaceTabLock,
  type WorkspaceTabLock,
  type WorkspaceTabLockOptions,
} from '@/lib/persistence/workspaceTabLock'
import { createFakeBroadcastHub, createFakeLockManager } from '../../fixtures/tabLock'

describe('workspaceTabLock (Web Locks + BroadcastChannel)', () => {
  const createdLocks: WorkspaceTabLock[] = []

  function makeLock(options: WorkspaceTabLockOptions = {}): WorkspaceTabLock {
    const lock = createWorkspaceTabLock(options)
    createdLocks.push(lock)
    return lock
  }

  afterEach(() => {
    while (createdLocks.length > 0) {
      createdLocks.pop()!.dispose()
    }
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('acquires on Tab 1, reports conflict on Tab 2, bumps epoch on transitions, and flushes onBeforeYield before handing off', async () => {
    const locks = createFakeLockManager()
    const hub = createFakeBroadcastHub()
    const events: string[] = []

    let finishFlush!: () => void
    const tab1 = makeLock({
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

    const tab2 = makeLock({
      tabId: 'tab-2',
      locks,
      createChannel: hub.createChannel,
    })

    expect(await tab1.tryAcquireInitial()).toBe('acquired')
    expect(tab1.getState()).toBe('owner')
    const tab1Epoch = tab1.getEpoch()
    expect(tab1.isOwnerEpoch(tab1Epoch)).toBe(true)

    expect(await tab2.tryAcquireInitial()).toBe('conflict')
    expect(tab2.getState()).toBe('paused')
    expect(tab2.isOwnerEpoch(tab2.getEpoch())).toBe(false)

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

    // 刷盘完成后，Tab 1 释放锁并转入 paused（epoch 失效），Tab 2 立即获得写入权。
    finishFlush()
    expect(await takeoverPromise).toBe('acquired')
    expect(tab1.getState()).toBe('paused')
    expect(tab1.isOwnerEpoch(tab1Epoch)).toBe(false)
    expect(tab1.getEpoch()).toBeGreaterThan(tab1Epoch)
    expect(tab2.getState()).toBe('owner')
    expect(tab2.isOwnerEpoch(tab2.getEpoch())).toBe(true)
    expect(events.indexOf('tab1:beforeYield:done')).toBeLessThan(events.indexOf('tab2:acquired'))
    expect(events).toContain('tab1:yielded')
  })

  it('resolves 3-tab competing takeOver (B & C while A flushes) without hanging C', async () => {
    const locks = createFakeLockManager()
    const hub = createFakeBroadcastHub()

    let finishAFlush!: () => void
    const tabA = makeLock({
      tabId: 'tab-a',
      locks,
      createChannel: hub.createChannel,
      onBeforeYield: () =>
        new Promise<void>((resolve) => {
          finishAFlush = resolve
        }),
    })
    const tabB = makeLock({
      tabId: 'tab-b',
      locks,
      createChannel: hub.createChannel,
    })
    const tabC = makeLock({
      tabId: 'tab-c',
      locks,
      createChannel: hub.createChannel,
    })

    expect(await tabA.tryAcquireInitial()).toBe('acquired')
    expect(await tabB.tryAcquireInitial()).toBe('conflict')
    expect(await tabC.tryAcquireInitial()).toBe('conflict')

    // B 和 C 在 A 正在刷盘期间同时发起 takeOver() 竞争锁。
    const takeB = tabB.takeOver()
    await vi.waitFor(() => expect(finishAFlush).toBeTypeOf('function'))
    const takeC = tabC.takeOver()

    // A 刷盘完成后释放锁：B 拿到锁后自动响应排队期间收到的 C 的 yield-request，C 最终顺利获得锁不挂起。
    finishAFlush()
    expect(await takeB).toBe('acquired')
    expect(await takeC).toBe('acquired')

    await vi.waitFor(() => expect(tabB.getState()).toBe('paused'))
    expect(tabA.getState()).toBe('paused')
    expect(tabC.getState()).toBe('owner')
  })

  it('cancels queued takeOver cleanly on release/dispose/pagehide and handles bfcache pageshow suspend', async () => {
    const locks = createFakeLockManager()
    const hub = createFakeBroadcastHub()
    const onSuspend = vi.fn()
    const fakeWindow = new EventTarget()
    vi.stubGlobal('window', fakeWindow)

    const tab1 = makeLock({
      tabId: 'tab-1',
      locks,
      createChannel: hub.createChannel,
      // 模拟不释放锁的场景以测试排队中的取消。
      onBeforeYield: () => new Promise<void>(() => {}),
      yieldTimeoutMs: 60_000,
    })
    const tab2 = makeLock({
      tabId: 'tab-2',
      locks,
      createChannel: hub.createChannel,
      onSuspend,
    })

    expect(await tab1.tryAcquireInitial()).toBe('acquired')
    expect(await tab2.tryAcquireInitial()).toBe('conflict')

    // 排队等待接管时调用 release()：必须通过 AbortSignal 取消并返回 'cancelled'，绝不置为 'owner'。
    const cancelledTakeover = tab2.takeOver()
    tab2.release()
    expect(await cancelledTakeover).toBe('cancelled')
    expect(tab2.getState()).not.toBe('owner')

    // 释放 tab1 后 tab2 接管成为 owner，模拟 pagehide / bfcache pageshow(persisted) 必须立刻暂停并失效 epoch。
    tab1.dispose()
    expect(await tab2.takeOver()).toBe('acquired')
    const ownerEpoch = tab2.getEpoch()
    expect(tab2.isOwnerEpoch(ownerEpoch)).toBe(true)

    fakeWindow.dispatchEvent(new Event('pagehide'))
    expect(tab2.getState()).toBe('paused')
    expect(tab2.isOwnerEpoch(ownerEpoch)).toBe(false)
    expect(onSuspend).toHaveBeenCalledTimes(1)

    // bfcache 恢复（pageshow persisted=true）也必须触发暂停和 onSuspend。
    const pageShowEvent = new Event('pageshow') as PageTransitionEvent
    Object.defineProperty(pageShowEvent, 'persisted', { value: true })
    fakeWindow.dispatchEvent(pageShowEvent)
    expect(tab2.getState()).toBe('paused')
    expect(onSuspend).toHaveBeenCalledTimes(2)
  })

  it('keeps paused Tab 2 paused when Tab 1 closes until explicit takeOver is invoked', async () => {
    const locks = createFakeLockManager()
    const hub = createFakeBroadcastHub()

    const tab1 = makeLock({ tabId: 'tab-1', locks, createChannel: hub.createChannel })
    const tab2 = makeLock({ tabId: 'tab-2', locks, createChannel: hub.createChannel })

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
  })

  it('bounds hung onBeforeYield by yieldTimeoutMs and coalesces concurrent takeOver calls', async () => {
    vi.useFakeTimers()
    const locks = createFakeLockManager()
    const hub = createFakeBroadcastHub()
    const onYielded = vi.fn()

    const tab1 = makeLock({
      tabId: 'tab-1',
      locks,
      createChannel: hub.createChannel,
      yieldTimeoutMs: 500,
      onBeforeYield: () => new Promise<void>(() => {}),
      onYielded,
    })
    const tab2 = makeLock({ tabId: 'tab-2', locks, createChannel: hub.createChannel })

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
  })

  it('defaults trivially to acquired when navigator.locks is unavailable', async () => {
    const lock = makeLock({ locks: null, createChannel: () => null })
    expect(await lock.tryAcquireInitial()).toBe('acquired')
    expect(lock.getState()).toBe('owner')
    expect(await lock.takeOver()).toBe('acquired')
  })
})
