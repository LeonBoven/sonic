<script setup lang="ts">
import { anySignal, timeoutSignal } from '@/utils/abortSignals'
import { useRouter } from 'vue-router'
import MobileSearchError from '@/components/Search/MobileSearchError.vue'
import { cloudSearch } from '@/api'
import {
  fetchSmartSearch,
  type RecommendSongItem,
  type SmartSuggestionItem,
} from '@/api/recommend'
import { useAudio } from '@/composables/useAudio'
import { useRecommendStore } from '@/stores/modules/recommend'
import { transformSearchSongs, normalizeDurationMs, type SongData } from '@/utils/transformers'
import { formatCoverUrl } from '@/utils/imageUrl'
import { getTotalPages, normalizePaginationTotal, unknownSearchNavigationTotal } from '@/utils/pagination'
import { isSearchTrackAvailable, checkSearchPayload, classifySearchError, hasSearchTimeout, type SearchErrorKind } from '@/utils/searchErrors'

interface Props {
  keywords: string
  limit?: number
  offset?: number
  providersOnly?: boolean
}
const props = defineProps<Props>()
const emit = defineEmits<{
  (e: 'loaded', count: number): void
  (e: 'total', count: number, known?: boolean, rankedWindow?: boolean): void
}>()

interface SongsState {
  results: SongData[]
  fallbackTracks: RecommendSongItem[]
  suggestions: SmartSuggestionItem[]
  fallbackUsed: boolean
  isLoading: boolean
  errorKind: '' | SearchErrorKind
}

const router = useRouter()
const recommendStore = useRecommendStore()
const state = reactive<SongsState>({
  results: [],
  fallbackTracks: [],
  suggestions: [],
  fallbackUsed: false,
  isLoading: false,
  errorKind: '',
})
const { results, fallbackTracks, suggestions, fallbackUsed, isLoading, errorKind } = toRefs(state)

const { setPlaylist, play } = useAudio()
let requestController: AbortController | null = null
let requestGeneration = 0

// 仅在用户真实点击搜索结果(或点"播放全部"的第一首)时上报 search_click;
// 此前通过 watch(currentSong) 上报会把自动连播的后续曲目误记为点击,污染推荐信号。
const reportSearchClick = (song: {
  id: string | number
  name: string
  artist: string
  album?: string
  duration?: number
  cover?: string
}) => {
  const term = props.keywords?.trim()
  if (!term || !song) return
  recommendStore.recordEvent({
    type: 'search_click',
    query: term,
    track: {
      id: song.id,
      title: song.name,
      artist: song.artist,
      album: song.album,
      duration: song.duration ? Math.round(song.duration / 1000) : undefined,
      cover: song.cover,
    },
  })
}

const onSongPlayed = (song: Parameters<typeof reportSearchClick>[0], _index?: number) => {
  reportSearchClick(song)
}

const playAll = () => {
  const list = state.results.length > 0 ? state.results : state.fallbackTracks
  if (list.length === 0) return
  setPlaylist(list, 0)
  play(list[0], 0)
  reportSearchClick(list[0])
}

const applySuggestion = (text: string) => {
  if (!text.trim()) return
  router.push({ path: '/search', query: { q: text.trim() } })
}

const outOfRangeTotal = (rawTotal: unknown, currentPage: number, size: number): number => {
  const normalized = normalizePaginationTotal(rawTotal)
  return normalized > 0 && currentPage > getTotalPages(normalized, size) ? normalized : 0
}

