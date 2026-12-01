import { requestOption, requestOptions } from '../quality-options';
// Sonic Intelligent Recommendation & Smart Search — Canonical Track Normalization & Cross-Platform Merging

import type { SonicQualityOption, SonicSearchSource, SonicSearchTrack } from '../types';
import type {
  CanonicalTrack,
  ComputedPopularity,
  RecommendationExplanation,
  RecommendedTrack,
  ScoreSourceKind,
  TrackEdition,
} from './types';
import {
  classifyTrackEdition,
  compactNormalize,
  extractCleanBaseTitle,
  extractGenresAndTags,
  inferTrackLanguage,
  resolveCanonicalArtist,
  splitArtists,
  toPinyinInfo,
  toSimplifiedChinese,
} from './text-norm';

const FEATURE_VERSION = 1;

// Deterministic 64-bit dual-hash (FNV-1a + Murmur mix) -> 16 hex chars
export function deterministicHash16(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0xdeadbeef;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 = Math.imul(h2 ^ ch, 0x5bd1e995);
    h2 ^= h2 >>> 15;
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 0x85ebca6b);
  h2 = Math.imul(h2 ^ (h2 >>> 13), 0xc2b2ae35);
  const p1 = ((h1 ^ (h1 >>> 13)) >>> 0).toString(16).padStart(8, '0');
  const p2 = ((h2 ^ (h2 >>> 16)) >>> 0).toString(16).padStart(8, '0');
  return `${p1}${p2}`;
}

export function computeCanonicalTrackId(
  cleanTitle: string,
  canonicalArtist: string,
  edition: TrackEdition = 'studio',
): string {
  const normTitle = cleanTitle || 'untitled';
  const normArtist = compactNormalize(canonicalArtist) || 'unknown';
  return `trk_${deterministicHash16(`${normTitle}:::${normArtist}:::${edition}`)}`;
}

export function isPlayableTrack(track: Pick<CanonicalTrack, 'streamType' | 'providerTrackId' | 'availableSources'>): boolean {
  if (track.streamType === 'unavailable') return false;
  if (!track.providerTrackId && (!track.availableSources || track.availableSources.length === 0)) {
    return false;
  }
  return true;
}

