import { afterEach, expect, it, vi } from 'vitest'
import { anySignal, timeoutSignal } from '../src/utils/abortSignals'

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('propagates cancellation and timeouts without native signal composition', () => {
  vi.useFakeTimers()
  const any = Object.getOwnPropertyDescriptor(AbortSignal, 'any')
  const timeout = Object.getOwnPropertyDescriptor(AbortSignal, 'timeout')
  try {
    Object.defineProperty(AbortSignal, 'any', { configurable: true, value: undefined })
    Object.defineProperty(AbortSignal, 'timeout', { configurable: true, value: undefined })
    const controller = new AbortController()
    const deadline = timeoutSignal(50)
    const combined = anySignal([controller.signal, deadline])
    controller.abort('navigation')
    expect(combined.reason).toBe('navigation')
    expect(anySignal([controller.signal]).reason).toBe('navigation')
    const timed = anySignal([deadline])
    vi.advanceTimersByTime(50)
    expect(timed.aborted).toBe(true)
    expect(timed.reason.name).toBe('TimeoutError')
    expect(combined.reason).toBe('navigation')
  } finally {
    if (any) Object.defineProperty(AbortSignal, 'any', any)
    else Reflect.deleteProperty(AbortSignal, 'any')
    if (timeout) Object.defineProperty(AbortSignal, 'timeout', timeout)
    else Reflect.deleteProperty(AbortSignal, 'timeout')
  }
})
