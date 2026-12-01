// Sonic Gateway — Route Helpers for Pages Functions & Linux Local Engine
// Unified HTTP handling, engine auth, rate-limiting, `sonic:` multi-tier caching, and graceful degradation

import type { SonicQueryParams, SonicMeta, SonicErrorResponse } from './types';
import { jsonResponse, handleOptions } from '../http';
import { getSonicConfig } from './config';
import { getSonicCachedJson, putSonicCachedJson, withSonicJsonSingleFlight } from './cache';
import { checkEngineAccess, evaluateGatewayRateLimit, buildRateLimitErrorResponse, isSameOriginRequest } from './security';
import { computeContentPolicyEpoch, isSourceEnabledByPolicy, normalizeLyricsSourceId, normalizeSourceId } from './licensing';
import { recordLicensingBlockMetric, redactSensitiveString } from './observability';
import { extractAuthCredentials } from '../auth';
import { checkEngineIdentityAccess } from './engine-identity';
import { callLocalEngineJson, createRuntimeAbortBudget } from './local-engine';
import { UPSTREAM_TIMEOUT } from './request-budget';
import { hasSearchTimeout } from './search-cache-policy';

export { handleOptions };

// Lyric source policy is enforced at the origin on every request.
export const LYRICS_CACHE_CONTROL = 'private, no-store';

const MAX_SEARCH_QUERY_LEN = 256;
const MAX_LYRICS_FIELD_LEN = 200;
const MAX_ID_FIELD_LEN = 128;

function cleanParam(value: string | null | undefined, maxLen: number): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, maxLen) : undefined;
}

/**
 * Bounds a free-text query parameter before it reaches regexes, upstream
 * searches or shared cache keys. Defaults to 200 characters.
 */
export function clampQueryParam(
  value: string | null | undefined,
  maxLen = 200,
): string | undefined {
  const bounded = Math.max(1, Math.min(1024, Math.floor(maxLen) || 200));
  return cleanParam(value, bounded);
}

export function parseLyricsParams(url: URL): SonicQueryParams {
  const title = cleanParam(url.searchParams.get('title') || url.searchParams.get('name'), MAX_LYRICS_FIELD_LEN);
  const artist = cleanParam(url.searchParams.get('artist') || url.searchParams.get('singer'), MAX_LYRICS_FIELD_LEN);
  const album = cleanParam(url.searchParams.get('album'), MAX_LYRICS_FIELD_LEN);
  const durationStr = url.searchParams.get('duration');
  const duration = durationStr ? parseFloat(durationStr) : undefined;
  const ncmMusicId = cleanParam(url.searchParams.get('ncmMusicId'), MAX_ID_FIELD_LEN);
  const qqMusicId = cleanParam(url.searchParams.get('qqMusicId'), MAX_ID_FIELD_LEN);
  const appleMusicId = cleanParam(url.searchParams.get('appleMusicId'), MAX_ID_FIELD_LEN);
  const spotifyId = cleanParam(url.searchParams.get('spotifyId'), MAX_ID_FIELD_LEN);
  const isrc = cleanParam(url.searchParams.get('isrc'), MAX_ID_FIELD_LEN);
  const platform = cleanParam(url.searchParams.get('platform'), MAX_ID_FIELD_LEN);
  const platformId = cleanParam(url.searchParams.get('platformId'), MAX_ID_FIELD_LEN);
  const prefer = (url.searchParams.get('prefer')?.trim() || 'auto') as any;
  const nocache = url.searchParams.has('nocache') || url.searchParams.has('_t');

  return {
    title,
    artist,
    album,
    duration,
    ncmMusicId,
    qqMusicId,
    appleMusicId,
    spotifyId,
    isrc,
    platform,
    platformId,
    prefer,
    nocache,
  };
}

export function parseSearchParams(url: URL): {
  query: string;
  page: number;
  count: number;
  nocache: boolean;
} {
  const query = (
    url.searchParams.get('q') ||
    url.searchParams.get('keyword') ||
    url.searchParams.get('name') ||
    url.searchParams.get('s') ||
    ''
  ).trim().slice(0, MAX_SEARCH_QUERY_LEN);
  const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1);
  const count = Math.min(50, Math.max(1, parseInt(url.searchParams.get('count') || url.searchParams.get('limit') || '20', 10) || 20));
  const nocache = url.searchParams.has('nocache') || url.searchParams.has('_t');

  return { query, page, count, nocache };
}

