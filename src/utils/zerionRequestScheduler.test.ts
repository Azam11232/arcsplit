import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createZerionRequestScheduler,
  ZerionRateLimitError,
} from './zerionRequestScheduler'

afterEach(() => {
  vi.useRealTimers()
})

describe('Zerion request scheduler', () => {
  it('single-flights concurrent requests with the same key', async () => {
    vi.useFakeTimers()
    const scheduler = createZerionRequestScheduler<string>()
    const request = vi.fn(async () => 'page')

    const first = scheduler.schedule('/same-request', request)
    const second = scheduler.schedule('/same-request', request)

    expect(second).toBe(first)
    await vi.runAllTimersAsync()
    await expect(Promise.all([first, second])).resolves.toEqual(['page', 'page'])
    expect(request).toHaveBeenCalledOnce()
  })

  it('serializes distinct requests and spaces their starts by at least 1100ms', async () => {
    vi.useFakeTimers()
    const scheduler = createZerionRequestScheduler<void>()
    const starts: number[] = []
    const first = scheduler.schedule('first', async () => {
      starts.push(Date.now())
    })
    const second = scheduler.schedule('second', async () => {
      starts.push(Date.now())
    })

    await vi.advanceTimersByTimeAsync(0)
    expect(starts).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1_099)
    expect(starts).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await Promise.all([first, second])

    expect(starts).toHaveLength(2)
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(1_100)
  })

  it('honors Retry-After before falling back to the reset interval', async () => {
    vi.useFakeTimers()
    const scheduler = createZerionRequestScheduler<void>()
    const starts: number[] = []
    const limited = scheduler.schedule('limited', async () => {
      starts.push(Date.now())
      throw new ZerionRateLimitError('2', '10')
    })
    const afterRetry = scheduler.schedule('after-retry', async () => {
      starts.push(Date.now())
    })

    await vi.advanceTimersByTimeAsync(0)
    await expect(limited).rejects.toBeInstanceOf(ZerionRateLimitError)
    await vi.advanceTimersByTimeAsync(1_999)
    expect(starts).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await afterRetry

    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(2_000)
  })

  it('adds a safety margin to the reset interval when Retry-After is absent', async () => {
    vi.useFakeTimers()
    const scheduler = createZerionRequestScheduler<void>()
    const starts: number[] = []
    const limited = scheduler.schedule('limited', async () => {
      starts.push(Date.now())
      throw new ZerionRateLimitError(null, '1')
    })
    const afterReset = scheduler.schedule('after-reset', async () => {
      starts.push(Date.now())
    })

    await vi.advanceTimersByTimeAsync(0)
    await expect(limited).rejects.toBeInstanceOf(ZerionRateLimitError)
    await vi.advanceTimersByTimeAsync(1_249)
    expect(starts).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await afterReset

    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(1_250)
  })
})
