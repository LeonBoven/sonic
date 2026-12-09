import { corsHeaders, errorResponse, handleOptions, jsonResponse } from '../../_lib/http';
import { resolvePlayableStream } from '../../_lib/sonic/native-protocols';
import { callLocalEngineStream, getLocalEngineCircuitSnapshot } from '../../_lib/sonic/local-engine';
import {
  checkEngineAccess,
  evaluateGatewayRateLimit,
  buildRateLimitErrorResponse,
  isBlockedSsrfHost,
  validateSafeUrl,
  safeFetch,
  hasSensitiveMediaQuery,
  isSafeFetchCapacityError,
} from '../../_lib/sonic/security';
import { isMediaContentType, withMediaStreamLimit } from '../../_lib/sonic/media-concurrency';
import { getSonicConfig } from '../../_lib/sonic/config';
import {
  getAllowedMediaDomains,
  isSourceEnabledByPolicy,
  normalizeSourceId,
} from '../../_lib/sonic/licensing';
import {
  recordLicensingBlockMetric,
  recordStreamMetric,
  redactSensitiveString,
} from '../../_lib/sonic/observability';
import { serveSyntheticAudioLocally } from '../sonic/test-audio';
import type { AppEnv } from '../../_lib/types';

function sanitizeTargetUrl(rawUrl: string, allowedDomains: string[]): URL | null {
  if (allowedDomains.length === 0) return null;
  const res = validateSafeUrl(rawUrl, {
    allowHttp: false,
    allowedDomains,
  });
  return res.valid && res.url ? res.url : null;
}

function isAllowedDirectTargetHost(hostname: string, allowedDomains: string[]): boolean {
  const h = hostname.toLowerCase().trim().replace(/\.+$/, '');
  if (isBlockedSsrfHost(h)) return false;
  return allowedDomains.some((d) => h === d || h.endsWith('.' + d));
}

// Signed / credentialed provider URLs (auth, vkey, token, expiry, ...) must NEVER enter a
// shared cache, must NEVER be exposed via cross-origin 302 Location headers, and upstream
// `private`/`no-store` directives must never be upgraded.
export const SENSITIVE_STREAM_QUERY =
  /^(?:auth|authorization|token|access[_-]?token|refresh[_-]?token|key|api[_-]?key|apikey|sign|signature|sig|vkey|guid|wmid|expires?|expiry|nonce|session|cookie|uid|userid|user[_-]?id|wssecret|wstime|ekey|ckey|vuutv|dis_k|accesskey|code|x-amz-signature|x-amz-credential|x-amz-security-token|ossaccesskeyid|q-signature)$/i;

export function hasSensitiveStreamQuery(target: URL): boolean {
  return hasSensitiveMediaQuery(target);
}

function streamCacheControl(target: URL, upstreamHeaders: Headers, status: number, sensitive = false): string {
  if (sensitive || hasSensitiveStreamQuery(target)) return 'private, no-store';
  if (status !== 200 && status !== 206) return 'no-store';
  const upstreamCacheControl = (upstreamHeaders.get('cache-control') || '').trim();
  const normalized = upstreamCacheControl.toLowerCase();
  if (normalized.includes('no-store')) return 'private, no-store';
  if (normalized.includes('private')) return upstreamCacheControl;
  return 'public, max-age=600';
}

function streamRateLimitResponse(retryAfter: string | null): Response {
  recordStreamMetric('err_429');
  const headers = corsHeaders({ 'Cache-Control': 'no-store' });
  const delay = retryAfter?.trim() ?? '';
  if (/^\d{1,5}$/.test(delay)) headers.set('Retry-After', delay);
  return jsonResponse(
    { brand: 'Sonic', error: { code: 'UPSTREAM_RATE_LIMITED', message: '上游音频 CDN 触发限流，请稍后重试' } },
    { status: 429, headers },
  );
}

const VALID_PARTIAL_CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i;
const VALID_UNSATISFIABLE_CONTENT_RANGE = /^bytes \*\/(\d+)$/i;

