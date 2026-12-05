/** Browser cancellation primitives for supported WebViews without the newer static methods. */
export function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms)
  const controller = new AbortController()
  setTimeout(() => controller.abort(new DOMException('Request timed out', 'TimeoutError')), ms)
  return controller.signal
}

export function anySignal(signals: AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(signals)
  const controller = new AbortController()
  const abortFrom = (signal: AbortSignal) => {
    for (const source of signals) source.removeEventListener('abort', onAbort)
    controller.abort(signal.reason)
  }
  function onAbort(event: Event) {
    abortFrom(event.currentTarget as AbortSignal)
  }
  for (const signal of signals) {
    if (signal.aborted) {
      abortFrom(signal)
      break
    }
    signal.addEventListener('abort', onAbort, { once: true })
  }
  return controller.signal
}
