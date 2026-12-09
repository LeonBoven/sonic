import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppEnv } from '../functions/_lib/types';

const { engineMock } = vi.hoisted(() => ({ engineMock: vi.fn() }));
vi.mock('../functions/_lib/sonic/local-engine', async (original) => ({
  ...await original<typeof import('../functions/_lib/sonic/local-engine')>(),
  callLocalEngineJson: engineMock,
}));

import { buildStreamCacheIdentifier, resolvePlayableStream, type ResolvedStreamInfo } from '../functions/_lib/sonic/native-protocols';
import { computeContentPolicyEpoch } from '../functions/_lib/sonic/licensing';
import { clearSonicMemoryCacheForTest, getSonicCachedJson, putSonicCachedJson } from '../functions/_lib/sonic/cache';
import { onRequest as stream } from '../functions/api/music/stream';
import { buildRateLimitErrorResponse, resetRateLimitsForTest } from '../functions/_lib/sonic/security';

const env: AppEnv = {
  SONIC_ENV: 'test', SONIC_LOCAL_ENGINE_URL: 'https://engine.invalid',
  SONIC_ENABLE_LOCAL_ENGINE: '1', SONIC_ENABLE_FREE_CROSS_MATCH: '0',
  SONIC_ENABLE_GDSTUDIO: '0', SONIC_ENABLE_QQ: '0', SONIC_ENABLE_KUGOU: '0', SONIC_ENABLE_KUWO: '0',
};
const info = (name: string, extra: Partial<ResolvedStreamInfo> = {}): ResolvedStreamInfo => ({
  url: `https://m701.music.126.net/${name}.mp3`, provider: 'local-qq', via: 'local-engine:free-match',
  isTrial: false, streamType: 'full', corsSafe: true, degraded: false, attempts: [],
  resolvedSource: 'qq', resolvedId: 'qq-real-id', resolvedTitle: 'Resolved title', resolvedArtist: 'Resolved artist',
  ...extra,
});
const engineSuccess = (value: ResolvedStreamInfo) => ({ ok: true, data: { ok: true, data: value }, latencyMs: 1, status: 200, circuitState: 'CLOSED' });
const engineFailure = () => ({ ok: false, data: { ok: false }, error: 'unavailable', latencyMs: 1, status: 503, circuitState: 'OPEN', skippedByCircuit: true });
const opts = { id: '1001', source: 'netease', quality: '320', title: 'Track', artist: 'Artist' };
// Stream cache keys embed the content-policy epoch (audit P1-7): the seeded
// entry must be written under the exact key the resolver will look up.
const cacheId = buildStreamCacheIdentifier({ ...opts, policyEpoch: computeContentPolicyEpoch(env) });
const request = (query = '', init: RequestInit = {}) => new Request(`https://sonic.test/api/music/stream?id=1001&source=netease&title=Track&artist=Artist${query}`, init);
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};