// QQ's media CDN sometimes labels an MPEG-4 file as a form response, even on
// seek requests. Verify its file header independently of the caller's offset.
async function hasQqMp4Header(target: URL, signal: AbortSignal): Promise<boolean> {
  const probe = await safeFetch(target, {
    headers: { Range: 'bytes=0-31', Referer: 'https://y.qq.com/' }, signal,
  }, {
    allowedDomains: [target.hostname], allowHttp: false, maxRedirects: 0, maxBytes: 32,
    timeoutMs: 4000, bodyIdleTimeoutMs: 4000, bodyTotalTimeoutMs: 4000, pool: 'media',
  });
  if (probe.status !== 206 || !/^bytes 0-31\/\d+$/i.test(probe.headers.get('content-range') || '')) {
    void probe.body?.cancel().catch(() => {});
    return false;
  }
  const bytes = await probe.arrayBuffer();
  if (bytes.byteLength !== 32 || new DataView(bytes).getUint32(0) < 16) return false;
  const typeAndBrand = new TextDecoder().decode(new Uint8Array(bytes, 4, 8));
  return /^ftyp(?:mp4[12]|M4A |isom)$/.test(typeAndBrand);
}

export async function onRequest({ request, env }: { request: Request; env: AppEnv }): Promise<Response> {
  if (request.method === 'OPTIONS') return handleOptions();
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return errorResponse('Method not allowed', 405);
  }

  const engineDenied = checkEngineAccess(request, env);
  if (engineDenied) return engineDenied;
  const rl = await evaluateGatewayRateLimit(request, env, 'music-stream');
  if (!rl.allowed) return buildRateLimitErrorResponse(rl);

  return withMediaStreamLimit(request, env, () => serveStream(request, env));
}

