<script lang="ts">
// 模块级共享 IntersectionObserver，避免 100+ 封面组件各自创建监听器
const observerCallbacks = new WeakMap<Element, () => void>()
let sharedObserver: IntersectionObserver | null = null

const getSharedObserver = (): IntersectionObserver | null => {
  if (typeof window === 'undefined' || typeof IntersectionObserver === 'undefined') return null
  if (!sharedObserver) {
    sharedObserver = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            const cb = observerCallbacks.get(entry.target)
            if (cb) {
              observerCallbacks.delete(entry.target)
              sharedObserver?.unobserve(entry.target)
              cb()
            }
          }
        }
      },
      { rootMargin: '300px' }
    )
  }
  return sharedObserver
}

</script>

<script setup lang="ts">
import { onMounted, onUnmounted } from 'vue'
import { formatCoverUrl } from '@/utils/imageUrl'

interface Props {
  src?: string
  fallbackSrc?: string
  alt?: string
  title?: string
  seed?: string
  imgClass?: string
  wrapperClass?: string
}

const props = withDefaults(defineProps<Props>(), {
  src: '',
  fallbackSrc: '',
  alt: '',
  title: '',
  seed: '',
  imgClass: '',
  wrapperClass: '',
})

const initialChar = computed(() => {
  const t = (props.title || props.alt || '').trim()
  if (!t) return ''
  return t.charAt(0).toUpperCase()
})

const gradientPalette = computed(() => {
  const seedStr = props.seed || props.title || props.alt || 'music'
  let hash = 0
  for (let i = 0; i < seedStr.length; i++) {
    hash = (hash << 5) - hash + seedStr.charCodeAt(i)
    hash |= 0
  }
  const palettes = [
    'from-blue-600/50 via-blue-600/40 to-sky-500/50',
    'from-blue-600/50 via-sky-500/40 to-cyan-400/40',
    'from-cyan-500/50 via-blue-600/40 to-blue-500/50',
    'from-blue-500/50 via-cyan-500/40 to-sky-400/50',
    'from-sky-600/50 via-blue-500/40 to-blue-600/50',
    'from-sky-500/50 via-blue-500/40 to-cyan-400/50',
  ]
  return palettes[Math.abs(hash) % palettes.length]
})

const el = ref<HTMLElement | null>(null)
const imgRef = ref<HTMLImageElement | null>(null)
const isIntersected = ref(false)
const activeSrc = ref<string>('')
const isLoading = ref(false)
let coverDeadline: ReturnType<typeof setTimeout> | undefined
let fallback = ''

const settleCover = () => {
  clearTimeout(coverDeadline)
  isLoading.value = false
}

const loadCover = () => {
  settleCover()
  const primary = formatCoverUrl(props.src)
  fallback = formatCoverUrl(props.fallbackSrc)
  activeSrc.value = primary || fallback
  if (fallback === activeSrc.value) fallback = ''
  if (!activeSrc.value || activeSrc.value.startsWith('data:') ||
      (imgRef.value?.getAttribute('src') === activeSrc.value && imgRef.value.naturalWidth > 0)) return
  isLoading.value = true
  coverDeadline = setTimeout(() => {
    activeSrc.value = ''
    settleCover()
  }, 2500)
}

const triggerVisible = () => {
  if (isIntersected.value) return
  isIntersected.value = true
  loadCover()
}

onMounted(() => {
  const target = el.value
  if (!target) return
  const obs = getSharedObserver()
  if (!obs) {
    triggerVisible()
    return
  }
  observerCallbacks.set(target, triggerVisible)
  obs.observe(target)
})

onUnmounted(() => {
  clearTimeout(coverDeadline)
  const target = el.value
  if (target) {
    observerCallbacks.delete(target)
    sharedObserver?.unobserve(target)
  }
})

watch(() => [props.src, props.fallbackSrc], () => {
  if (isIntersected.value) loadCover()
})

const handleLoad = (event: Event) => {
  if (event.currentTarget === imgRef.value) settleCover()
}

const handleError = (event: Event) => {
  if (event.currentTarget !== imgRef.value) return
  activeSrc.value = fallback
  fallback = ''
  if (!activeSrc.value || activeSrc.value.startsWith('data:')) settleCover()
}
</script>

<template>
  <div ref="el" :class="['relative h-full w-full select-none overflow-hidden', wrapperClass]">
    <img
      v-if="activeSrc"
      :key="activeSrc"
      ref="imgRef"
      :src="activeSrc"
      :alt="alt"
      :class="[imgClass, 'transition-opacity duration-150', isLoading && !activeSrc.startsWith('data:') ? 'opacity-0' : 'opacity-100']"
      decoding="async"
      referrerpolicy="no-referrer"
      @load="handleLoad"
      @error="handleError"
    />
    <!-- 优雅生成式艺术回退占位符 (歌名首字 + 专辑派生底色) -->
    <div
      v-if="!activeSrc || isLoading"
      aria-hidden="true"
      class="absolute inset-0 flex h-full w-full items-center justify-center bg-gradient-to-br select-none border border-white/10"
      :class="gradientPalette"
    >
      <span v-if="initialChar" class="text-sm font-bold text-white/90 drop-shadow-sm font-sans select-none">
        {{ initialChar }}
      </span>
      <span v-else class="icon-[mdi--music-note] text-white/50 h-5 w-5"></span>
    </div>
  </div>
</template>