const fetchSongs = async (nocache = false) => {
  const generation = ++requestGeneration
  requestController?.abort()
  const controller = new AbortController()
  requestController = controller
  const stageSignal = (timeout: number) => anySignal([controller.signal, timeoutSignal(timeout)])
  const term = props.keywords?.trim()
  state.errorKind = ''
  state.results = []
  state.fallbackTracks = []
  state.suggestions = []
  state.fallbackUsed = false
  if (!term) {
    state.isLoading = false
    return
  }
  state.isLoading = true
  let lastError: SongsState['errorKind'] = ''
  const noteError = (kind: SearchErrorKind) => {
    if (lastError !== 'timeout') lastError = kind
  }
  const page = Math.floor((props.offset ?? 0) / (props.limit ?? 40)) + 1
  const count = props.limit ?? 40

  if (page === 1 && !nocache) {
    recommendStore.recordEvent({
      type: 'search',
      query: term,
    })
  }

  try {
    // 0. 优先调用 Sonic 混合智能搜索引擎 (/api/sonic/search/smart：支持简繁/拼音/容错/别名扩展与相关性门控个性化重排)
    if (!props.providersOnly) {
      try {
        const smartRes = await fetchSmartSearch(
          {
            q: term,
            page,
            count,
            personalize: recommendStore.personalizationEnabled,
            nocache,
          },
          recommendStore.buildRequestHeaders(true),
          stageSignal(4500)
        )
        if (controller.signal.aborted || generation !== requestGeneration) return
        state.suggestions = smartRes.suggestions || []
        if (smartRes.tracks.length > 0) {
          state.results = smartRes.tracks
          state.fallbackTracks = []
          state.fallbackUsed = false
          emit('loaded', state.results.length)
          emit('total', smartRes.totalKnown ? smartRes.total : unknownSearchNavigationTotal(page, count, state.results.length), smartRes.totalKnown, smartRes.rankedWindow)
          return
        }
        if (hasSearchTimeout(smartRes)) {
          noteError('timeout')
        } else if (smartRes.fallbackUsed && smartRes.fallbackTracks.length > 0) {
          state.results = []
          state.fallbackTracks = smartRes.fallbackTracks
          state.fallbackUsed = true
          emit('loaded', 0)
          emit('total', 0, true, smartRes.rankedWindow)
          return
        } else {
          const shrunkTotal = outOfRangeTotal(smartRes.total, page, count)
          if (shrunkTotal > 0) {
            emit('loaded', 0)
            emit('total', shrunkTotal, true, smartRes.rankedWindow)
            return
          }
        }
      } catch (smartErr) {
        if (controller.signal.aborted || generation !== requestGeneration) return
        const failure = classifySearchError(smartErr)
        if (failure === 'rateLimited') {
          state.errorKind = failure
          emit('loaded', 0)
          emit('total', 0)
          return
        }
        noteError(failure)
        console.warn('[Sonic Search] Smart search fallback to nexus:', smartErr)
      }
    }

    // 1. 备用调用 Sonic 统一多源 SHA 聚合与音质分级搜索网关
    try {
      const response = await fetch(
        `/api/sonic/search/nexus?interactive=1&q=${encodeURIComponent(term)}&page=${page}&count=${count}${nocache ? '&nocache=1' : ''}`,
        { signal: stageSignal(3500), cache: nocache ? 'no-store' : undefined },
      )
      if (!response.ok) {
        throw Object.assign(new Error(`Sonic HTTP ${response.status}`), { status: response.status })
      }
      const sonicRes = await response.json()
      if (controller.signal.aborted || generation !== requestGeneration) return
      checkSearchPayload(sonicRes)
      const rawTracks = Array.isArray(sonicRes?.data?.tracks) ? sonicRes.data.tracks : []
      const tracks = rawTracks.filter(isSearchTrackAvailable)
      if (tracks.length > 0) {
        state.results = tracks.map((t: any) => ({
          id: t.platformId || t.id,
          name: t.title || t.name,
          artist: t.artist,
          // 保留真实歌手 ID；缺失时留空，由列表降级为纯文本展示
          artistId: t.artistId ?? undefined,
          artists: t.artistId ? [{ id: t.artistId, name: t.artist || '' }] : undefined,
          album: t.album || '',
          albumId: 0,
          cover: formatCoverUrl(t.cover || t.coverUrl || t.artistPic || '', { size: 300, artist: t.artist }),
          duration: normalizeDurationMs(t.duration),
          dt: normalizeDurationMs(t.duration),
          url: t.streamUrl || `/api/music/stream?id=${encodeURIComponent(t.platformId || t.id)}${t.platform ? `&source=${encodeURIComponent(t.platform)}` : ''}&title=${encodeURIComponent(t.title || '')}&artist=${encodeURIComponent(t.artist || '')}`,
          sha: t.sha || '',
          mediaMetadataVerified: t.mediaMetadataVerified === true,
          qualityBadge: t.qualityBadge || undefined,
          qualities: t.qualities || [],
          sources: t.sources || [],
          source: t.source,
          platform: t.platform,
          platformId: t.platformId,
          streamType: t.streamType || (t.platform === 'netease' && t.isVip ? 'trial' : undefined),
          trialDuration: t.trialDuration,
          resolvedSource: t.resolvedSource,
          resolvedId: t.resolvedId,
          resolvedPlatformId: t.resolvedPlatformId,
          resolvedTitle: t.resolvedTitle,
          resolvedArtist: t.resolvedArtist,
          liked: false,
        }))
        state.fallbackTracks = []
        state.fallbackUsed = false
        emit('loaded', state.results.length)
        const known = sonicRes?.data?.totalKnown !== false && tracks.length === rawTracks.length
        emit('total', known ? sonicRes?.data?.total || state.results.length :
          unknownSearchNavigationTotal(page, count, tracks.length, sonicRes.data.hasMore), known)
        return
      }
      if (hasSearchTimeout(sonicRes)) {
        noteError('timeout')
      } else {
        if (sonicRes?.data?.totalKnown === false && page > 1) {
          emit('loaded', 0)
          emit('total', unknownSearchNavigationTotal(page, count, 0, false), false)
          return
        }
        const shrunkTotal = outOfRangeTotal(sonicRes?.data?.total, page, count)
        if (shrunkTotal > 0) {
          emit('loaded', 0)
          emit('total', shrunkTotal)
          return
        }
      }
    } catch (err) {
      if (controller.signal.aborted || generation !== requestGeneration) return
      const failure = classifySearchError(err)
      if (failure === 'rateLimited') {
        state.errorKind = failure
        emit('loaded', 0)
        emit('total', 0)
        return
      }
      noteError(failure)
      console.warn('[Sonic Search] Nexus gateway warning:', err)
    }

    // 2. 备用兜底检索通道
    try {
      const res = await cloudSearch({
        keywords: term,
        type: 1,
        limit: props.limit ?? 40,
        offset: props.offset ?? 0,
        ...(nocache ? { nocache: 1 } : {}),
      }, stageSignal(3000))
      if (controller.signal.aborted || generation !== requestGeneration) return
      checkSearchPayload(res, 'songs')
      const { songs, total } = transformSearchSongs(res as Record<string, unknown>)
      if (songs && songs.length > 0) {
        state.results = songs
        state.fallbackTracks = []
        state.fallbackUsed = false
        emit('loaded', state.results.length)
        emit('total', total)
        return
      }
      if (hasSearchTimeout(res)) {
        noteError('timeout')
      } else {
        const shrunkTotal = outOfRangeTotal(total, page, count)
        if (shrunkTotal > 0) {
          emit('loaded', 0)
          emit('total', shrunkTotal)
          return
        }
      }
    } catch (err) {
      if (controller.signal.aborted || generation !== requestGeneration) return
      noteError(classifySearchError(err))
      console.warn('[Sonic Search] CloudSearch fallback warning:', err)
    }

    state.results = []
    state.errorKind = lastError
    emit('loaded', 0)
    emit('total', 0)
  } finally {
    if (generation === requestGeneration) state.isLoading = false
  }
}

