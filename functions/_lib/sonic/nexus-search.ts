import { requestOptions } from './quality-options';
// Sonic Gateway — Nexus Search Orchestrator
// Brand: Sonic (声波 / Sonic Multi-Source Search Gateway)
// Multi-source parallel search, timeout isolation, normalization & deduplication

import type { AppEnv } from '../types';
import type {
  SonicSearchTrack,
  SonicSearchData,
  SonicSearchOptions,
  SonicAttempt,
  SonicSearchSource,
} from './types';
import type { SonicProviderAdapter } from './providers/adapter';
import { getSonicConfig } from './config';
import { getProvider, syntheticProvider, kuwoProvider } from './providers';
import { gdstudioProvider } from './providers/gdstudio';
import { neteaseProvider } from './providers/netease';
import { qqProvider } from './providers/qq';
import { kugouProvider } from './providers/kugou';
import { callLocalEngineJson, type CircuitState } from './local-engine';
import { createRuntimeAbortBudget, UPSTREAM_TIMEOUT } from './request-budget';
import { redactSensitiveString } from './observability';
import { deterministicHash16 } from './recommend/track-canonical';
import { classifyTrackEdition, extractCleanBaseTitle, toSimplifiedChinese } from './recommend/text-norm';
import { preferEdgeSearchSource } from './search-source-preference';
import { restrictsSearchCaching } from './search-cache-policy';

export interface NexusSearchResult {
  data: SonicSearchData;
  attempts: SonicAttempt[];
  degraded?: boolean;
  degradedReason?: string;
  /** True when every attempted provider failed before producing a valid response. */
  allProvidersFailed?: boolean;
  circuitState?: CircuitState;
  noStore?: boolean;
}

