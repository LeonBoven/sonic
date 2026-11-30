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
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(4000)])
    const results = await Promise.allSettled(sections(signal))
    if (active !== controller || controller.signal.aborted) return
    loadFailed.value = results.some(result => result.status === 'rejected')
    isLoading.value = false
  }

  onUnmounted(() => active?.abort())
  return { isLoading, loadFailed, loadSections }
}
