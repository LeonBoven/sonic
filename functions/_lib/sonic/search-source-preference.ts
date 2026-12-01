import type { SonicConfig } from './config';
import { requestOptions } from './quality-options';
import type { SonicSearchSource, SonicSearchTrack } from './types';

function priority(source: SonicSearchSource): number {
  if (source.availability === 'unavailable') return -1;
  return source.platform === 'kuwo' || (source.platform === 'netease' && source.availability === 'free') ? 1 : 0;
}

/** Rank existing candidates only. Catalog access hints are not media verification. */
export function preferEdgeSearchSource(track: SonicSearchTrack, config: SonicConfig): SonicSearchTrack {
  if (config.runtime !== 'cf-pages' || config.enableLocalEngine || track.sources.length === 0) return track;
  const current = track.sources.find(source => source.platform === track.platform && source.platformId === track.platformId)
    || track.sources[0];
  const preferred = track.sources.reduce((best, candidate) =>
    priority(candidate) > priority(best) ? candidate : best, current);
  const sources = [preferred, ...track.sources.filter(source => source !== preferred)];
  if (preferred === current) {
    return {
      ...track,
      sources,
      streamType: sources.every(source => source.availability === 'unavailable') ? 'unavailable' : track.streamType,
    };
  }

  const { platform, platformId } = preferred;
  const params = new URLSearchParams({ id: platformId, source: platform, title: track.title, artist: track.artist });
  return {
    ...track,
    id: platformId,
    platform,
    source: platform,
    platformId,
    urlId: platformId,
    lyricId: platformId,
    picId: undefined,
    sources,
    qualities: requestOptions(platform, params.toString()),
    streamUrl: `/api/music/stream?${params}`,
    mediaMetadataVerified: false,
    qualityBadge: undefined,
    streamType: undefined,
  };
}