beforeEach(() => {
  clearSonicMemoryCacheForTest();
  resetRateLimitsForTest();
  engineMock.mockReset().mockResolvedValue(engineSuccess(info('fresh')));
  vi.stubGlobal('fetch', vi.fn(async (_input, init?: RequestInit) => new Response(init?.method === 'HEAD' ? null : new Uint8Array([1, 2, 3, 4]), {
    headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': '4' },
  })));
});
afterEach(() => {
  clearSonicMemoryCacheForTest();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('release follow-up scoped stream cache retry', () => {
  it.each([
    ['public', {}, { 'Access-Control-Allow-Origin': '*' }, true],
    ['signed', { url: 'https://m701.music.126.net/track.mp3?token=secret' }, { 'Access-Control-Allow-Origin': '*' }, false],
    ['private', {}, { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'private' }, false],
    ['missing-cors', {}, {}, false],
  ] as const)('advertises only verified public browser media (%s)', async (_name, extra, cors, direct) => {
    engineMock.mockResolvedValue(engineSuccess(info('track', {
      resolvedSource: 'netease', resolvedId: '1001', completenessEvidence: 'provider', ...extra,
    })))
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, {
      headers: { 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes', ...cors },
    }))
    const result = await stream({ request: request('&mode=playback', { method: 'HEAD' }), env })
    expect(result.status).toBe(200)
    expect(result.headers.get('X-Sonic-Playback-Url')).toBe(direct ? 'https://m701.music.126.net/track.mp3' : null)
    if (direct) expect(result.headers.get('Cache-Control')).toBe('private, no-store')
    expect(result.headers.get('Access-Control-Expose-Headers')).toContain('X-Sonic-Playback-Url')
  })

  it('does not advertise a direct URL when a playback HEAD is served by the Engine', async () => {
    const directUrl = 'https://m701.music.126.net/engine-only.mp3';
    engineMock.mockResolvedValue(engineSuccess(info('track', {
      resolvedSource: 'netease', resolvedId: '1001', completenessEvidence: 'provider',
    })));
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { headers: {
        'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes',
        'X-Sonic-Playback-Url': directUrl, 'Cache-Control': 'private, no-store',
      } }));
    const response = await stream({ request: request('&mode=playback', { method: 'HEAD' }), env });
    expect(response.status).toBe(200);
    expect(response.headers.get('X-Sonic-Via')).toBe('local-engine-stream-fallback');
    expect(response.headers.get('X-Sonic-Playback-Url')).toBeNull();
    expect(response.headers.get('Accept-Ranges')).toBe('bytes');
  });

  it.each([[503, 'STREAM_UNAVAILABLE_DEGRADED'], [429, 'UPSTREAM_RATE_LIMITED']])(
    'classifies a temporary native resolver HTTP %i failure', async (status, code) => {
      vi.mocked(fetch).mockImplementation(async () => new Response(null, { status }))
      const response = await stream({ request: request(), env: { ...env, SONIC_ENABLE_LOCAL_ENGINE: '0' } })
      expect(response.status).toBe(status)
      expect((await response.json()).error.code).toBe(code)
      expect(response.headers.get('Cache-Control')).toBe('no-store')
    },
  )

  it('prefers the Engine for proxied playback and preserves its throttle without another CDN request', async () => {
    engineMock.mockResolvedValue(engineSuccess(info('track', {
      resolvedSource: 'netease', resolvedId: '1001', completenessEvidence: 'provider',
    })))
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) => new Response(null, { status: 429, headers: { 'Retry-After': '12' } }))
    vi.stubGlobal('fetch', fetchMock)
    const response = await stream({ request: request('&mode=playback'), env })
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('https://engine.invalid/api/music/stream')
    expect(response.status).toBe(429)
    expect(response.headers.get('Retry-After')).toBe('12')
  })

  it('routes an explicit direct-CDN recovery via the local Engine and preserves its range', async () => {
    engineMock.mockResolvedValue(engineSuccess(info('track', {
      via: 'cf-direct', resolvedSource: 'netease', resolvedId: '1001', completenessEvidence: 'provider',
    })))
    vi.mocked(fetch).mockResolvedValueOnce(new Response(new Uint8Array(4), { status: 206, headers: {
      'Content-Type': 'audio/mpeg', 'Content-Range': 'bytes 20-23/999',
    } }))
    const response = await stream({ request: request('&mode=proxy', { headers: { Range: 'bytes=20-23' } }), env })
    expect(response.status).toBe(206)
    expect(response.headers.get('Content-Range')).toBe('bytes 20-23/999')
    expect(response.headers.get('X-Sonic-Playback-Url')).toBeNull()
    expect(String(vi.mocked(fetch).mock.calls[0]?.[0])).toContain('https://engine.invalid/api/music/stream')
    expect(new Headers(vi.mocked(fetch).mock.calls[0]?.[1]?.headers).get('Range')).toBe('bytes=20-23')
    await response.arrayBuffer()
  })

  it('keeps unverified URLs playable but requires trusted completeness evidence for a full download', async () => {
    const unknown = await stream({ request: request('&nocache=1'), env })
    expect(unknown.status).toBe(200)
    expect(unknown.headers.get('X-Sonic-Stream-Type')).toBeNull()
    await unknown.arrayBuffer()
    const strict = () => stream({ request: request('&allowTrial=0&nocache=1'), env })
    for (const extra of [
      {}, {streamType:'trial' as const, isTrial:true}, {completenessEvidence:'provider' as const, isTrial:true, resolvedSource:'netease'},
    ]) {
      engineMock.mockResolvedValue(engineSuccess(info('preview', extra)))
      expect((await strict()).status).toBe(404)
    }
    const direct = new Request('https://sonic.test/api/music/stream?target=https://m701.music.126.net/direct.mp3&allowTrial=0')
    expect((await stream({request:direct, env})).status).toBe(400)
    engineMock.mockResolvedValue(engineSuccess(info('official', {resolvedSource:'netease', resolvedId:'1001', completenessEvidence:'provider'})))
    const complete = await strict()
    expect(complete.status).toBe(200)
    expect(complete.headers.get('X-Sonic-Stream-Type')).toBe('full')
    expect(complete.headers.get('X-Sonic-Resolved-Id')).toBe('1001')
    await complete.arrayBuffer()
  })

  it.each([true, false])('validates the QQ file signature before relabelling a seek response (MP4=%s)', async valid => {
    const settings = { SONIC_CONTENT_POLICY: 'strict-allowlist', SONIC_ALLOWED_SOURCES: 'qq' }
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input, init) => {
      if (new URL(String(input)).hostname === 'u.y.qq.com') {
        return Response.json({req_0: {data: {midurlinfo: [{purl: 'sample.m4a'}], sip: ['https://ws.stream.qqmusic.qq.com/']}}})
      }
      const range = new Headers(init.headers).get('range')!
      calls.push(range)
      const header = new Uint8Array(32)
      header[3] = 32
      header.set(new TextEncoder().encode(valid ? 'ftypmp42' : '<html>  '), 4)
      const first = range === 'bytes=0-31'
      return new Response(first ? header : new Uint8Array([3, 4]), { status: 206, headers: {
        'Content-Range': first ? 'bytes 0-31/2000' : 'bytes 200-201/2000', 'Content-Type': 'application/x-www-form-urlencoded',
      } })
    }))
    const seek = new Request('https://sonic.test/api/music/stream?source=qq&id=sample', { headers: { Range: 'bytes=200-201' } })
    const r = await stream({ request: seek, env: settings })
    expect(r.status).toBe(valid ? 206 : 415)
    expect(calls).toEqual(['bytes=200-201', 'bytes=0-31'])
    if (valid) {
      expect(r.headers.get('content-type')).toBe('audio/mp4')
      expect(r.headers.get('content-range')).toBe('bytes 200-201/2000')
      expect([...new Uint8Array(await r.arrayBuffer())]).toEqual([3, 4])
    }
  })

  it('plays the requested Kugou recording without substituting other matches or guessing completeness from bitrate', async () => {
    const calls: string[] = []
    const url = 'https://sharefs.kugou.com/instrumental.mp3'
    vi.stubGlobal('fetch', vi.fn(async input => {
      const target = new URL(String(input))
      calls.push(target.hostname)
      if (target.hostname === 'm.kugou.com') return Response.json({ url, fileSize: 4196092, timeLength: 262 })
      throw new Error('An unrelated lookup should not delay an available recording')
    }))
    const settings = { SONIC_CONTENT_POLICY: 'strict-allowlist', SONIC_ALLOWED_SOURCES: 'kugou,qq,kuwo', SONIC_ENABLE_FREE_CROSS_MATCH: '1' }
    const sample = { source: 'kugou', id: '9F73B710E90D7E9B156A738B9F100058', title: '在你的身边 (伴奏)', artist: '盛哲', durationSec: 262 }
    const result = await resolvePlayableStream(sample, settings)
    expect(result).toMatchObject({ url, resolvedId: sample.id, resolvedSource: 'kugou', size: 4196092 })
    expect(result?.streamType).toBeUndefined()
    expect(result?.attempts.every(attempt => attempt.ok)).toBe(true)
    expect(calls).toEqual(['m.kugou.com'])
    expect((await resolvePlayableStream({ ...sample, allowTrial: false }, settings))?.url).toBe('')
  })

  it('uses explicit trial metadata for the requested provider ID and keeps caller-supplied labels out of the evidence', async () => {
    const nativeEnv = {
      SONIC_CONTENT_POLICY: 'strict-allowlist', SONIC_ALLOWED_SOURCES: 'netease',
      SONIC_ENABLE_NETEASE: '1', SONIC_NCM_API_URL: 'http://ncm:3000',
    }
    const mockProvider = (item: Record<string, unknown>) => vi.stubGlobal('fetch', vi.fn(async () =>
      Response.json({data: [{url:'https://m701.music.126.net/track.mp3', id:1001, ...item}]})))
    mockProvider({freeTrialInfo:null})
    const full = await resolvePlayableStream({...opts, allowTrial:false, nocache:true}, nativeEnv)
    expect(full).toMatchObject({streamType:'full', completenessEvidence:'provider', resolvedId:'1001'})
    expect(full?.resolvedTitle).toBeUndefined()
    mockProvider({})
    expect((await resolvePlayableStream({...opts, nocache:true}, nativeEnv))?.streamType).toBeUndefined()
    for (const item of [{}, {freeTrialInfo:{start:0, end:30}}, {id:2000, freeTrialInfo:null}]) {
      mockProvider(item)
      expect((await resolvePlayableStream({...opts, allowTrial:false, nocache:true}, nativeEnv))?.url).toBe('')
    }
    mockProvider({freeTrialInfo:{start:0,end:30}})
    expect(await resolvePlayableStream({...opts, nocache:true}, nativeEnv)).toMatchObject({streamType:'trial', isTrial:true, trialDuration:30})
  })

  it('synthetic media exposes the generated file identity on full and ranged transfers', async () => {
    const localEnv = { SONIC_RUNTIME:'linux-engine', SONIC_CONTENT_POLICY:'strict-allowlist', SONIC_ALLOWED_SOURCES:'synthetic', SONIC_ENABLE_SYNTHETIC_TEST_SOURCE:'1', SONIC_ENGINE_SECRET:'stream-evidence-test-secret-32-characters' }
    for (const range of ['', 'bytes=0-43']) {
      const headers = new Headers({'X-Sonic-Engine-Key':'stream-evidence-test-secret-32-characters'})
      if (range) headers.set('Range', range)
      const req = new Request('https://sonic.test/api/music/stream?source=synthetic&id=syn-440hz&allowTrial=0', {headers})
      const result = await stream({request:req, env:localEnv})
      expect(result.status).toBe(range ? 206 : 200)
      expect(result.headers.get('X-Sonic-Stream-Type')).toBe('full')
      expect(result.headers.get('X-Sonic-Resolved-Id')).toBe('syn-440hz')
      expect(result.headers.get('X-Sonic-Resolved-Source')).toBe('synthetic')
      await result.arrayBuffer()
    }
  })

  it('an explicit retry bypasses fresh resolution and replaces its successful provider/ID mapping', async () => {
    engineMock.mockResolvedValueOnce(engineSuccess(info('expired'))).mockResolvedValueOnce(engineSuccess(info('renewed', { resolvedId: 'new-provider-id' })));
    expect((await resolvePlayableStream(opts, env))?.url).toContain('expired');
    expect((await resolvePlayableStream(opts, env))?.url).toContain('expired');
    expect(engineMock).toHaveBeenCalledTimes(1);
    const fresh = await resolvePlayableStream({ ...opts, nocache: true }, env);
    expect(fresh).toMatchObject({ resolvedSource: 'qq', resolvedId: 'new-provider-id' });
    expect(fresh?.url).toContain('renewed');
    expect(engineMock.mock.calls[1][0]).toContain('nocache=1');
    const cached = await resolvePlayableStream(opts, env);
    expect(cached?.url).toContain('renewed');
    expect(cached).toMatchObject({ resolvedSource: 'qq', resolvedId: 'new-provider-id' });
    expect(engineMock).toHaveBeenCalledTimes(2);
  });

  it('does not resurrect a stale failed URL when a fresh retry sees an unavailable engine', async () => {
    vi.useFakeTimers();
    await putSonicCachedJson('stream-url-v1', cacheId, info('stale-expired'), 1, 1200, env);
    await vi.advanceTimersByTimeAsync(1001);
    engineMock.mockResolvedValue(engineFailure());
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"data":[]}', { headers: { 'Content-Type': 'application/json' } })));
    const stale = await resolvePlayableStream(opts, env);
    expect(stale?.url).toContain('stale-expired');
    const fresh = await resolvePlayableStream({ ...opts, nocache: true }, env);
    expect(fresh?.url).toBe('');
    expect(fresh?.streamType).toBe('unavailable');
    expect(fresh?.attempts.some(attempt => attempt.via.startsWith('stale-cache:'))).toBe(false);
  });

  it('a failed resolution is not cached as success, and fresh retry recovers the cache', async () => {
    engineMock.mockResolvedValueOnce(engineFailure());
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"data":[]}', { headers: { 'Content-Type': 'application/json' } })));
    const failed = await resolvePlayableStream(opts, env);
    expect(failed?.url).toBe('');
    expect(await getSonicCachedJson('stream-url-v1', cacheId, env)).toBeNull();
    engineMock.mockResolvedValue(engineSuccess(info('recovered')));
    const recovered = await resolvePlayableStream({ ...opts, nocache: true }, env);
    expect(recovered?.url).toContain('recovered');
    expect((await resolvePlayableStream(opts, env))?.url).toBe(recovered?.url);
    expect(engineMock).toHaveBeenCalledTimes(2);
  });

  it.each(['&nocache=0', '&nocache=', '&nocache=true', '&retry=1&ts=123', '&_t=123', '&bypass=1'])('does not globally bypass caches for %s', async query => {
    await resolvePlayableStream(opts, env);
    const response = await stream({ request: request(query), env });
    expect(response.status).toBe(200);
    await response.arrayBuffer();
    expect(engineMock).toHaveBeenCalledTimes(1);
  });

  it('nocache=1 at the playback endpoint propagates refresh but preserves stream headers and metadata shape', async () => {
    await resolvePlayableStream(opts, env);
    engineMock.mockResolvedValue(engineSuccess(info('endpoint-fresh', { resolvedId: 'fresh-qq-id', streamType: 'trial', isTrial: true, trialDuration: 30 })));
    const response = await stream({ request: request('&nocache=1', { method: 'HEAD' }), env });
    expect(response.status).toBe(200);
    expect(engineMock).toHaveBeenCalledTimes(2);
    expect(response.headers.get('x-sonic-resolved-source')).toBe('qq');
    expect(response.headers.get('x-sonic-resolved-id')).toBe('fresh-qq-id');
    expect(decodeURIComponent(response.headers.get('x-sonic-resolved-title')!)).toBe('Resolved title');
    expect(response.headers.get('x-sonic-stream-type')).toBe('trial');
    expect(response.headers.get('x-sonic-trial-duration')).toBe('30');
    expect(response.headers.get('access-control-expose-headers')).toContain('X-Sonic-Resolved-Id');
    expect(response.headers.get('content-type')).toBe('audio/mpeg');
  });

  it('does not synthesize another provider+original-ID pair from incomplete resolver metadata', async () => {
    engineMock.mockResolvedValue(engineSuccess(info('no-id', { resolvedId: undefined })));
    const response = await stream({ request: request('&nocache=1'), env });
    await response.arrayBuffer();
    expect(response.status).toBe(200);
    expect(response.headers.get('x-sonic-resolved-source')).toBeNull();
    expect(response.headers.get('x-sonic-resolved-id')).toBeNull();
    expect(response.headers.get('x-sonic-provider')).toBe('local-qq');
  });

  it('keeps the existing unavailable error shape after a fresh miss', async () => {
    engineMock.mockResolvedValue(engineFailure());
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"data":[]}', { headers: { 'Content-Type': 'application/json' } })));
    const response = await stream({ request: request('&nocache=1'), env });
    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-sonic-stream-type')).toBe('unavailable');
    expect(await response.json()).toMatchObject({
      brand: 'Sonic', error: { code: 'STREAM_NOT_FOUND', message: '当前曲目暂无可用音源或受版权限制' },
      meta: { cached: false, cacheLevel: 'none', provider: 'none', attempts: expect.any(Array) },
    });
  });
});