watch(
  [() => props.keywords, () => props.limit, () => props.offset, () => props.providersOnly],
  () => {
    fetchSongs()
  },
  { immediate: true }
)

onUnmounted(() => {
  requestGeneration++
  requestController?.abort()
})

defineExpose({
  playAll,
})
</script>
<template>
  <div class="flex h-full flex-col overflow-hidden">
    <!-- 纠错与关联推荐词条 -->
    <div
      v-if="suggestions.length > 0 && (fallbackUsed || results.length < 6)"
      class="mb-2 flex shrink-0 flex-wrap items-center gap-1.5 px-1"
    >
      <span class="text-primary/50 text-xs">{{ $t('recommend.search.relatedQueries') }}</span>
      <button
        v-for="sug in suggestions.slice(0, 6)"
        :key="sug.text"
        type="button"
        @click="applySuggestion(sug.text)"
        class="border-glass bg-hover-glass text-primary/80 hover:text-[var(--glass-text-accent)] rounded-full border px-2.5 py-0.5 text-xs transition-colors"
      >
        {{ sug.text }}
      </button>
    </div>

    <!-- 上游失败（403/429/断网/5xx）与真实空结果的区分反馈 -->
    <MobileSearchError
      v-if="!isLoading && errorKind && results.length === 0 && fallbackTracks.length === 0"
      :kind="errorKind"
      class="mx-1 shrink-0"
      @retry="fetchSongs(true)"
    />

    <!-- 零结果时的智能可播放兜底面板 -->
    <template v-else-if="!isLoading && results.length === 0 && fallbackTracks.length > 0">
      <div class="glass-card border-glass mb-3 shrink-0 rounded-xl border px-4 py-3">
        <div class="text-primary flex items-center gap-2 text-sm font-semibold">
          <span class="icon-[mdi--compass-rose] h-4 w-4 text-sky-400" />
          <span>{{ $t('recommend.search.zeroResultFallbackTitle') }}</span>
        </div>
        <p class="text-primary/55 mt-0.5 text-xs">
          {{ $t('recommend.search.zeroResultFallbackDesc') }}
        </p>
      </div>
      <SongList
        :songs="fallbackTracks"
        :loading="false"
        :showHeader="true"
        :showControls="false"
        :emptyMessage="$t('search.empty')"
        @play="onSongPlayed"
      />
    </template>

    <SongList
      v-else
      :songs="results"
      :loading="isLoading"
      :showHeader="true"
      :showControls="false"
      :emptyMessage="$t('search.empty')"
      @play="onSongPlayed"
    />
  </div>
</template>