export function buildGatewayHeaders(extra: Record<string, string> = {}, degraded?: boolean, circuitState?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Sonic-Key, X-CFSolara-Key, X-Api-Key, X-Sonic-Anon-Id, X-Sonic-Personalization, X-Sonic-Context, Range',
    'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges, X-Sonic-Cache, X-Sonic-Provider, X-Sonic-Degraded, X-Sonic-Circuit, X-Sonic-Stream-Trial, X-Sonic-Release, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Backend, X-RateLimit-Degraded',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
    'Referrer-Policy': 'no-referrer',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    ...extra,
  };
  if (degraded) {
    headers['X-Sonic-Degraded'] = '1';
  }
  if (circuitState) {
    headers['X-Sonic-Circuit'] = circuitState;
  }
  return headers;
}

export function sonicError(code: string, message: string, status = 400, meta?: Partial<SonicMeta>): Response {
  const degraded = Boolean(meta?.degraded);
  const body: SonicErrorResponse = {
    brand: 'Sonic',
    error: {
      code,
      message,
    },
    meta: {
      cached: false,
      cacheLevel: 'none',
      latencyMs: 0,
      provider: 'none',
      attempts: [],
      ...meta,
    },
  };
  return jsonResponse(body, {
    status,
    headers: buildGatewayHeaders({ 'Cache-Control': 'no-store' }, degraded, meta?.circuitState),
  });
}

export async function guardGatewayRequest(request: Request, env: any, scope: string): Promise<Response | null> {
  const engineDenied = checkEngineAccess(request, env);
  if (engineDenied) return engineDenied;
  const identityDenied = await checkEngineIdentityAccess(request, env);
  if (identityDenied) return identityDenied;

  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    const credentials = extractAuthCredentials(request);
    if (credentials.source === 'cookie' && !isSameOriginRequest(request, true)) {
      return sonicError('CSRF_REJECTED', 'Cross-site cookie-authenticated write request rejected', 403);
    }
  }

  const rl = await evaluateGatewayRateLimit(request, env, scope);
  if (!rl.allowed) return buildRateLimitErrorResponse(rl);
  return null;
}

export type BoundedBodyResult =
  | { ok: true; text: string }
  | { ok: false; reason: 'too_large' | 'read_error' };