describe('release follow-up retry cancellation', () => {
  it('caller cancellation prevents fallback, cache writes and fabricated endpoint failures', async () => {
    const parent = new AbortController();
    const entered = deferred<AbortSignal>();
    engineMock.mockImplementation((_path, _env, options) => new Promise((_resolve, reject) => {
      entered.resolve(options.signal);
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
    }));
    const pending = stream({ request: request('&nocache=1', { signal: parent.signal }), env });
    const signal = await entered.promise;
    const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    parent.abort();
    await assertion;
    expect(signal.aborted).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    expect(await getSonicCachedJson('stream-url-v1', cacheId, env)).toBeNull();
  });

  it('ignores an older cancelled success so it cannot overwrite the newer fresh result', async () => {
    const parent = new AbortController();
    const old = deferred<any>();
    engineMock.mockReturnValueOnce(old.promise).mockResolvedValueOnce(engineSuccess(info('current')));
    const first = resolvePlayableStream({ ...opts, nocache: true, signal: parent.signal }, env);
    await vi.waitFor(() => expect(engineMock).toHaveBeenCalledTimes(1));
    parent.abort();
    await resolvePlayableStream({ ...opts, nocache: true }, env);
    const assertion = expect(first).rejects.toMatchObject({ name: 'AbortError' });
    old.resolve(engineSuccess(info('late-old')));
    await assertion;
    expect((await resolvePlayableStream(opts, env))?.url).toContain('current');
    expect(engineMock).toHaveBeenCalledTimes(2);
  });

  it('native provider retry propagates caller cancellation and starts no external fallback', async () => {
    const parent = new AbortController();
    const entered = deferred<AbortSignal>();
    vi.stubGlobal('fetch', vi.fn((_input, init: RequestInit) => new Promise((_resolve, reject) => {
      const signal = init.signal!;
      entered.resolve(signal);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    })));
    const pending = resolvePlayableStream({ ...opts, nocache: true, signal: parent.signal }, { ...env, SONIC_ENABLE_LOCAL_ENGINE: '0' });
    const signal = await entered.promise;
    const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    parent.abort();
    await assertion;
    expect(signal.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await getSonicCachedJson('stream-url-v1', cacheId, env)).toBeNull();
  });
});

it('exposes durable limiter policy and cooldown headers to browsers on the 429 response', () => {
  const response = buildRateLimitErrorResponse({
    allowed: false, tier: 'anonymous', limit: 240, remaining: 0, resetSec: 37, backend: 'durable-object',
  })
  expect(response.status).toBe(429)
  expect(response.headers.get('Retry-After')).toBe('37')
  const exposed = response.headers.get('Access-Control-Expose-Headers')?.toLowerCase().split(/,\s*/)
  expect(exposed).toEqual(expect.arrayContaining([
    'retry-after', 'x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset', 'x-ratelimit-backend',
  ]))
})