export function toCanonicalTrack(
  raw: Record<string, any>,
  options?: {
    rank?: number;
    externalPopularity?: number;
    explicitGenres?: string[];
    nowMs?: number;
  },
): CanonicalTrack | null {
  const rawTitle = String(raw?.title || raw?.name || '').trim();
  if (!rawTitle) return null;

  const rawArtist = String(
    raw?.artist ||
      (Array.isArray(raw?.artists)
        ? raw.artists.map((a: any) => (typeof a === 'string' ? a : a?.name || '')).filter(Boolean).join(' / ')
        : '') ||
      '未知歌手',
  ).trim();
  const rawAlbum = String(raw?.album?.name ?? raw?.album ?? '').trim();
  const durationRaw = Number(raw?.duration ?? raw?.dt ?? 0);
  // Normalize ms vs seconds (NetEase `dt` can be ms if > 3600)
  const duration = Number.isFinite(durationRaw) && durationRaw > 0
    ? durationRaw > 3600
      ? Math.round(durationRaw / 1000)
      : Math.round(durationRaw)
    : 0;

  let edition = (raw?.edition as TrackEdition) || classifyTrackEdition(rawTitle, rawAlbum);
  if (edition === 'studio' && duration > 0 && duration < 42 && /(片段|铃声|preview|试听)/i.test(rawTitle)) {
    edition = 'demo';
  }

  const cleanTitle = extractCleanBaseTitle(rawTitle);
  const simpTitle = toSimplifiedChinese(rawTitle);
  const artists = splitArtists(rawArtist);
  const primaryArtist = artists[0] || rawArtist;
  const canonicalArtist = resolveCanonicalArtist(primaryArtist);
  const py = toPinyinInfo(`${simpTitle} ${canonicalArtist}`);
  const titlePy = toPinyinInfo(simpTitle);
  const cleanAlbum = compactNormalize(rawAlbum);

  const language =
    (raw?.language as CanonicalTrack['language']) ||
    inferTrackLanguage(rawTitle, canonicalArtist, rawAlbum, edition);
  const { genres, tags } = extractGenresAndTags({
    title: rawTitle,
    artist: canonicalArtist,
    album: rawAlbum,
    edition,
    language,
    explicitGenres: options?.explicitGenres || raw?.genres,
  });

  const origPlatRaw = String(raw?.platform || raw?.source || 'netease').toLowerCase();
  const initialSources: SonicSearchSource[] = Array.isArray(raw?.sources)
    ? raw.sources
        .filter((s: any) => s && s.platform && s.platformId)
        .map((s: any) => ({
          platform: String(s.platform).toLowerCase(),
          platformId: String(s.platformId),
          duration: s.duration ?? (duration || undefined),
          quality: s.quality,
          ...(s.availability === 'free' || s.availability === 'unavailable' ? { availability: s.availability } : {}),
        }))
    : [];

  const rawId = String(raw?.platformId || raw?.id || '').trim();
  let primaryProvider = origPlatRaw === 'sonic' && initialSources[0]?.platform
    ? initialSources[0].platform
    : origPlatRaw === 'sonic'
      ? 'netease'
      : origPlatRaw;
  let primaryProviderId =
    origPlatRaw === 'sonic' && initialSources[0]?.platformId
      ? initialSources[0].platformId
      : rawId;

  if (!primaryProviderId && initialSources.length > 0) {
    primaryProvider = initialSources[0].platform;
    primaryProviderId = initialSources[0].platformId;
  }

  const sourceIds: Record<string, string> = {};
  if (primaryProvider && primaryProviderId && primaryProvider !== 'sonic') {
    sourceIds[primaryProvider] = primaryProviderId;
  }
  for (const s of initialSources) {
    if (s.platform && s.platformId && s.platform !== 'sonic') {
      sourceIds[s.platform] = s.platformId;
    }
  }
  if (raw?.sourceIds && typeof raw.sourceIds === 'object') {
    for (const [k, v] of Object.entries(raw.sourceIds)) {
      if (v) sourceIds[k.toLowerCase()] = String(v);
    }
  }

  const availableSources: SonicSearchSource[] = [];
  const seenSourceKeys = new Set<string>();
  const pushSource = (s: SonicSearchSource) => {
    const key = `${s.platform}:${s.platformId}`;
    if (!s.platform || !s.platformId || seenSourceKeys.has(key)) return;
    seenSourceKeys.add(key);
    availableSources.push(s);
  };
  for (const s of initialSources) pushSource(s);
  for (const [plat, pid] of Object.entries(sourceIds)) {
    pushSource({ platform: plat, platformId: pid, duration: duration || undefined });
  }

  // This constructor is used by SERVER catalog/search imports, never behavior
  // ingestion. IDs are derived from metadata rather than caller-selected keys.
  const canonicalTrackId = computeCanonicalTrackId(cleanTitle, canonicalArtist, edition);
  const mvSourceIds: Record<string, string> = {};
  const mvId = raw?.mvId ?? raw?.mvid ?? raw?.mv;
  if ((typeof mvId === 'string' || typeof mvId === 'number') &&
      /^[a-zA-Z0-9_-]{1,128}$/.test(String(mvId)) && String(mvId) !== '0') {
    mvSourceIds[primaryProvider] = String(mvId);
  }

  const rawCover = String(raw?.coverUrl || raw?.cover || '').trim();
  const cleanCover = rawCover
    ? rawCover.replace('{size}', '400').replace(/^http:\/\//i, 'https://')
    : `/api/music/cover?artist=${encodeURIComponent(canonicalArtist || primaryArtist)}`;

  const cleanArtistPic = raw?.artistPic
    ? String(raw.artistPic).replace('{size}', '400').replace(/^http:\/\//i, 'https://')
    : cleanCover;

  const rankScore =
    options?.externalPopularity !== undefined
      ? options.externalPopularity
      : typeof raw?.externalPopularity === 'number'
        ? raw.externalPopularity
        : options?.rank !== undefined
          ? Math.max(10, 92 - options.rank * 3.5)
          : 45;

  const now = options?.nowMs ?? Date.now();

  return {
    canonicalTrackId,
    provider: primaryProvider || 'netease',
    providerTrackId: primaryProviderId || canonicalTrackId,
    title: rawTitle,
    cleanTitle,
    simpTitle,
    pinyinFull: titlePy.full || py.full,
    pinyinInitials: titlePy.initials || py.initials,
    artists,
    primaryArtist,
    canonicalArtist,
    album: rawAlbum,
    cleanAlbum,
    duration,
    edition,
    language,
    genres,
    tags,
    releaseDate: raw?.releaseDate ? String(raw.releaseDate) : undefined,
    coverUrl: cleanCover,
    artistPic: cleanArtistPic,
    qualityBadge: raw.mediaMetadataVerified ? raw.qualityBadge : undefined,
    qualities: Array.isArray(raw?.qualities) ? raw.qualities : undefined,
    mediaMetadataVerified: raw.mediaMetadataVerified === true,
    streamType: raw.streamType === 'full' && !raw.mediaMetadataVerified ? undefined : raw.streamType,
    sourceIds,
    ...(Object.keys(mvSourceIds).length ? { mvSourceIds } : {}),
    availableSources,
    externalPopularity: Math.max(0, Math.min(100, rankScore)),
    featureVersion: FEATURE_VERSION,
    firstSeenAt: typeof raw?.firstSeenAt === 'number' ? raw.firstSeenAt : now,
    updatedAt: now,
  };
}

export function canMergeCanonicalTracks(a: CanonicalTrack, b: CanonicalTrack): boolean {
  if (a.edition !== b.edition) return false;
  if (a.cleanAlbum && b.cleanAlbum && a.cleanAlbum !== b.cleanAlbum) return false;
  if (a.edition !== 'studio' && compactNormalize(a.title) !== compactNormalize(b.title)) return false;
  const durations = [a.duration, b.duration, ...(a.availableSources || []).map(s => s.duration), ...(b.availableSources || []).map(s => s.duration)];
  let longest = 0;
  let shortest = Infinity;
  for (const value of durations) {
    if (!value || value <= 0) continue;
    shortest = Math.min(shortest, value);
    longest = Math.max(longest, value);
    if (longest - shortest > 4) return false;
  }
  if (!a.cleanTitle || a.cleanTitle !== b.cleanTitle) return false;
  if (compactNormalize(a.canonicalArtist) !== compactNormalize(b.canonicalArtist)) return false;
  return true;
}

export function trackSourceKeys(track: CanonicalTrack): Map<string, string> {
  const keys = new Map<string, string>();
  for (const [platform, id] of Object.entries(track.sourceIds || {})) {
    if (platform && id) keys.set(`${platform}:${id}`, id);
  }
  for (const { platform, platformId } of track.availableSources || []) {
    if (platform && platformId) keys.set(`${platform}:${platformId}`, platformId);
  }
  if (track.provider && track.providerTrackId) {
    keys.set(`${track.provider}:${track.providerTrackId}`, track.providerTrackId);
  }
  return keys;
}

/** Retain the original catalog ID and the historical duration suffix where possible. */
export function findOrMergeRecording(
  incoming: CanonicalTrack,
  lookup: (id: string) => CanonicalTrack | null | undefined,
): CanonicalTrack {
  const base = incoming.canonicalTrackId;
  const existing = lookup(base);
  if (!existing) return incoming;
  if (canMergeCanonicalTracks(existing, incoming)) return mergeCanonicalTracks(existing, incoming);

  const albumKey = deterministicHash16(JSON.stringify([incoming.cleanAlbum, compactNormalize(incoming.title)]));
  const seconds = incoming.duration || 0;
  const preferred = `${base}_${seconds || 'alt'}`;
  // Search nearby duration suffixes as different providers can round the same recording differently.
  for (let duration = Math.max(0, seconds - 4); duration <= seconds + 4; duration++) {
    const prefix = `${base}_${duration || 'alt'}`;
    for (const id of [prefix, `${prefix}_${albumKey}`]) {
      const alternative = lookup(id);
      if (alternative && canMergeCanonicalTracks(alternative, incoming)) {
        return mergeCanonicalTracks(alternative, incoming);
      }
    }
  }
  const canonicalTrackId = lookup(preferred) ? `${preferred}_${albumKey}` : preferred;
  return { ...incoming, canonicalTrackId };
}

const PROVIDER_PRIORITY: Record<string, number> = {
  netease: 4,
  qq: 3,
  kugou: 3,
  kuwo: 2,
  gdstudio: 1,
};

export function mergeCanonicalTracks(existing: CanonicalTrack, incoming: CanonicalTrack): CanonicalTrack {
  // Prefer higher-compatibility playable provider ID
  const existingPrio = PROVIDER_PRIORITY[existing.provider] || 0;
  const incomingPrio = PROVIDER_PRIORITY[incoming.provider] || 0;
  const preferIncoming =
    (existing.streamType === 'unavailable' && incoming.streamType !== 'unavailable') ||
    (existing.streamType === 'trial' && incoming.streamType === 'full') ||
    (incoming.streamType !== 'unavailable' && incomingPrio > existingPrio);

  const provider = preferIncoming ? incoming.provider : existing.provider;
  const providerTrackId = preferIncoming ? incoming.providerTrackId : existing.providerTrackId;

  // Source IDs must align with the chosen primary provider: the winning provider's source ID must never be overwritten
  const mergedSourceIds: Record<string, string> = preferIncoming
    ? { ...existing.sourceIds, ...incoming.sourceIds }
    : { ...incoming.sourceIds, ...existing.sourceIds };

  const seenSources = new Set<string>();
  const mergedSources: SonicSearchSource[] = [];
  const primarySources = preferIncoming
    ? [...incoming.availableSources, ...existing.availableSources]
    : [...existing.availableSources, ...incoming.availableSources];
  for (const s of primarySources) {
    const key = `${s.platform}:${s.platformId}`;
    if (!s.platform || !s.platformId || seenSources.has(key)) continue;
    seenSources.add(key);
    mergedSources.push(s);
  }

  const primary = preferIncoming ? incoming : existing;

  const mergedGenres = Array.from(new Set([...existing.genres, ...incoming.genres]));
  const mergedTags = Array.from(new Set([...existing.tags, ...incoming.tags]));

  const hasRealCover = (url: string) => Boolean(url && !url.startsWith('/api/music/cover?artist='));
  const coverUrl = hasRealCover(existing.coverUrl)
    ? existing.coverUrl
    : hasRealCover(incoming.coverUrl)
      ? incoming.coverUrl
      : existing.coverUrl || incoming.coverUrl;

  return {
    ...existing,
    provider,
    providerTrackId,
    album: existing.album || incoming.album,
    cleanAlbum: existing.cleanAlbum || incoming.cleanAlbum,
    duration: existing.duration || incoming.duration,
    language: existing.language !== 'unknown' ? existing.language : incoming.language,
    genres: mergedGenres,
    tags: mergedTags,
    releaseDate: existing.releaseDate || incoming.releaseDate,
    coverUrl,
    artistPic: existing.artistPic || incoming.artistPic,
    qualityBadge: primary.mediaMetadataVerified ? primary.qualityBadge : undefined,
    mediaMetadataVerified: primary.mediaMetadataVerified,
    streamType: primary.streamType === 'full' && !primary.mediaMetadataVerified ? undefined : primary.streamType,
    sourceIds: mergedSourceIds,
    mvSourceIds: { ...incoming.mvSourceIds, ...existing.mvSourceIds },
    availableSources: mergedSources,
    externalPopularity: Math.max(existing.externalPopularity, incoming.externalPopularity),
    firstSeenAt: Math.min(existing.firstSeenAt, incoming.firstSeenAt),
    updatedAt: Math.max(existing.updatedAt, incoming.updatedAt),
  };
}

export function buildQualitiesForCanonical(track: CanonicalTrack): SonicQualityOption[] {
  if (Array.isArray(track.qualities) && track.qualities.length > 0) {
    return track.qualities.filter(q => ['lossless', 'exhigh', 'standard'].includes(q.level)).map(q => requestOption(q.level, q.streamUrl));
  }
  const origPlat = track.provider || 'netease';
  const pid = track.providerTrackId || track.canonicalTrackId;
  const qParams = `id=${encodeURIComponent(pid)}&source=${encodeURIComponent(origPlat)}&title=${encodeURIComponent(track.title)}&artist=${encodeURIComponent(track.primaryArtist)}`;
  return requestOptions(origPlat, qParams);
}

export function canonicalToSonicTrack(track: CanonicalTrack): SonicSearchTrack {
  const origPlat = track.provider || 'netease';
  const pid = track.providerTrackId || track.canonicalTrackId;
  const artistDisplay = track.artists.length > 1 ? track.artists.join(' / ') : track.primaryArtist;
  const qParams = `id=${encodeURIComponent(pid)}&source=${encodeURIComponent(origPlat)}&title=${encodeURIComponent(track.title)}&artist=${encodeURIComponent(artistDisplay)}`;
  const qualities = buildQualitiesForCanonical(track);
  const sources: SonicSearchSource[] =
    track.availableSources.length > 0
      ? track.availableSources
      : [{ platform: origPlat, platformId: pid, duration: track.duration || undefined }];

  return {
    id: pid,
    sha: track.canonicalTrackId.replace(/^trk_/, ''),
    title: track.title,
    name: track.title,
    artist: artistDisplay,
    album: track.album || '',
    duration: track.duration || 0,
    cover: track.coverUrl,
    coverUrl: track.coverUrl,
    artistPic: track.artistPic || track.coverUrl,
    platform: sources.length > 1 ? 'sonic' : origPlat,
    platformId: pid,
    sources,
    qualities,
    mediaMetadataVerified: track.mediaMetadataVerified === true,
    qualityBadge: track.mediaMetadataVerified ? track.qualityBadge : undefined,
    streamType: track.streamType === 'full' && !track.mediaMetadataVerified ? undefined : track.streamType,
    streamUrl: `/api/music/stream?${qParams}`,
    lyricId: pid,
    urlId: pid,
    source: sources.length > 1 ? 'sonic' : origPlat,
  };
}

export function canonicalToRecommendedTrack(
  track: CanonicalTrack,
  recommendScore: number,
  scoreSource: ScoreSourceKind,
  explanation: RecommendationExplanation,
  pop?: ComputedPopularity,
): RecommendedTrack {
  const base = canonicalToSonicTrack(track);
  return {
    ...base,
    canonicalTrackId: track.canonicalTrackId,
    edition: track.edition,
    language: track.language,
    genres: track.genres,
    recommendScore: Math.round(recommendScore * 10000) / 10000,
    scoreSource,
    explanation,
    ...(pop
      ? {
          popularity: {
            internalScore: Math.round(pop.internalScore * 10000) / 10000,
            externalChartScore: Math.round(pop.externalChartScore * 10000) / 10000,
            uniqueListeners: pop.uniqueListeners,
            effectivePlays: Math.round(pop.effectivePlays * 100) / 100,
            velocityScore: Math.round(pop.velocityScore * 10000) / 10000,
            confidence: Math.round(pop.confidence * 10000) / 10000,
          },
        }
      : {}),
  };
}