export async function readBoundedRequestBody(
  request: Request,
  maxBytes: number,
): Promise<BoundedBodyResult> {
  const declared = Number(request.headers.get('content-length') || '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, reason: 'too_large' };
  }
  if (!request.body) {
    return { ok: true, text: '' };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {}
        return { ok: false, reason: 'too_large' };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: 'read_error' };
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

export async function handleSingleProviderLyricsRequest(
  providerName: string,
  request: Request,
  env: any,
  waitUntil?: (promise: Promise<any>) => void,
): Promise<Response> {
  if (request.method === 'OPTIONS') return handleOptions();
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return jsonResponse({ brand: 'Sonic', error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed' } }, { status: 405 });
  }

  const guardResp = await guardGatewayRequest(request, env, 'sonic-lyrics');
  if (guardResp) return guardResp;

  const p = providerName.toLowerCase();
  const url = new URL(request.url);
  const params = parseLyricsParams(url);
  const config = getSonicConfig(env);

  // Special handling for optional providers without credentials
  if (p === 'apple') {
    if (!config.enableApple || !env?.SONIC_APPLE_MUSIC_TOKEN) {
      return sonicError(
        'PROVIDER_DISABLED',
        'Apple Music lyrics provider is disabled or missing credentials (SONIC_ENABLE_APPLE=1 / SONIC_APPLE_MUSIC_TOKEN)',
        501,
        {
          provider: 'apple',
          attempts: [{ provider: 'apple', ok: false, ms: 0, error: 'Disabled or missing credentials' }],
        },
      );
    }
  }

  if (p === 'ytmusic' || p === 'youtube') {
    if (!config.enableYtmusic) {
      return sonicError(
        'PROVIDER_DISABLED',
        'YouTube Music lyrics provider is disabled or missing credentials (SONIC_ENABLE_YTMUSIC=1)',
        501,
        {
          provider: 'ytmusic',
          attempts: [{ provider: 'ytmusic', ok: false, ms: 0, error: 'Disabled or missing credentials' }],
        },
      );
    }
  }

  // Validate parameters
  const hasId = params.ncmMusicId || params.qqMusicId || params.appleMusicId || params.spotifyId || params.isrc || params.platformId;
  if (!params.title && !params.artist && !hasId) {
    return sonicError('MISSING_PARAMS', 'At least one of: title, artist, or platformId is required', 400, {
      provider: p,
    });
  }

  // Disabled-by-default third-party providers (`lyriva` / `gdstudio`) return honest empty response in default mode without calling upstream
  if (
    config.contentPolicy !== 'strict-allowlist' &&
    ((p === 'lyriva' && !config.enableLyriva) || (p === 'gdstudio' && !config.enableGdstudio))
  ) {
    return jsonResponse(
      {
        brand: 'Sonic',
        data: {
          provider: p,
          level: 'none',
          sourceQuality: 'none',
          track: { title: params.title || '', artist: params.artist || '', album: params.album || '', isrc: params.isrc || '' },
          plainLyrics: '',
          syncedLyrics: [],
          rawTtml: '',
          ttmlMetadata: {},
          instrumental: false,
          sourceId: params.platformId || '',
          sourceUrl: '',
        },
        meta: {
          cached: false,
          cacheLevel: 'none',
          latencyMs: 0,
          provider: p,
          disabled: true,
          attempts: [
            {
              provider: p,
              via: 'third-party',
              ok: false,
              ms: 0,
              error: `Third-party provider '${p}' is disabled by default (set SONIC_ENABLE_${p.toUpperCase()}=1 to enable)`,
            },
          ],
        },
      },
      { status: 200, headers: buildGatewayHeaders({ 'Cache-Control': 'no-store' }) },
    );
  }

  const { getProvider } = await import('./providers');
  const adapter = getProvider(p);
  if (!adapter || !adapter.getLyrics) {
    return sonicError('UNSUPPORTED_PROVIDER', `Provider '${providerName}' is not supported`, 404, {
      provider: p,
    });
  }

  if (!isSourceEnabledByPolicy(p, env)) {
    recordLicensingBlockMetric(p);
    return sonicError('SOURCE_DISABLED_BY_POLICY', `Lyrics provider '${p}' is disabled by server content policy`, 403, {
      provider: p,
    });
  }

  const sortedQuery = new URLSearchParams(url.searchParams);
  sortedQuery.delete('nocache');
  sortedQuery.delete('_t');
  sortedQuery.sort();
  const cacheIdentifier = `${p}:${sortedQuery.toString()}`;
  const cacheNamespace = p === 'kugou' ? 'lyrics-prov-v5' : 'lyrics-prov-v4';
  const source = normalizeSourceId(p);

  if (!params.nocache) {
    const hit = await getSonicCachedJson<any>(cacheNamespace, cacheIdentifier, env);
    if (hit && normalizeLyricsSourceId(hit.value?.data?.provider) === source) {
      const body = { ...hit.value, meta: { ...hit.value.meta, cached: true, cacheLevel: hit.cacheLevel } };
      return jsonResponse(body, {
        status: 200,
        headers: buildGatewayHeaders({
          'Cache-Control': LYRICS_CACHE_CONTROL,
          'X-Sonic-Cache': 'HIT',
          'X-Sonic-Provider': p,
        }),
      });
    }
  }

  // Try Linux Local Engine first when running on Cloudflare Pages
  let degraded = false;
  let degradedReason: string | undefined;
  let circuitState: string | undefined;
  const attemptsPrefix: any[] = [];

  if (config.enableLocalEngine && (p === 'netease' || p === 'qq' || p === 'kugou' || p === 'kuwo')) {
    const engineRes = await callLocalEngineJson<any>(`/api/sonic/lyrics/${p}?${sortedQuery.toString()}&nocache=1`, env, {
      request,
      timeoutMs: Math.min(config.engineTimeoutMs, config.timeoutMs),
    });
    request.signal.throwIfAborted();
    circuitState = engineRes.circuitState;
    const hasEngineLyrics = engineRes.ok && engineRes.data?.brand === 'Sonic' && engineRes.data?.data;
    if (hasEngineLyrics && normalizeLyricsSourceId(engineRes.data.data.provider) === source) {
      const body = engineRes.data;
      body.meta = {
        ...body.meta,
        cached: false,
        cacheLevel: 'none',
        provider: p,
        attempts: [
          { provider: 'local-engine', via: 'local-engine', ok: true, ms: engineRes.latencyMs },
          ...(body.meta?.attempts || []).map((a: any) => ({ ...a, via: a.via || 'local-engine' })),
        ],
      };
      if (!params.nocache && body.data.level !== 'none') {
        await putSonicCachedJson(cacheNamespace, cacheIdentifier, body, 86400, 604800, env, waitUntil);
      }
      return jsonResponse(body, {
        status: 200,
        headers: buildGatewayHeaders({
          'Cache-Control': LYRICS_CACHE_CONTROL,
          'X-Sonic-Cache': 'MISS',
          'X-Sonic-Provider': p,
        }),
      });
    }
    degraded = true;
    degradedReason = hasEngineLyrics ? 'local_engine_lyrics_source_mismatch' : engineRes.error || 'local_engine_unavailable';
    attemptsPrefix.push({
      provider: 'local-engine',
      via: 'local-engine',
      ok: false,
      ms: engineRes.latencyMs,
      error: degradedReason,
    });
  }

  const budget = createRuntimeAbortBudget([request.signal], config.timeoutMs);
  const startTime = Date.now();
  try {
    const timeoutSignal = budget.signal;
    timeoutSignal.throwIfAborted();
    const result = await adapter.getLyrics(params, { env, signal: timeoutSignal });
    timeoutSignal.throwIfAborted();
    const latencyMs = Date.now() - startTime;
    const via = config.runtime === 'linux-engine' ? 'local-engine' : 'cf-direct';

    if (!result) {
      const emptyResp = {
        brand: 'Sonic',
        data: {
          provider: p,
          level: 'none',
          sourceQuality: 'none',
          track: {
            title: params.title || '',
            artist: params.artist || '',
            album: params.album || '',
            isrc: params.isrc || '',
          },
          plainLyrics: '',
          syncedLyrics: [],
          rawTtml: '',
          ttmlMetadata: {},
          instrumental: false,
          sourceId: params.platformId || '',
          sourceUrl: '',
        },
        meta: {
          cached: false,
          cacheLevel: 'none',
          qualityScore: 0,
          matchLevel: 'NONE',
          matchScore: 0,
          latencyMs,
          requested: params.prefer || 'auto',
          provider: p,
          ...(degraded ? { degraded: true, degradedReason, circuitState } : {}),
          attempts: [...attemptsPrefix, { provider: p, via, ok: false, ms: latencyMs, error: 'No lyrics found for this query' }],
        },
      };
      return jsonResponse(emptyResp, {
        status: 200,
        headers: buildGatewayHeaders({ 'Cache-Control': LYRICS_CACHE_CONTROL }, degraded, circuitState),
      });
    }

    const response = {
      brand: 'Sonic',
      data: result.data,
      meta: {
        cached: false,
        cacheLevel: 'none',
        qualityScore: result.qualityScore,
        matchLevel: result.matchLevel,
        matchScore: result.matchScore,
        latencyMs,
        requested: params.prefer || 'auto',
        provider: p,
        ...(degraded ? { degraded: true, degradedReason, circuitState } : {}),
        attempts: [...attemptsPrefix, { provider: p, via, ok: true, ms: latencyMs }],
      },
    };

    if (!params.nocache && result.data.level !== 'none') {
      await putSonicCachedJson(cacheNamespace, cacheIdentifier, response, 86400, 604800, env, waitUntil);
    }

    return jsonResponse(response, {
      status: 200,
      headers: buildGatewayHeaders(
        {
          'Cache-Control': LYRICS_CACHE_CONTROL,
          'X-Sonic-Cache': 'MISS',
          'X-Sonic-Provider': p,
          'X-Sonic-Level': result.data.level,
        },
        degraded,
        circuitState,
      ),
    });
  } catch (err: any) {
    request.signal.throwIfAborted();
    const latencyMs = Date.now() - startTime;
    return sonicError('PROVIDER_ERROR', redactSensitiveString(err?.message || `Failed to fetch lyrics from ${p}`), 502, {
      provider: p,
      latencyMs,
      ...(degraded ? { degraded: true, degradedReason, circuitState } : {}),
      attempts: [...attemptsPrefix, { provider: p, ok: false, ms: latencyMs, error: redactSensitiveString(err?.message) }],
    });
  } finally {
    budget.dispose();
  }
}

export async function handleNexusSearchRequest(
  request: Request,
  env: any,
  waitUntil?: (promise: Promise<any>) => void,
): Promise<Response> {
  if (request.method === 'OPTIONS') return handleOptions();
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return jsonResponse({ brand: 'Sonic', error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed' } }, { status: 405 });
  }

  const guardResp = await guardGatewayRequest(request, env, 'sonic-search');
  if (guardResp) return guardResp;

  const url = new URL(request.url);
  const { query, page, count, nocache } = parseSearchParams(url);
  const interactive = url.searchParams.get('interactive') === '1';

  if (!query) {
    return sonicError('MISSING_QUERY', 'Missing search keyword (Parameter q or keyword is required)', 400, {
      provider: 'nexus',
    });
  }

  const { runtime, enableLocalEngine } = getSonicConfig(env);
  const cacheIdentifier = `${enableLocalEngine ? 'with-engine' : runtime}:${computeContentPolicyEpoch(env)}:q=${query.toLowerCase()}:p=${page}:c=${count}`;
  if (!nocache) {
    const hit = await getSonicCachedJson<any>('search-nexus-v6', cacheIdentifier, env);
    if (hit?.value) {
      const body = { ...hit.value, meta: { ...hit.value.meta, cached: true, cacheLevel: hit.cacheLevel } };
      return jsonResponse(body, {
        status: 200,
        headers: buildGatewayHeaders({
          'Cache-Control': 'public, max-age=3600, s-maxage=3600',
          'X-Sonic-Cache': 'HIT',
          'X-Sonic-Provider': 'nexus',
        }),
      });
    }
  }

  const startTime = Date.now();
  try {
    const { searchNexus } = await import('./nexus-search');
    const result = await withSonicJsonSingleFlight(
      `search-nexus-v6:${cacheIdentifier}:refresh=${nocache}:interactive=${interactive}`,
      signal => searchNexus(query, { page, count, request: new Request(request, { signal }), nocache, interactive }, env),
      request.signal,
    );
    const latencyMs = Date.now() - startTime;
    const noStore = result.noStore || hasSearchTimeout(result.attempts) ||
      result.attempts.some(attempt => attempt.errorCode === 'UPSTREAM_RATE_LIMITED');

    // If local engine was down AND CF fallback yielded 0 tracks, check stale cache before returning empty
    if (result.degraded && result.data.tracks.length === 0 && !nocache) {
      const staleHit = await getSonicCachedJson<any>('search-nexus-v6', cacheIdentifier, env, { allowStale: true });
      if (staleHit?.value) {
        const staleBody = {
          ...staleHit.value,
          meta: {
            ...staleHit.value.meta,
            cached: true,
            cacheLevel: staleHit.cacheLevel,
            degraded: true,
            degradedReason: `served_stale_cache (${result.degradedReason || 'engine_down'})`,
            circuitState: result.circuitState,
            attempts: result.attempts,
          },
        };
        return jsonResponse(staleBody, {
          status: 200,
          headers: buildGatewayHeaders({ 'Cache-Control': noStore ? 'no-store' : 'public, max-age=60', 'X-Sonic-Cache': 'STALE' }, true, result.circuitState),
        });
      }
    }

    if (result.allProvidersFailed && result.data.tracks.length === 0) {
      if (result.attempts.some(attempt => attempt.errorCode === 'UPSTREAM_RATE_LIMITED')) {
        return sonicError('UPSTREAM_RATE_LIMITED', 'Search providers are rate limited', 429, {
          provider: 'nexus', latencyMs, degraded: true, attempts: result.attempts,
        });
      }
      const timedOut = hasSearchTimeout(result.attempts);
      return sonicError(timedOut ? 'UPSTREAM_TIMEOUT' : 'SEARCH_UPSTREAM_UNAVAILABLE', timedOut ? 'Search providers timed out' : 'All configured search providers failed', timedOut ? 504 : 502, {
        provider: 'nexus',
        latencyMs,
        degraded: true,
        degradedReason: result.degradedReason || 'all_providers_failed',
        circuitState: result.circuitState,
        attempts: result.attempts,
      });
    }

    const response = {
      brand: 'Sonic',
      data: result.data,
      meta: {
        cached: false,
        cacheLevel: 'none',
        latencyMs,
        provider: 'nexus',
        degraded: Boolean(result.degraded),
        ...(result.degraded
          ? { degradedReason: result.degradedReason, circuitState: result.circuitState }
          : result.circuitState
            ? { circuitState: result.circuitState }
            : {}),
        attempts: result.attempts,
      },
    };

    if (result.data.tracks.length > 0 && !nocache && !noStore) {
      await putSonicCachedJson('search-nexus-v6', cacheIdentifier, response, 3600, 86400, env, waitUntil);
    }

    return jsonResponse(response, {
      status: 200,
      headers: buildGatewayHeaders(
        {
          'Cache-Control': noStore ? 'no-store' : 'public, max-age=3600, s-maxage=3600',
          'X-Sonic-Cache': 'MISS',
          'X-Sonic-Provider': 'nexus',
        },
        result.degraded,
        result.circuitState,
      ),
    });
  } catch (err: any) {
    request.signal.throwIfAborted();
    const latencyMs = Date.now() - startTime;
    return sonicError('SEARCH_ERROR', redactSensitiveString(err?.message || 'Nexus search failed'), 502, {
      provider: 'nexus',
      latencyMs,
    });
  }
}

export async function handleSingleProviderSearchRequest(
  providerName: string,
  request: Request,
  env: any,
  waitUntil?: (promise: Promise<any>) => void,
): Promise<Response> {
  if (request.method === 'OPTIONS') return handleOptions();
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return jsonResponse({ brand: 'Sonic', error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed' } }, { status: 405 });
  }

  const guardResp = await guardGatewayRequest(request, env, 'sonic-search');
  if (guardResp) return guardResp;

  const p = providerName.toLowerCase();
  const url = new URL(request.url);
  const { query, page, count, nocache } = parseSearchParams(url);
  const config = getSonicConfig(env);

  if (!query) {
    return sonicError('MISSING_QUERY', 'Missing search keyword (Parameter q or keyword is required)', 400, {
      provider: p,
    });
  }

  // Disabled-by-default standalone direct search (`gdstudio`) returns honest empty result in default mode without hitting upstream
  if (config.contentPolicy !== 'strict-allowlist' && p === 'gdstudio' && env?.SONIC_ENABLE_GDSTUDIO_STANDALONE !== '1') {
    return jsonResponse(
      {
        brand: 'Sonic',
        data: { query, page, count: 0, total: 0, tracks: [] },
        meta: {
          cached: false,
          cacheLevel: 'none',
          latencyMs: 0,
          provider: 'gdstudio',
          disabled: true,
          attempts: [
            {
              provider: 'gdstudio',
              via: 'third-party',
              ok: false,
              ms: 0,
              error: 'Third-party provider gdstudio is disabled by default (set SONIC_ENABLE_GDSTUDIO=1 to enable)',
            },
          ],
        },
      },
      { status: 200, headers: buildGatewayHeaders({ 'Cache-Control': 'no-store' }) },
    );
  }

  const { getProvider } = await import('./providers');
  const adapter = getProvider(p);
  if (!adapter || !adapter.search) {
    return sonicError('UNSUPPORTED_PROVIDER', `Search provider '${providerName}' is not supported`, 404, {
      provider: p,
    });
  }

  if (!isSourceEnabledByPolicy(p, env)) {
    recordLicensingBlockMetric(p);
    return sonicError('SOURCE_DISABLED_BY_POLICY', `Search provider '${p}' is disabled by server content policy`, 403, {
      provider: p,
    });
  }

  const cacheIdentifier = `${computeContentPolicyEpoch(env)}:${p}:q=${query.toLowerCase()}:p=${page}:c=${count}`;
  if (!nocache) {
    const hit = await getSonicCachedJson<any>('search-prov-v5', cacheIdentifier, env);
    if (hit?.value) {
      const body = { ...hit.value, meta: { ...hit.value.meta, cached: true, cacheLevel: hit.cacheLevel } };
      return jsonResponse(body, {
        status: 200,
        headers: buildGatewayHeaders({
          'Cache-Control': 'public, max-age=3600, s-maxage=3600',
          'X-Sonic-Cache': 'HIT',
          'X-Sonic-Provider': p,
        }),
      });
    }
  }

  // Try Linux Local Engine first when running on Cloudflare Pages
  let degraded = false;
  let degradedReason: string | undefined;
  let circuitState: string | undefined;
  const attemptsPrefix: any[] = [];

  if (config.enableLocalEngine && (p === 'netease' || p === 'qq' || p === 'kugou' || p === 'kuwo')) {
    const q = new URLSearchParams({ q: query, page: String(page), count: String(count), nocache: '1' });
    const engineRes = await callLocalEngineJson<any>(`/api/sonic/search/${p}?${q.toString()}`, env, {
      request,
      timeoutMs: Math.min(config.engineTimeoutMs, config.timeoutMs),
    });
    request.signal.throwIfAborted();
    circuitState = engineRes.circuitState;
    if (engineRes.ok && engineRes.data?.brand === 'Sonic' && engineRes.data?.data) {
      const body = engineRes.data;
      body.meta = {
        ...body.meta,
        cached: false,
        cacheLevel: 'none',
        provider: p,
        attempts: [
          { provider: 'local-engine', via: 'local-engine', ok: true, ms: engineRes.latencyMs },
          ...(body.meta?.attempts || []).map((a: any) => ({ ...a, via: a.via || 'local-engine' })),
        ],
      };
      if (!nocache && Array.isArray(body.data.tracks) && body.data.tracks.length > 0) {
        await putSonicCachedJson('search-prov-v5', cacheIdentifier, body, 3600, 86400, env, waitUntil);
      }
      return jsonResponse(body, {
        status: 200,
        headers: buildGatewayHeaders({
          'Cache-Control': 'public, max-age=3600, s-maxage=3600',
          'X-Sonic-Cache': 'MISS',
          'X-Sonic-Provider': p,
        }),
      });
    }
    degraded = true;
    degradedReason = engineRes.error || 'local_engine_unavailable';
    attemptsPrefix.push({
      provider: 'local-engine',
      via: 'local-engine',
      ok: false,
      ms: engineRes.latencyMs,
      error: degradedReason,
    });
  }

  const budget = createRuntimeAbortBudget([request.signal], config.timeoutMs);
  const startTime = Date.now();
  try {
    const timeoutSignal = budget.signal;
    timeoutSignal.throwIfAborted();
    const tracks = await adapter.search(query, { page, count, env, signal: timeoutSignal, platform: p });
    timeoutSignal.throwIfAborted();
    const latencyMs = Date.now() - startTime;
    const via = config.runtime === 'linux-engine' ? 'local-engine' : 'cf-direct';
    const attemptName = config.runtime === 'linux-engine' && (p === 'netease' || p === 'qq' || p === 'kugou' || p === 'kuwo')
      ? `local-${p}`
      : p;

    const response = {
      brand: 'Sonic',
      data: {
        query,
        page,
        count: tracks.length,
        total: tracks.length,
        tracks,
      },
      meta: {
        cached: false,
        cacheLevel: 'none',
        latencyMs,
        provider: p,
        ...(degraded ? { degraded: true, degradedReason, circuitState } : {}),
        attempts: [...attemptsPrefix, { provider: attemptName, via, ok: true, ms: latencyMs }],
      },
    };

    if (tracks.length > 0 && !nocache) {
      await putSonicCachedJson('search-prov-v5', cacheIdentifier, response, 3600, 86400, env, waitUntil);
    }

    return jsonResponse(response, {
      status: 200,
      headers: buildGatewayHeaders(
        {
          'Cache-Control': 'public, max-age=3600, s-maxage=3600',
          'X-Sonic-Cache': 'MISS',
          'X-Sonic-Provider': p,
        },
        degraded,
        circuitState,
      ),
    });
  } catch (err: any) {
    request.signal.throwIfAborted();
    const latencyMs = Date.now() - startTime;
    const timedOut = err?.name === 'TimeoutError' || budget.signal.reason?.name === 'TimeoutError';
    const errorCode = timedOut ? UPSTREAM_TIMEOUT : 'PROVIDER_SEARCH_ERROR';
    const message = redactSensitiveString(err?.message || `Search failed on ${p}`);
    return sonicError(errorCode, message, timedOut ? 504 : 502, {
      provider: p,
      latencyMs,
      ...(degraded ? { degraded: true, degradedReason, circuitState } : {}),
      attempts: [...attemptsPrefix, { provider: p, ok: false, ms: latencyMs, error: message, errorCode }],
    });
  } finally {
    budget.dispose();
  }
}
