import { anySignal, timeoutSignal } from '@/utils/abortSignals'
import { onUnmounted, ref } from 'vue'

export function useHomeSections() {
  const isLoading = ref(true)
  const loadFailed = ref(false)
  let active: AbortController | undefined

  const loadSections = async (sections: (signal: AbortSignal) => Promise<void>[]) => {
    active?.abort()
    const controller = new AbortController()
    active = controller
    isLoading.value = true
    loadFailed.value = false
    try {
      const signal = anySignal([controller.signal, timeoutSignal(4000)])
      const results = await Promise.allSettled(sections(signal))
      if (active === controller && !controller.signal.aborted) {
        loadFailed.value = results.some(result => result.status === 'rejected')
      }
    } catch {
      if (active === controller && !controller.signal.aborted) loadFailed.value = true
    } finally {
      if (active === controller && !controller.signal.aborted) isLoading.value = false
    }
  }

  onUnmounted(() => active?.abort())
  return { isLoading, loadFailed, loadSections }
}