function normalizeText(text: string): string {
  return (text || '')
    .toLowerCase()
    .replace(/[\s\-_—·.,!?'"`()[\]{}<>《》「」【】]/g, '')
    .trim();
}

function cleanArtistForMatching(artist: string): string {
  const norm = (artist || '').toLowerCase();
  const primary = norm.split(/[/&,、+，]|(\s+feat\.?\s+)|(\s+ft\.?\s+)/)[0] || norm;
  return normalizeText(primary);
}

export async function searchNexus(
  query: string,
  options: SonicSearchOptions & { request?: Request } = {},
  env?: AppEnv,
): Promise<NexusSearchResult> {
  const timeoutMs = getSonicConfig(env).timeoutMs;
  const budget = createRuntimeAbortBudget(
    [options.signal, options.request?.signal], options.interactive ? Math.min(timeoutMs, 2500) : timeoutMs,
  );
  try {
    budget.signal.throwIfAborted();
    const result = await searchNexusWithinBudget(query, { ...options, signal: budget.signal }, env);
    options.signal?.throwIfAborted();
    options.request?.signal.throwIfAborted();
    return result;
  } finally {
    budget.dispose();
  }
}

async function searchNexusWithinBudget(
  query: string,
  options: SonicSearchOptions & { request?: Request },
  env?: AppEnv,
): Promise<NexusSearchResult> {
  const config = getSonicConfig(env);
  const attempts: SonicAttempt[] = [];
  let degraded = false;
  let degradedReason: string | undefined;
  let circuitState: CircuitState | undefined;
  const signal = options.signal;
  const throwIfCancelled = () => {
    if (signal?.reason?.name !== 'TimeoutError') signal?.throwIfAborted();
  };

  const page = options.page || 1;
  const count = Math.min(50, Math.max(1, options.count || 20));
  const isSinglePlatform = Boolean(options.platform && options.platform !== 'nexus' && options.platform !== 'all');

  // 1. Primary Hop (when running on Cloudflare Pages): Linux VPS Local Engine
  if (config.enableLocalEngine && !isSinglePlatform) {
    const q = new URLSearchParams({
      q: query,
      page: String(page),
      count: String(count),
    });
    if (options.nocache) q.set('nocache', '1');
    if (options.interactive) q.set('interactive', '1');
    const engineTimeout = Math.min(config.engineTimeoutMs, config.timeoutMs, options.interactive ? 1500 : Infinity);
    const engineRes = await callLocalEngineJson<{
      brand?: string;
      data?: SonicSearchData;
      meta?: { attempts?: SonicAttempt[] };
    }>(`/api/sonic/search/nexus?${q.toString()}`, env, {
      request: options.request,
      timeoutMs: engineTimeout,
      signal,
    });
    throwIfCancelled();
    circuitState = engineRes.circuitState;

    if (engineRes.ok && engineRes.data?.data && Array.isArray(engineRes.data.data.tracks)) {
      const attemptsFromEngine = engineRes.data.meta?.attempts;
      const upstreamAttempts = (Array.isArray(attemptsFromEngine) ? attemptsFromEngine : []).map((a) => ({
        ...a,
        via: a.via || 'local-engine',
        source: a.source || a.via || 'local-engine',
      }));
      return {
        data: engineRes.data.data,
        attempts: [
          { provider: 'local-engine', via: 'local-engine', source: 'local-engine', ok: true, ms: engineRes.latencyMs },
          ...upstreamAttempts,
        ],
        degraded: false,
        circuitState: 'CLOSED',
        noStore: restrictsSearchCaching(engineRes.cacheControl),
      };
    }

    if (engineRes.status === 429) {
      return {
        data: { query, page, count: 0, total: 0, totalKnown: false, tracks: [] },
        attempts: [{ provider: 'local-engine', ok: false, ms: engineRes.latencyMs, errorCode: 'UPSTREAM_RATE_LIMITED' }],
        degraded: true, allProvidersFailed: true, noStore: true,
      };
    }
    degraded = true;
    degradedReason = engineRes.error || 'local_engine_unavailable';
    attempts.push({
      provider: 'local-engine',
      via: 'local-engine',
      source: 'local-engine',
      ok: false,
      ms: engineRes.latencyMs,
      error: degradedReason,
      ...(engineRes.errorCode === UPSTREAM_TIMEOUT || engineRes.status === 504 ? { errorCode: UPSTREAM_TIMEOUT } : {}),
    });
  }

  // 2. Local / Direct Native Providers (Linux Engine primary OR Cloudflare Edge graceful degradation)
  const activeProviders: SonicProviderAdapter[] = [];
  if (!signal?.aborted) {
    if (isSinglePlatform) {
      const single = getProvider(options.platform!);
      if (single?.search && single.isEnabled(env)) activeProviders.push(single);
    } else {
      if (config.enableSynthetic && syntheticProvider.search) activeProviders.push(syntheticProvider);
      if (config.enableNetease && neteaseProvider.search) activeProviders.push(neteaseProvider);
      if (config.enableQq && qqProvider.search) activeProviders.push(qqProvider);
      if (config.enableKugou && kugouProvider.search) activeProviders.push(kugouProvider);
      if (config.enableKuwo && kuwoProvider.search) activeProviders.push(kuwoProvider);
    }
  }

  const via = config.runtime === 'linux-engine' ? 'local-engine' : 'cf-direct';
  const formatProviderName = (rawName: string) =>
    config.runtime === 'linux-engine' ? `local-${rawName}` : rawName;

  if (activeProviders.length === 0 && !isSinglePlatform) {
    attempts.push({
      provider: 'nexus',
      via,
      source: via,
      ok: false,
      ms: 0,
      error: 'No enabled search providers',
    });
  }

  // Catalogs expect separate artist/title/edition terms. Preserve literal hyphens
  // inside names and leave the user's displayed query and cache identity intact.
  const editionQuery = query.trim().match(/^(.+?)\s+(伴奏|純音樂|纯音乐|instrumental|karaoke)\s*[-–—]\s*(.+)$/i);
  const providerQuery = editionQuery
    ? toSimplifiedChinese(`${editionQuery[3]} ${editionQuery[1]} ${editionQuery[2]}`)
    : query;

  // Parallel Execution with timeout isolation & Promise.allSettled
  const results = await Promise.allSettled(
    activeProviders.map(async (provider) => {
      const pStart = Date.now();
      const pLabel = formatProviderName(String(provider.name));
      try {
        signal?.throwIfAborted();
        const tracks = await provider.search!(providerQuery, {
          page,
          count,
          env,
          signal,
          platform: options.platform,
        });
        signal?.throwIfAborted();

        const attempt: SonicAttempt = {
          provider: pLabel,
          via,
          source: via,
          // An empty array is a valid successful search response. Provider
          // failures are represented by the catch branch below.
          ok: true,
          ms: Date.now() - pStart,
        };
        return { provider: String(provider.name), tracks, attempt };
      } catch (err: any) {
        const timedOut = err?.name === 'TimeoutError';
        const rateLimited = Number(err?.status) === 429 || /HTTP 429(?:\b|$)/i.test(String(err?.message || ''));
        const attempt: SonicAttempt = {
          provider: pLabel,
          via,
          source: via,
          ok: false,
          ms: Date.now() - pStart,
          error: timedOut ? 'Upstream search timeout' : redactSensitiveString(err?.message || 'Upstream search failed'),
          errorCode: timedOut ? UPSTREAM_TIMEOUT : rateLimited ? 'UPSTREAM_RATE_LIMITED' : undefined,
        };
        return { provider: String(provider.name), tracks: [], attempt };
      }
    }),
  );

  throwIfCancelled();
  // Collect all returned tracks with original provider rank
  interface RankedTrack {
    track: SonicSearchTrack;
    rank: number;
    provider: string;
  }
  const allRankedTracks: RankedTrack[] = [];
  let hasMore = false;
  for (const r of results) {
    if (r.status === 'fulfilled' && Array.isArray(r.value.tracks)) {
      attempts.push(r.value.attempt);
      hasMore ||= r.value.tracks.length >= count;
      r.value.tracks.forEach((t, idx) => {
        if (t && t.title) {
          allRankedTracks.push({ track: t, rank: idx, provider: r.value.provider });
        }
      });
    }
  }

  // 3. External Source Fallback: GDStudio
  if (allRankedTracks.length === 0 && !signal?.aborted && config.enableGdstudio && gdstudioProvider.search) {
    const gStart = Date.now();
    try {
      const gTracks = await gdstudioProvider.search(providerQuery, {
        page,
        count,
        platform: options.platform,
        env,
        signal,
      });
      signal?.throwIfAborted();
      attempts.push({
        provider: 'gdstudio',
        via: 'third-party',
        source: 'third-party',
        ok: true,
        ms: Date.now() - gStart,
      });
      hasMore ||= gTracks.length >= count;
      gTracks.forEach((t, idx) => {
        if (t && t.title) allRankedTracks.push({ track: t, rank: idx, provider: 'gdstudio' });
      });
    } catch (err: any) {
      throwIfCancelled();
      const timedOut = err?.name === 'TimeoutError';
      attempts.push({
        provider: 'gdstudio',
        via: 'third-party',
        source: 'third-party',
        ok: false,
        ms: Date.now() - gStart,
        error: timedOut ? 'Upstream search timeout' : redactSensitiveString(err?.message || 'GDStudio fallback error'),
        ...(timedOut ? { errorCode: UPSTREAM_TIMEOUT } : {}),
      });
    }
  }

  // Multi-Attribute Canonical Song Clustering & Merging
  // A title fingerprint only selects candidates; album, edition and duration determine compatibility.
  const trackClusters: Array<{
    track: SonicSearchTrack;
    occurrenceCount: number;
    bestRank: number;
    cleanAlbum: string;
  }> = [];
  const clustersByTitleArtist = new Map<string, (typeof trackClusters)[number][]>();
  // Duration tolerance is nontransitive. Choose representatives in stable provider/ID order;
  // the original upstream ranks still determine result ordering below.
  allRankedTracks.sort((a, b) => a.provider.localeCompare(b.provider) ||
    String(a.track.platformId || a.track.id).localeCompare(String(b.track.platformId || b.track.id)));
  for (const { track, rank } of allRankedTracks) {
    if (!track.title) continue;
    const edition = classifyTrackEdition(track.title, track.album);
    const cleanT = edition === 'studio' ? extractCleanBaseTitle(track.title) : normalizeText(track.title);
    const cleanAr = cleanArtistForMatching(track.artist);
    const cleanAl = normalizeText(track.album || '');
    const trackDur = track.duration || 0;
    const titleArtistKey = JSON.stringify([cleanT, cleanAr, edition]);
    const existingCluster = clustersByTitleArtist.get(titleArtistKey)?.find(c => {
      if (trackDur && c.track.sources.some(s => s.duration && Math.abs(s.duration - trackDur) > 4)) return false;
      return !c.cleanAlbum || !cleanAl || c.cleanAlbum === cleanAl;
    });

    const origPlat = track.platform || track.source || 'netease';
    const canonicalId = track.platformId || track.id;
    const source = track.sources?.find(item => item.platform === origPlat && item.platformId === canonicalId);
    const candidate: SonicSearchSource = { platform: origPlat, platformId: canonicalId, duration: track.duration };
    if (source?.availability) candidate.availability = source.availability;
    if (track.streamType === 'unavailable') candidate.availability = 'unavailable';
    const streamType = track.streamType === 'full' && !track.mediaMetadataVerified ? undefined : track.streamType;
    const qParams = `id=${encodeURIComponent(canonicalId)}&source=${encodeURIComponent(origPlat)}&title=${encodeURIComponent(track.title || '')}&artist=${encodeURIComponent(track.artist || '')}`;

    if (existingCluster) {
      existingCluster.occurrenceCount += 1;
      if (rank < existingCluster.bestRank) {
        existingCluster.bestRank = rank;
      }

      const existing = existingCluster.track;
      const existingQualities = existing.qualities || [];
      for (const option of requestOptions(origPlat, qParams)) {
        if (!existingQualities.some(q => q.level === option.level)) existingQualities.push(option);
      }
      existing.qualities = existingQualities;

      // If incoming track is from NetEase and current is not, use NetEase ID internally for highest stream compatibility
      const preferIncoming = origPlat === 'netease' && existing.sources[0]?.platform !== 'netease';
      if (preferIncoming) {
        existing.platform = origPlat;
        existing.source = origPlat;
        existing.platformId = track.platformId;
        existing.id = track.platformId;
        existing.urlId = track.platformId;
        existing.lyricId = track.lyricId || track.platformId;
        existing.streamUrl = `/api/music/stream?${qParams}`;
        existing.mediaMetadataVerified = track.mediaMetadataVerified;
        existing.qualityBadge = track.mediaMetadataVerified ? track.qualityBadge : undefined;
        existing.streamType = streamType;
        if (track.picId) existing.picId = track.picId;
      }

      // Enrich missing album / cover metadata
      if (!existing.album && track.album) {
        existing.album = track.album;
        existingCluster.cleanAlbum = cleanAl;
      }
      const cleanTrackCover = track.cover ? track.cover.replace('{size}', '400').replace('http://', 'https://') : '';
      const cleanTrackArtistPic = track.artistPic ? track.artistPic.replace('{size}', '400').replace('http://', 'https://') : '';

      if (cleanTrackArtistPic && !existing.artistPic) existing.artistPic = cleanTrackArtistPic;
      if (!existing.cover && cleanTrackCover) {
        existing.cover = cleanTrackCover;
        existing.coverUrl = cleanTrackCover;
      }
      if ((!existing.duration || existing.duration === 0) && track.duration) {
        existing.duration = track.duration;
      }

      // Record per-platform source IDs for cross-provider lyric/stream resolution
      if (!existing.sources.some(s => s.platform === origPlat && s.platformId === canonicalId)) {
        if (preferIncoming) existing.sources.unshift(candidate);
        else existing.sources.push(candidate);
      }
    } else {
      const cleanCover = track.cover ? track.cover.replace('{size}', '400').replace('http://', 'https://') : '';
      const cleanArtistPic = track.artistPic ? track.artistPic.replace('{size}', '400').replace('http://', 'https://') : '';
      const finalCover = cleanCover || cleanArtistPic || (track.artist ? `/api/music/cover?artist=${encodeURIComponent(track.artist)}` : '');

      const sha = deterministicHash16(JSON.stringify([titleArtistKey, cleanAl, trackDur]));
      const mergedTrack: SonicSearchTrack = {
        id: canonicalId,
        sha,
        title: track.title,
        name: track.title,
        artist: track.artist,
        album: track.album || '',
        duration: track.duration || 0,
        cover: finalCover,
        coverUrl: finalCover,
        artistPic: cleanArtistPic || finalCover,
        platform: origPlat,
        platformId: canonicalId,
        qualities: requestOptions(origPlat, qParams),
        ...(track.mediaMetadataVerified ? { mediaMetadataVerified: true, qualityBadge: track.qualityBadge } : {}),
        streamType,
        streamUrl: `/api/music/stream?${qParams}`,
        sources: [candidate],
        picId: track.picId,
        lyricId: track.lyricId || canonicalId,
        urlId: track.urlId || canonicalId,
        source: origPlat,
      };

      trackClusters.push({
        track: mergedTrack,
        occurrenceCount: 1,
        bestRank: rank,
        cleanAlbum: cleanAl,
      });
      const created = trackClusters[trackClusters.length - 1];
      const titleClusters = clustersByTitleArtist.get(titleArtistKey) || [];
      titleClusters.push(created);
      clustersByTitleArtist.set(titleArtistKey, titleClusters);
    }
  }

  // Weight Calculation & Ranking Algorithm
  // Factors: Query Match (Exact/Prefix/Contain) + Repetition Consensus (occurrenceCount) + Click Popularity (bestRank) + Quality Tier
  const qClean = normalizeText(query);
  const qWords = (query || '').toLowerCase().trim().split(/\s+/).filter(Boolean);

  const scoredTracks = trackClusters.map((cluster) => {
    const t = cluster.track;
    const tNorm = normalizeText(t.title);
    const arNorm = normalizeText(t.artist);
    const alNorm = normalizeText(t.album);

    let score = 0;

    // 1. Search Result Match Score (0 - 1500)
    if (tNorm === qClean) {
      score += 1500; // Exact title match
    } else if (tNorm.startsWith(qClean)) {
      score += 900;
    } else if (tNorm.includes(qClean)) {
      score += 600;
    } else if (qWords.length > 0 && qWords.every((w) => tNorm.includes(w))) {
      score += 500;
    }

    // Artist query match bonus (0 - 600)
    if (arNorm === qClean) {
      score += 600;
    } else if (arNorm.includes(qClean)) {
      score += 350;
    }

    // Album query match bonus (0 - 200)
    if (alNorm && alNorm.includes(qClean)) {
      score += 200;
    }

    // 2. Repetition / Cross-Source Consensus Weight (重复次数最多的版本加权)
    // Up to 4 sources agreeing on the canonical track
    score += Math.min(1000, cluster.occurrenceCount * 250);

    // 3. Click / Popularity Rank Weight (最多人点击的版本加权)
    // Upstream providers rank top songs by click/play counts
    score += Math.max(0, 400 - cluster.bestRank * 60);

    // 4. Audio Quality Tier Bonus (SQ/HQ versions)
    if (t.qualityBadge === 'SQ') {
      score += 100;
    } else if (t.qualityBadge === 'HQ') {
      score += 50;
    }

    return { track: t, score };
  });

  // Sort descending by calculated weight score
  scoredTracks.sort((a, b) => b.score - a.score);

  const finalTracks = scoredTracks.map(({ track }) => {
    if (track.streamType === 'unavailable' && track.sources.some(source => source.availability !== 'unavailable')) {
      track.streamType = undefined;
    }
    return track;
  });
  const allProvidersFailed = attempts.length > 0 && attempts.every((attempt) => !attempt.ok);
  if (allProvidersFailed && finalTracks.length === 0) {
    degraded = true;
    degradedReason = degradedReason || 'all_providers_failed';
  }

  // Non-blocking catalog enrichment for local recommendation & smart-search index
  if (finalTracks.length > 0) {
    import('./recommend/memory-store')
      .then(async ({ getRecommendStore }) => {
        const { toCanonicalTrack } = await import('./recommend/track-canonical');
        const store = getRecommendStore(env);
        const canonicals = finalTracks
          .map((t, idx) => toCanonicalTrack(t, { rank: idx }))
          .filter((x): x is NonNullable<typeof x> => Boolean(x));
        if (canonicals.length > 0) store.upsertTracks(canonicals);
      })
      .catch(() => {});
  }

  return {
    data: {
      query,
      page,
      count: finalTracks.length,
      total: finalTracks.length,
      totalKnown: false,
      hasMore,
      tracks: finalTracks.map(track => preferEdgeSearchSource(track, config)),
    },
    attempts,
    degraded: finalTracks.length === 0 && degraded,
    degradedReason: finalTracks.length === 0 ? degradedReason : undefined,
    allProvidersFailed,
    circuitState,
  };
}