async function serveStream(request: Request, env: AppEnv): Promise<Response> {
  const cfg = getSonicConfig(env);
  const allowedDomains = getAllowedMediaDomains(env, 'audio');
  const url = new URL(request.url);
  const allowTrial = url.searchParams.get('allowTrial') !== '0';
  const targetParam = url.searchParams.get('target') || url.searchParams.get('url');
  const streamMode = (url.searchParams.get('mode') || (url.searchParams.get('redirect') === '1' ? 'redirect' : '')).toLowerCase();
  let targetUrl: URL | null = null;
  let resolvedProvider = 'proxy-target';
  let resolvedVia = 'direct-param';
  let resolvedTrial = false;
  let resolvedStreamType: 'full' | 'trial' | 'unavailable' | undefined;
  let completenessEvidence: 'provider' | 'generated' | undefined;
  let resolvedTrialDuration = 0;
  let resolvedReferer = '';
  let resolvedCorsSafe = false;
  let degraded = false;
  let degradedReason: string | undefined;
  let circuitState: string | undefined;
  let resolvedSource = '';
  let resolvedTrackId = '';
  let resolvedTitle = '';
  let resolvedArtist = '';

  if (targetParam) {
    if (!allowTrial) return errorResponse('整曲下载需要经过验证的曲目标识', 400);
    targetUrl = sanitizeTargetUrl(targetParam, allowedDomains);
    if (!targetUrl || !isAllowedDirectTargetHost(targetUrl.hostname, allowedDomains)) {
      return errorResponse('Invalid target URL', 400);
    }
    if (targetUrl.hostname.includes('kuwo.cn')) resolvedReferer = 'https://www.kuwo.cn/';
    if (targetUrl.hostname.includes('qq.com')) resolvedReferer = 'https://y.qq.com/';
    if (targetUrl.hostname.endsWith('music.126.net')) resolvedCorsSafe = true;
  } else {
    const rawId = url.searchParams.get('id') || '';
    let id = rawId.trim();
    let source = (url.searchParams.get('source') || 'netease').toLowerCase().trim();
    if (id.includes(':')) {
      const parts = id.split(':');
      source = (parts[0] || source).toLowerCase().trim();
      id = parts.slice(1).join(':');
    }
    const normSource = normalizeSourceId(source);
    const quality = url.searchParams.get('quality') || url.searchParams.get('br') || '320';
    const title = url.searchParams.get('title') || '';
    const artist = url.searchParams.get('artist') || '';
    const durationStr = url.searchParams.get('duration');
    const durationSec = durationStr ? parseFloat(durationStr) : undefined;
    // Playback retries opt in explicitly; unrelated query flags never disable caches.
    const nocache = url.searchParams.get('nocache') === '1';

    if (!id && !title) {
      return errorResponse('缺少歌曲标识 (Parameter id or title is required)', 400);
    }

    // Content licensing & policy gate (SONIC-P0-07)
    if (!isSourceEnabledByPolicy(normSource, env)) {
      // Allow 'sonic'/'netease' default param to map to synthetic ONLY when synthetic is enabled and no explicit commercial source was forced
      if ((source === 'sonic' || !url.searchParams.has('source')) && cfg.enableSynthetic) {
        source = 'synthetic';
      } else {
        recordLicensingBlockMetric(normSource);
        return jsonResponse(
          {
            brand: 'Sonic',
            error: {
              code: 'SOURCE_DISABLED_BY_POLICY',
              message: `音源 '${normSource}' 在当前内容授权策略 (${cfg.contentPolicy}) 下已禁用`,
            },
          },
          { status: 403, headers: corsHeaders({ 'Cache-Control': 'no-store' }) },
        );
      }
    }

    try {
      const resolved = await resolvePlayableStream(
        {
          id,
          source,
          quality,
          title,
          artist,
          durationSec,
          allowTrial,
          nocache,
          request,
          signal: request.signal,
        },
        env,
      );

      if (!resolved || !resolved.url) {
        const attempts = resolved?.attempts || [];
        const unavailable = attempts.some(attempt =>
          attempt.errorCode === 'UPSTREAM_TIMEOUT' || attempt.errorCode === 'UPSTREAM_UNAVAILABLE',
        );
        const rateLimited = attempts.some(attempt => attempt.errorCode === 'UPSTREAM_RATE_LIMITED');
        const status = rateLimited ? 429 : unavailable ? 503 : 404;
        recordStreamMetric(rateLimited ? 'err_429' : unavailable ? 'err_5xx' : 'err_404');
        return jsonResponse(
          {
            brand: 'Sonic',
            error: {
              code: rateLimited ? 'UPSTREAM_RATE_LIMITED' : unavailable ? 'STREAM_UNAVAILABLE_DEGRADED' : 'STREAM_NOT_FOUND',
              message: status !== 404 ? '音源暂时不可用，请稍后重试' : '当前曲目暂无可用音源或受版权限制',
            },
            degraded: unavailable,
            meta: {
              cached: false,
              cacheLevel: 'none',
              provider: 'none',
              attempts,
            },
          },
          {
            status,
            headers: corsHeaders({
              'Cache-Control': 'no-store',
              'X-Sonic-Stream-Type': 'unavailable',
              ...(unavailable ? { 'X-Sonic-Degraded': '1' } : {}),
              'Access-Control-Expose-Headers': 'X-Sonic-Stream-Type',
            }),
          },
        );
      }

      recordStreamMetric('resolved_ok');

      // First-party Authorized Synthetic PCM/WAV stream path (Pages -> Tunnel -> Linux Engine -> Synthetic WAV)
      if (
        cfg.enableSynthetic &&
        (resolved.provider === 'synthetic' ||
          resolved.provider === 'local-synthetic' ||
          normalizeSourceId(source) === 'synthetic')
      ) {
        const synId = id || 'syn-440hz';
        const isFaultId = /^syn-fault-/i.test(synId);
        if (cfg.enableLocalEngine && !isFaultId) {
          const engineStream = await callLocalEngineStream(
            `/api/sonic/test-audio?id=${encodeURIComponent(synId)}`,
            env,
            { request, method: request.method as 'GET' | 'HEAD', signal: request.signal },
          );
          if (engineStream.ok && engineStream.response) {
            const outHeaders = new Headers(engineStream.response.headers);
            // Only the gateway that hosts the player can approve a browser CDN URL.
            outHeaders.delete('X-Sonic-Playback-Url');
            outHeaders.set('X-Sonic-Provider', 'local-synthetic');
            outHeaders.set('X-Sonic-Via', 'local-engine');
            if (engineStream.response.status === 206) recordStreamMetric('proxied_206');
            else if (engineStream.response.status === 200) recordStreamMetric('proxied_200');
            return new Response(engineStream.response.body, {
              status: engineStream.response.status,
              headers: outHeaders,
            });
          }
          recordStreamMetric('degraded');
        }
        const fallbackResp = await serveSyntheticAudioLocally(
          synId,
          request.method,
          request.headers.get('Range'),
          cfg.runtime === 'linux-engine' ? 'local-engine' : 'edge-degraded-synthetic',
        );
        if (cfg.enableLocalEngine && !isFaultId) {
          const h = new Headers(fallbackResp.headers);
          h.set('X-Sonic-Degraded', '1');
          return new Response(fallbackResp.body, { status: fallbackResp.status, headers: h });
        }
        return fallbackResp;
      }

      targetUrl = sanitizeTargetUrl(resolved.url, allowedDomains);
      if (!targetUrl) {
        recordStreamMetric('err_5xx');
        return errorResponse('解析到的音频流地址无效或不在已授权域名白名单内', 502);
      }

      completenessEvidence = resolved.completenessEvidence;
      resolvedProvider = resolved.provider;
      resolvedVia = resolved.via;
      resolvedTrial = Boolean(resolved.isTrial || resolved.streamType === 'trial');
      resolvedStreamType = resolved.streamType || (resolvedTrial ? 'trial' : undefined);
      resolvedTrialDuration = resolved.trialDuration || (resolvedTrial ? 30 : 0);
      resolvedReferer = resolved.referer || '';
      resolvedCorsSafe = resolved.corsSafe;
      degraded = resolved.degraded;
      degradedReason = resolved.degradedReason;
      circuitState = resolved.circuitState;
      // A resolver/provider label is not a track namespace. Publish only an atomic
      // verified pair; never combine a fallback provider with the original ID.
      if (resolved.resolvedSource && resolved.resolvedId) {
        resolvedSource = normalizeSourceId(resolved.resolvedSource);
        resolvedTrackId = resolved.resolvedId;
        resolvedTitle = resolved.resolvedTitle || '';
        resolvedArtist = resolved.resolvedArtist || '';
      }
    } catch (err: any) {
      request.signal.throwIfAborted();
      if (err?.name === 'TimeoutError') {
        recordStreamMetric('err_timeout');
        return jsonResponse({ brand: 'Sonic', degraded: true, error: { code: 'UPSTREAM_TIMEOUT', message: '音源暂时不可用，请稍后重试' } }, {
          status: 504, headers: corsHeaders({ 'Cache-Control': 'no-store', 'X-Sonic-Degraded': '1' }),
        });
      }
      recordStreamMetric('err_5xx');
      return errorResponse(redactSensitiveString(err?.message || '解析音频流失败'), 502);
    }
  }

  if (!targetUrl) {
    return errorResponse('无法解析音频目标地址', 500);
  }

  // Default: Same-Origin Byte-Range Stream Proxy (preserves CORS `Content-Range`, anti-hotlink `Referer`, and HTTPS)
  const canFallbackToLocalEngine =
    cfg.enableLocalEngine &&
    cfg.runtime !== 'linux-engine' &&
    !targetParam &&
    (request.method === 'GET' || request.method === 'HEAD');

  let triedEngineStream = false;
  const tryLocalEngineStreamFallback = async (): Promise<Response | null> => {
    if (!canFallbackToLocalEngine || triedEngineStream) return null;
    triedEngineStream = true;
    const engineStream = await callLocalEngineStream(
      `/api/music/stream${url.search}`,
      env,
      {
        request, method: request.method as 'GET' | 'HEAD', signal: request.signal,
        timeoutMs: streamMode === 'playback' || streamMode === 'proxy' ? 4000 : undefined,
      },
    );
    if (!engineStream.ok || !engineStream.response) return null;
    const st = engineStream.response.status;
    if (st === 429) {
      void engineStream.response.body?.cancel().catch(() => {});
      return streamRateLimitResponse(engineStream.response.headers.get('retry-after'));
    }
    if (st !== 200 && st !== 206) {
      void engineStream.response.body?.cancel().catch(() => {});
      return null;
    }
    const outHeaders = new Headers(engineStream.response.headers);
    // An Engine HEAD only verifies CORS for the Engine's own origin.
    outHeaders.delete('X-Sonic-Playback-Url');
    if (outHeaders.get('X-Sonic-Stream-Type') === 'full' &&
        !['provider', 'generated'].includes(outHeaders.get('X-Sonic-Completeness-Evidence') || '')) {
      outHeaders.delete('X-Sonic-Stream-Type');
    }
    if (!allowTrial && outHeaders.get('X-Sonic-Stream-Type') !== 'full') {
      void engineStream.response.body?.cancel().catch(() => {});
      return null;
    }
    corsHeaders().forEach((v, k) => {
      if (!outHeaders.has(k)) outHeaders.set(k, v);
    });
    outHeaders.set('X-Sonic-Via', 'local-engine-stream-fallback');
    recordStreamMetric(st === 206 ? 'proxied_206' : 'proxied_200');
    return new Response(engineStream.response.body, {
      status: st,
      statusText: engineStream.response.statusText,
      headers: outHeaders,
    });
  };

  if (canFallbackToLocalEngine && (
    (request.method === 'GET' && (streamMode === 'proxy' ||
      (streamMode === 'playback' && resolvedVia.startsWith('local-engine')))) ||
    targetUrl.hostname.toLowerCase().endsWith('.kuwo.cn')
  )) {
    const enginePreferred = await tryLocalEngineStreamFallback();
    if (enginePreferred) return enginePreferred;
  }

  try {
    const requestHeaders: Record<string, string> = {
      'User-Agent':
        request.headers.get('User-Agent') ||
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    };
    if (resolvedReferer) {
      requestHeaders.Referer = resolvedReferer;
    } else if (targetUrl.hostname.includes('kuwo.cn')) {
      requestHeaders.Referer = 'https://www.kuwo.cn/';
    } else if (targetUrl.hostname.includes('qq.com')) {
      requestHeaders.Referer = 'https://y.qq.com/';
    }

    if (streamMode === 'playback' && request.method === 'HEAD' && resolvedCorsSafe && !resolvedReferer) {
      requestHeaders.Origin = url.origin;
    }
    const rangeHeader = request.headers.get('Range');
    if (rangeHeader) {
      requestHeaders.Range = rangeHeader;
    }

    const upstream = await safeFetch(
      targetUrl,
      {
        method: request.method,
        headers: requestHeaders,
        // 客户端断开时同步取消上游请求；safeFetch 会将其与自身超时及流式取消组合。
        signal: request.signal,
      },
      {
        allowHttp: false,
        allowedDomains,
        maxRedirects: 3,
        timeoutMs: canFallbackToLocalEngine ? 5000 : 15000,
        maxBytes: 256 * 1024 * 1024,
        includeMetadata: true,
        pool: 'media',
      },
    );

    const upstreamSensitive = Boolean(upstream.sensitive);
    const finalTargetUrl = upstream.finalUrl || targetUrl;
    const status = upstream.status;

    // 1. Handle upstream HTTP error statuses explicitly BEFORE content-type checks,
    //    never relaying upstream HTML/XML error bodies and never caching non-200/206 responses.
    if (request.method === 'HEAD' && (status === 405 || status === 501)) {
      void upstream.body?.cancel().catch(() => {});
      return new Response(null, { status: 405, headers: corsHeaders({ Allow: 'GET', 'Cache-Control': 'no-store' }) });
    }

    if (status === 416) {
      upstream.body?.cancel().catch(() => {});
      recordStreamMetric('err_416');
      const h416 = corsHeaders({
        'Cache-Control': 'no-store',
        'Accept-Ranges': 'bytes',
      });
      const cr = (upstream.headers.get('content-range') || '').trim();
      if (VALID_UNSATISFIABLE_CONTENT_RANGE.test(cr) || VALID_PARTIAL_CONTENT_RANGE.test(cr)) {
        h416.set('Content-Range', cr);
        h416.set('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges');
      }
      return jsonResponse(
        {
          brand: 'Sonic',
          error: { code: 'RANGE_NOT_SATISFIABLE', message: 'Requested audio byte range is not satisfiable' },
        },
        { status: 416, headers: h416 },
      );
    }

    if (status === 401 || status === 403) {
      upstream.body?.cancel().catch(() => {});
      const engineFallback = await tryLocalEngineStreamFallback();
      if (engineFallback) return engineFallback;
      recordStreamMetric('err_403');
      return jsonResponse(
        {
          brand: 'Sonic',
          error: { code: 'UPSTREAM_FORBIDDEN', message: '上游音频 CDN 拒绝访问或签名已过期' },
        },
        { status: 403, headers: corsHeaders({ 'Cache-Control': 'no-store' }) },
      );
    }

    if (status === 404 || status === 410) {
      upstream.body?.cancel().catch(() => {});
      const engineFallback = await tryLocalEngineStreamFallback();
      if (engineFallback) return engineFallback;
      recordStreamMetric('err_404');
      return jsonResponse(
        {
          brand: 'Sonic',
          error: { code: 'STREAM_NOT_FOUND', message: '上游音频资源不存在或已下架' },
        },
        { status: 404, headers: corsHeaders({ 'Cache-Control': 'no-store' }) },
      );
    }

    if (status === 429) {
      void upstream.body?.cancel().catch(() => {});
      return streamRateLimitResponse(upstream.headers.get('retry-after'));
    }

    if (status >= 500) {
      upstream.body?.cancel().catch(() => {});
      const engineFallback = await tryLocalEngineStreamFallback();
      if (engineFallback) return engineFallback;
      recordStreamMetric('err_5xx');
      return jsonResponse(
        {
          brand: 'Sonic',
          error: { code: 'UPSTREAM_ERROR', message: `上游音频服务异常 (HTTP ${status})` },
        },
        { status: 502, headers: corsHeaders({ 'Cache-Control': 'no-store' }) },
      );
    }

    // 2. Verify active-content safety on 2xx responses
    const mime = upstream.headers.get('content-type');
    let qqMp4 = false;
    if (!targetParam && resolvedSource === 'qq' && (status === 200 || status === 206) &&
        finalTargetUrl.hostname.endsWith('.stream.qqmusic.qq.com') &&
        mime?.split(';')[0].trim().toLowerCase() === 'application/x-www-form-urlencoded') {
      try {
        qqMp4 = await hasQqMp4Header(finalTargetUrl, request.signal);
      } catch (err) {
        void upstream.body?.cancel().catch(() => {});
        throw err;
      }
    }
    if (!qqMp4 && !isMediaContentType(mime)) {
      upstream.body?.cancel().catch(() => {});
      const engineFallback = await tryLocalEngineStreamFallback();
      if (engineFallback) return engineFallback;
      recordStreamMetric('err_415');
      return errorResponse('Upstream returned a non-audio content type', 415);
    }

    if (status !== 200 && status !== 206) {
      upstream.body?.cancel().catch(() => {});
      recordStreamMetric('err_5xx');
      return errorResponse(`Unexpected upstream status ${status}`, 502);
    }

    // 3. Validate Content-Range / Content-Length consistency
    const headers = corsHeaders();
    const hasContentEncoding = upstream.headers.has('content-encoding');
    const rawContentRange = (upstream.headers.get('content-range') || '').trim();
    const rawContentLength = (upstream.headers.get('content-length') || '').trim();

    if (status === 206) {
      const m = rawContentRange.match(VALID_PARTIAL_CONTENT_RANGE);
      if (!m) {
        upstream.body?.cancel().catch(() => {});
        recordStreamMetric('err_5xx');
        return jsonResponse(
          {
            brand: 'Sonic',
            error: { code: 'UPSTREAM_INVALID_RANGE', message: 'Upstream 206 response missing valid Content-Range' },
          },
          { status: 502, headers: corsHeaders({ 'Cache-Control': 'no-store' }) },
        );
      }
      const startByte = parseInt(m[1], 10);
      const endByte = parseInt(m[2], 10);
      const totalPart = m[3] === '*' ? null : parseInt(m[3], 10);
      if (
        startByte > endByte ||
        (totalPart !== null && (totalPart <= 0 || endByte >= totalPart))
      ) {
        upstream.body?.cancel().catch(() => {});
        recordStreamMetric('err_5xx');
        return jsonResponse(
          {
            brand: 'Sonic',
            error: { code: 'UPSTREAM_INVALID_RANGE', message: 'Upstream 206 Content-Range bounds are inconsistent' },
          },
          { status: 502, headers: corsHeaders({ 'Cache-Control': 'no-store' }) },
        );
      }
      const expectedSpan = endByte - startByte + 1;
      if (!hasContentEncoding && rawContentLength) {
        const declaredLen = parseInt(rawContentLength, 10);
        if (Number.isFinite(declaredLen) && declaredLen !== expectedSpan) {
          upstream.body?.cancel().catch(() => {});
          recordStreamMetric('err_5xx');
          return jsonResponse(
            {
              brand: 'Sonic',
              error: {
                code: 'UPSTREAM_LENGTH_MISMATCH',
                message: 'Upstream Content-Length does not match Content-Range byte span',
              },
            },
            { status: 502, headers: corsHeaders({ 'Cache-Control': 'no-store' }) },
          );
        }
      }
      headers.set('Content-Range', rawContentRange);
      if (!hasContentEncoding) {
        headers.set('Content-Length', rawContentLength || String(expectedSpan));
      }
    } else if (!hasContentEncoding && rawContentLength && /^\d+$/.test(rawContentLength)) {
      headers.set('Content-Length', rawContentLength);
    }

    for (const key of ['content-type', 'accept-ranges', 'etag', 'last-modified']) {
      const val = upstream.headers.get(key);
      if (val) headers.set(key, val);
    }

    if (!headers.has('Accept-Ranges')) {
      headers.set('Accept-Ranges', 'bytes');
    }
    if (qqMp4) headers.set('Content-Type', 'audio/mp4');
    if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/octet-stream');
    headers.set('Cache-Control', streamCacheControl(finalTargetUrl, upstream.headers, status, upstreamSensitive));
    headers.set('Referrer-Policy', 'no-referrer');
    headers.set('X-Sonic-Provider', resolvedProvider);
    headers.set('X-Sonic-Via', resolvedVia);
    if (completenessEvidence) headers.set('X-Sonic-Completeness-Evidence', completenessEvidence);
    if (resolvedStreamType) headers.set('X-Sonic-Stream-Type', resolvedStreamType);
    if (resolvedTrial) headers.set('X-Sonic-Stream-Trial', '1');
    if (resolvedTrialDuration > 0) headers.set('X-Sonic-Trial-Duration', String(resolvedTrialDuration));
    if (degraded) {
      headers.set('X-Sonic-Degraded', '1');
      if (degradedReason) headers.set('X-Sonic-Degraded-Reason', encodeURIComponent(degradedReason));
    }
    if (circuitState) headers.set('X-Sonic-Circuit', circuitState);
    if (resolvedSource) headers.set('X-Sonic-Resolved-Source', resolvedSource);
    if (resolvedTrackId) headers.set('X-Sonic-Resolved-Id', resolvedTrackId);
    if (resolvedTitle) headers.set('X-Sonic-Resolved-Title', encodeURIComponent(resolvedTitle));
    if (resolvedArtist) headers.set('X-Sonic-Resolved-Artist', encodeURIComponent(resolvedArtist));
    headers.append(
      'Access-Control-Expose-Headers',
      'X-Sonic-Playback-Url, Content-Type, X-Sonic-Provider, X-Sonic-Via, X-Sonic-Stream-Trial, X-Sonic-Stream-Type, X-Sonic-Trial-Duration, X-Sonic-Degraded, X-Sonic-Circuit, X-Sonic-Resolved-Source, X-Sonic-Resolved-Id, X-Sonic-Resolved-Title, X-Sonic-Resolved-Artist',
    );

    // Resolve and validate every redirect before emitting a Location. If any hop was
    // signed, private, or the final host's CORS policy is unknown, reuse the fetched body.
    const publicPlaybackUrl = allowTrial && resolvedCorsSafe &&
      finalTargetUrl.protocol === 'https:' &&
      finalTargetUrl.origin === targetUrl.origin &&
      !upstreamSensitive &&
      !hasSensitiveStreamQuery(finalTargetUrl) &&
      !/private|no-store/i.test(upstream.headers.get('cache-control') || '');
    const upstreamOrigin = upstream.headers.get('access-control-allow-origin');
    if (streamMode === 'playback' && request.method === 'HEAD' && !targetParam &&
        (upstreamOrigin === '*' || upstreamOrigin === url.origin) &&
        publicPlaybackUrl && !resolvedReferer && !resolvedTrial &&
        resolvedStreamType === 'full' && completenessEvidence === 'provider' &&
        (status === 206 || /^bytes$/i.test(upstream.headers.get('accept-ranges') || ''))) {
      headers.set('X-Sonic-Playback-Url', finalTargetUrl.toString());
      headers.set('Cache-Control', 'private, no-store');
    }
    if (streamMode === 'redirect' && publicPlaybackUrl) {
      void upstream.body?.cancel().catch(() => {});
      for (const name of ['Content-Length', 'Content-Range', 'Content-Type', 'ETag', 'Last-Modified', 'Accept-Ranges']) {
        headers.delete(name);
      }
      headers.set('Location', finalTargetUrl.toString());
      headers.set('Cache-Control', 'private, no-store');
      return new Response(null, { status: 302, headers });
    }

    recordStreamMetric(status === 206 ? 'proxied_206' : 'proxied_200');
    return new Response(upstream.body, {
      status,
      statusText: upstream.statusText,
      headers,
    });
  } catch (err: any) {
    request.signal.throwIfAborted();
    if (isSafeFetchCapacityError(err)) {
      return jsonResponse(
        { brand: 'Sonic', error: { code: 'UPSTREAM_BUSY', message: 'Upstream capacity is temporarily exhausted' } },
        { status: 503, headers: corsHeaders({ 'Cache-Control': 'no-store', 'Retry-After': '1' }) },
      );
    }
    const engineFallback = await tryLocalEngineStreamFallback();
    if (engineFallback) return engineFallback;
    const rawMsg = String(err?.message || 'Proxy error');
    const isTimeout =
      err?.name === 'TimeoutError' ||
      err?.name === 'AbortError' ||
      /timeout|timed out|aborted/i.test(rawMsg);
    recordStreamMetric(isTimeout ? 'err_timeout' : 'err_5xx');
    return jsonResponse(
      {
        brand: 'Sonic',
        error: {
          code: isTimeout ? 'UPSTREAM_TIMEOUT' : 'STREAM_PROXY_ERROR',
          message: `音频数据流传输错误: ${redactSensitiveString(rawMsg)}`,
        },
      },
      {
        status: isTimeout ? 504 : 502,
        headers: corsHeaders({ 'Cache-Control': 'no-store' }),
      },
    );
  }
}
