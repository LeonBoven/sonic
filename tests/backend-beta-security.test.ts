import { onRequest as middleware } from '../functions/_middleware';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppEnv } from '../functions/_lib/types';
import { getSonicConfig } from '../functions/_lib/sonic/config';
import { evaluateContentFlags, getAllowedMediaDomains, isSourceEnabledByPolicy } from '../functions/_lib/sonic/licensing';
import {
  checkEngineAccess,
  hasSensitiveMediaQuery,
  normalizeEnginePathname,
  resetRateLimitsForTest,
  resetSafeFetchStateForTest,
  safeFetch, getSafeFetchPoolStatsForTest,
  validateSafeUrl,
} from '../functions/_lib/sonic/security';
import { onRequest as stream } from '../functions/api/music/stream';
import { onRequest as forward } from '../functions/api/sonic/forward';
import { onRequest as proxy } from '../functions/proxy';
import { onRequest as palette } from '../functions/palette';
import { onRequest as cover } from '../functions/api/music/cover';
import { onRequest as testAudio } from '../functions/api/sonic/test-audio';

const SECRET = 'engine_secret_at_least_32_characters_long';
const MEDIA = 'https://m701.music.126.net/a.mp3';
const OPTIONS = { allowedDomains: ['music.126.net'], bodyIdleTimeoutMs: 1000 };
const responses: Response[] = [];
const request = (path: string, init?: RequestInit) => new Request(`https://sonic.example.org${path}`, init);
const remember = (response: Response) => { responses.push(response); return response; };
const audio = (headers: HeadersInit = {}) => new Response('audio', {
  headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'public, max-age=600', ...Object.fromEntries(new Headers(headers)) },
});
const MEDIA_ROUTES = [
  { handle: stream, path: `/api/music/stream?url=${encodeURIComponent(MEDIA)}` },
  { handle: forward, path: `/api/sonic/forward?type=audio&url=${encodeURIComponent(MEDIA)}` },
  { handle: proxy, path: `/proxy?target=${encodeURIComponent('https://sycdn.kuwo.cn/a.mp3')}` },
];

function mediaRequest(path: string, init?: RequestInit): Request {
  const headers = new Headers(init?.headers);
  headers.set('CF-Connecting-IP', '198.51.100.19');
  return request(path, { ...init, headers });
}

beforeEach(() => {
  resetRateLimitsForTest();
  resetSafeFetchStateForTest();
});
afterEach(async () => {
  await Promise.all(responses.splice(0).map((r) => r.body?.cancel().catch(() => {})));
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetSafeFetchStateForTest();
});

describe('public beta: equivalent engine paths have one authentication boundary', () => {
  it.each(['/proxy', '/palette', '/api/music/palette', '/api/sonic/forward', '/api'])('%s authenticates every trailing-slash spelling', (path) => {
    for (const suffix of ['', '/', '///']) {
      const raw = `${path}${suffix}`;
      expect(normalizeEnginePathname(raw)).toBe(path);
      for (const env of [
        { SONIC_RUNTIME: 'linux-engine', SONIC_ENGINE_SECRET: SECRET },
        { SONIC_REQUIRE_ENGINE_AUTH: '1', SONIC_ENGINE_SECRET: SECRET },
      ]) {
        expect(checkEngineAccess(request(raw), env)?.status).toBe(401);
        expect(checkEngineAccess(request(raw, { headers: { 'X-Sonic-Engine-Key': SECRET } }), env)).toBeNull();
      }
    }
  });
  it('handlers deny slash aliases before fetching and still accept the key', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const env = { SONIC_RUNTIME: 'linux-engine', SONIC_ENGINE_SECRET: SECRET };
    for (const [handler, path] of [[proxy, '/proxy///'], [palette, '/palette/'], [palette, '/api/music/palette///']] as const) {
      expect((await handler({ request: request(path), env })).status).toBe(401);
      const allowed = await handler({ request: request(path, { headers: { 'X-Sonic-Engine-Key': SECRET } }), env });
      expect(allowed.status).toBe(400); // Missing input, not missing service credentials.
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('public beta: actual capability allowlists', () => {
  it.each([undefined, 'audio', 'cover', 'lyrics', 'catalog'] as const)('does not allow vendor apex services for capability %s', (capability) => {
    for (const env of [{}, { SONIC_CONTENT_POLICY: 'default', SONIC_ALLOWED_SOURCES: 'netease' }]) {
      const allowedDomains = getAllowedMediaDomains(env, capability);
      expect(allowedDomains.length).toBeGreaterThan(0);
      for (const host of ['qq.com', 'mail.qq.com', '163.com', 'mail.163.com', '126.net', 'mail.126.net', 'evil.qq.com.example.org']) {
        expect(validateSafeUrl(`https://${host}/`, { allowedDomains }).valid, host).toBe(false);
      }
    }
  });
  it('preserves required audio, MV, cover and lyrics hosts while separating capabilities', () => {
    const allowed = (url: string, capability: 'audio' | 'cover' | 'lyrics') => validateSafeUrl(url, { allowedDomains: getAllowedMediaDomains({}, capability) }).valid;
    expect(allowed(MEDIA, 'audio')).toBe(true);
    expect(allowed('https://ws.stream.qqmusic.qq.com/a.mp3', 'audio')).toBe(true);
    expect(allowed('https://vodkgeyttp8.vod.126.net/cloudmusic/a.mp4', 'audio')).toBe(true);
    expect(allowed('https://p1.music.126.net/a.jpg', 'cover')).toBe(true);
    expect(allowed('https://y.gtimg.cn/music/photo_new/a.jpg', 'cover')).toBe(true);
    expect(allowed('https://api.amll.dev/a.ttml', 'lyrics')).toBe(true);
    expect(allowed('https://lrclib.net/api/get', 'audio')).toBe(false);
    expect(allowed('https://y.qq.com/', 'cover')).toBe(false);
    expect(getAllowedMediaDomains({ SONIC_CONTENT_POLICY: 'strict-allowlist' })).toEqual([]);
  });
  it('blocks unrelated vendor domains before external forwarding', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    for (const host of ['mail.qq.com', 'mail.163.com', 'mail.126.net']) {
      const r = await forward({ request: request(`/api/sonic/forward?url=${encodeURIComponent(`https://${host}/`)}`), env: {} });
      expect(r.status).toBe(400);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('public beta: signed URLs across redirects', () => {
  it.each(['auth_key', 'vkey', 'auth', 'vuutv', 'dis_k', 'accesskey', 'access_token', 'x-amz-signature'])('detects decoded and mixed-case %s parameter names', (name) => {
    const encoded = [...name.toUpperCase()].map((c) => `%${c.charCodeAt(0).toString(16)}`).join('');
    expect(hasSensitiveMediaQuery(new URL(`${MEDIA}?${name}=secret`))).toBe(true);
    expect(hasSensitiveMediaQuery(new URL(`${MEDIA}?${encoded}=secret`))).toBe(true);
  });
  it('preserves Response API and exposes opt-in final target with cumulative sensitivity only in memory', async () => {
    const fetchSpy = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: '/signed?%61uth_key=secret' } }))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: '/public.mp3' } }))
      .mockResolvedValueOnce(audio());
    vi.stubGlobal('fetch', fetchSpy);
    const response = remember(await safeFetch(MEDIA, undefined, { ...OPTIONS, includeMetadata: true }));
    expect(response).toBeInstanceOf(Response);
    expect((response as any).finalUrl.href).toBe('https://m701.music.126.net/public.mp3');
    expect((response as any).sensitive).toBe(true);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(JSON.stringify([...response.headers])).not.toContain('secret');
    expect(await response.text()).toBe('audio');
  });
  it.each(MEDIA_ROUTES.slice(0, 2))('never public-caches a final signed hop on $path', async ({ handle, path }) => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: '/a.mp3?%64is_k=private-signature' } }))
      .mockResolvedValueOnce(audio()));
    const r = remember(await handle({ request: request(path), env: {} }));
    expect(r.status).toBe(200);
    expect(r.headers.get('Cache-Control')).toBe('private, no-store');
    expect(r.headers.get('Location')).toBeNull();
    expect(await r.text()).toBe('audio');
  });
  it('redirect mode proxies instead of exposing a final signed Location', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: '/a.mp3?%76uutv=secret' } }))
      .mockResolvedValueOnce(audio()));
    const r = remember(await stream({ request: request(`/api/music/stream?mode=redirect&url=${encodeURIComponent(MEDIA)}`), env: {} }));
    expect(r.status).toBe(200);
    expect(r.headers.get('Location')).toBeNull();
    expect(r.headers.get('Cache-Control')).toBe('private, no-store');
  });
  it('unsigned CORS-safe redirect mode still works after validating the complete chain', async () => {
    vi.stubGlobal('fetch', async () => audio());
    const r = await stream({ request: request(`/api/music/stream?mode=redirect&url=${encodeURIComponent(MEDIA)}`), env: {} });
    expect(r.status).toBe(302);
    expect(r.headers.get('Location')).toBe(MEDIA);
    expect(r.headers.get('Cache-Control')).toBe('private, no-store');
  });
  it('legacy proxy and cover inherit encoded redirect sensitivity and preserve downstream abort', async () => {
    for (const [handler, path, url, contentType] of [
      [proxy, '/proxy?target=', 'https://sycdn.kuwo.cn/a.mp3', 'audio/mpeg'],
      [cover, '/api/music/cover?url=', 'https://p1.music.126.net/a.jpg', 'image/jpeg'],
    ] as const) {
      const canceled = vi.fn();
      const controller = new AbortController();
      vi.stubGlobal('fetch', vi.fn()
        .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: '/signed?%61uth_key=secret' } }))
        .mockResolvedValueOnce(new Response(new ReadableStream({ cancel: canceled }), { headers: { 'Content-Type': contentType, 'Cache-Control': 'public' } })));
      const r = remember(await handler({ request: request(`${path}${encodeURIComponent(url)}`, { signal: controller.signal }), env: {} }));
      expect(r.status).toBe(200);
      expect(r.headers.get('Cache-Control')).toBe('private, no-store');
      controller.abort();
      await Promise.resolve();
      expect(canceled).toHaveBeenCalledTimes(1);
    }
  });
});

describe('public beta: shared media client budget and forward capabilities', () => {
  it('limits all media entry points together and keeps HEAD and covers available', async () => {
    const canceled = vi.fn();
    const upstream = vi.fn(async (target: string, init?: RequestInit) => {
      if (new URL(target).pathname.endsWith('.jpg')) {
        return new Response('cover', { headers: { 'Content-Type': 'image/jpeg' } });
      }
      const body = init?.method === 'HEAD' ? null : new ReadableStream({ cancel: canceled });
      return new Response(body, { headers: { 'Content-Type': 'audio/mpeg' } });
    });
    vi.stubGlobal('fetch', upstream);

    const controller = new AbortController();
    const open = async (route: typeof MEDIA_ROUTES[number], init?: RequestInit) =>
      remember(await route.handle({ request: mediaRequest(route.path, init), env: {} }));
    const responses = await Promise.all([
      open(MEDIA_ROUTES[0], { signal: controller.signal }),
      open(MEDIA_ROUTES[1]),
      open(MEDIA_ROUTES[2]),
      open(MEDIA_ROUTES[2]),
    ]);
    expect(responses.map(response => response.status)).toEqual([200, 200, 200, 200]);

    for (const route of MEDIA_ROUTES) {
      const denied = await open(route);
      expect(denied.status).toBe(429);
      expect(denied.headers.get('Retry-After')).toBe('5');
      expect((await denied.json()).error.code).toBe('STREAM_CONCURRENCY_LIMIT');
    }
    expect(upstream).toHaveBeenCalledTimes(4);

    for (const route of MEDIA_ROUTES) {
      const head = await open(route, { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(head.body).toBeNull();
    }
    const cover = remember(await forward({
      request: mediaRequest(`/api/sonic/forward?type=cover&url=${encodeURIComponent('https://p1.music.126.net/a.jpg')}`),
      env: {},
    }));
    expect(await cover.text()).toBe('cover');

    await responses[1].body!.cancel();
    expect(canceled).toHaveBeenCalledTimes(1);
    expect((await open(MEDIA_ROUTES[0])).status).toBe(200);
    controller.abort();
    expect(canceled).toHaveBeenCalledTimes(2);
    expect((await open(MEDIA_ROUTES[2])).status).toBe(200);
  });

  it.each([
    ['', 'audio/mpeg'],
    ['', 'application/octet-stream'],
    ['', null],
    ['cover', 'video/mp4'],
    ['catalog', 'audio/mpeg'],
    ['lyrics', 'binary/octet-stream'],
    ['audio', 'application/json'],
  ])('rejects a mismatched forward type %s and MIME %s', async (type, mime) => {
    const canceled = vi.fn();
    vi.stubGlobal('fetch', async () => new Response(new ReadableStream({ cancel: canceled }), {
      headers: mime ? { 'Content-Type': mime } : undefined,
    }));
    const path = `/api/sonic/forward?type=${type}&url=${encodeURIComponent('https://sycdn.kuwo.cn/a.mp3')}`;
    const result = await forward({ request: mediaRequest(path), env: {} });
    expect(result.status).toBe(415);
    expect((await result.json()).error.code).toBe('UNSUPPORTED_CONTENT_TYPE');
    expect(canceled).toHaveBeenCalledOnce();
  });

  it('keeps byte-range responses from typed media with a generic CDN MIME', async () => {
    const upstream = vi.fn(async (_url: string, _init?: RequestInit) => new Response('part', {
      status: 206,
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Range': 'bytes 0-3/20' },
    }));
    vi.stubGlobal('fetch', upstream);
    const url = `https://vod.126.net/sample.mp4`;
    const result = remember(await forward({
      request: mediaRequest(`/api/sonic/forward?type=video&url=${encodeURIComponent(url)}`, {
        headers: { Range: 'bytes=0-3' },
      }),
      env: {},
    }));
    expect(result.status).toBe(206);
    expect(result.headers.get('Content-Range')).toBe('bytes 0-3/20');
    expect(await result.text()).toBe('part');
    expect(upstream).toHaveBeenCalledWith(url, expect.objectContaining({
      headers: expect.any(Headers),
    }));
    expect(new Headers(upstream.mock.calls[0][1]?.headers).get('Range')).toBe('bytes=0-3');
  });

  it('releases the slot after complete, body failure and upstream rejection', async () => {
    const upstream = vi.fn()
      .mockResolvedValueOnce(audio())
      .mockResolvedValueOnce(new Response('unavailable', { status: 404 }))
      .mockRejectedValueOnce(new Error('provider unavailable'));
    let fail!: (error: Error) => void;
    const failingBody = new ReadableStream({ start(controller) { fail = error => controller.error(error); } });
    upstream.mockResolvedValueOnce(new Response(failingBody, { headers: { 'Content-Type': 'audio/mpeg' } }));
    upstream.mockImplementation(async () => audio());
    vi.stubGlobal('fetch', upstream);
    const route = MEDIA_ROUTES[1];
    const open = async () => remember(await route.handle({ request: mediaRequest(route.path), env: {} }));
    expect(await (await open()).text()).toBe('audio');
    expect((await open()).status).toBe(404);
    expect((await open()).status).toBe(502);
    const interrupted = await open();
    fail(new Error('interrupted stream'));
    await expect(interrupted.text()).rejects.toThrow('interrupted stream');

    const replacements = await Promise.all(Array.from({ length: 4 }, () => open()));
    expect(replacements.map(response => response.status)).toEqual([200, 200, 200, 200]);
  });
});

describe('public beta: independent first-byte and active-body budgets', () => {
  it('retains 16 JSON-pool first-byte slots and rejects the 17th pending fetch', async () => {
    const releases: Array<(r: Response) => void> = [];
    vi.stubGlobal('fetch', () => new Promise<Response>((resolve) => releases.push(resolve)));
    const pending = Array.from({ length: 16 }, () => safeFetch(MEDIA, undefined, OPTIONS));
    await Promise.resolve();
    await expect(safeFetch(MEDIA, undefined, OPTIONS)).rejects.toThrow('concurrency limit');
    releases.forEach((resolve) => resolve(new Response(null, { status: 204 })));
    await Promise.all(pending);
  });
  it('keeps the media pool independent so 16 JSON slots cannot starve streaming', async () => {
    const releases: Array<(r: Response) => void> = [];
    vi.stubGlobal('fetch', () => new Promise<Response>((resolve) => releases.push(resolve)));
    const jsonOptions = { ...OPTIONS, pool: 'json' as const };
    const pending = Array.from({ length: 16 }, () => safeFetch(MEDIA, undefined, jsonOptions));
    await Promise.resolve();
    const mediaPending = safeFetch(MEDIA, undefined, { ...OPTIONS, pool: 'media' });
    // Yield until every pending fetch (16 JSON + 1 media) has registered its resolver.
    while (releases.length < 17) await Promise.resolve();
    releases.forEach((resolve) => resolve(new Response(null, { status: 204 })));
    const [mediaResponse] = await Promise.all([mediaPending, ...pending]);
    // Not rejected: the media pool still has room while the JSON pool is exhausted.
    expect(mediaResponse.status).toBe(204);
  });
  it('bounds 17 unfinished JSON bodies even after headers finish; cancellation frees exactly one slot', async () => {
    const canceled = vi.fn();
    const fetchSpy = vi.fn(async () => new Response(new ReadableStream({ cancel: canceled })));
    vi.stubGlobal('fetch', fetchSpy);
    const held = await Promise.all(Array.from({ length: 16 }, async () => remember(await safeFetch(MEDIA, undefined, OPTIONS))));
    await expect(safeFetch(MEDIA, undefined, OPTIONS)).rejects.toThrow('body concurrency limit');
    await held[0].body!.cancel();
    const next = remember(await safeFetch(MEDIA, undefined, OPTIONS));
    expect(next.status).toBe(200);
    await expect(safeFetch(MEDIA, undefined, OPTIONS)).rejects.toThrow('body concurrency limit');
    expect(canceled).toHaveBeenCalled();
  });
  it('completion, body error and oversized responses release slots rather than leaking across requests', async () => {
    vi.stubGlobal('fetch', async () => audio());
    for (let i = 0; i < 70; i++) expect(await (await safeFetch(MEDIA, undefined, OPTIONS)).text()).toBe('audio');
    vi.stubGlobal('fetch', async () => new Response(new ReadableStream({ start(c) { c.error(new Error('broken')); } })));
    for (let i = 0; i < 70; i++) await expect((await safeFetch(MEDIA, undefined, OPTIONS)).text()).rejects.toThrow('broken');
    vi.stubGlobal('fetch', async () => new Response('xx', { headers: { 'Content-Length': '2' } }));
    for (let i = 0; i < 70; i++) await expect(safeFetch(MEDIA, undefined, { ...OPTIONS, maxBytes: 1 })).rejects.toThrow('exceeds');
    vi.stubGlobal('fetch', async () => audio());
    expect(await (await safeFetch(MEDIA, undefined, OPTIONS)).text()).toBe('audio');
  });
  it('HEAD and null bodies do not consume body slots, including an unexpected HEAD body', async () => {
    const canceled = vi.fn();
    vi.stubGlobal('fetch', async () => new Response(new ReadableStream({ cancel: canceled })));
    for (let i = 0; i < 70; i++) {
      const r = await safeFetch(MEDIA, { method: 'HEAD' }, OPTIONS);
      expect(r.body).toBeNull();
    }
    expect(canceled).toHaveBeenCalledTimes(70);
    vi.stubGlobal('fetch', async () => new Response(null, { status: 204 }));
    for (let i = 0; i < 70; i++) expect((await safeFetch(MEDIA, undefined, OPTIONS)).status).toBe(204);
  });
  it('an abort after headers cancels upstream, errors downstream, and releases the budget', async () => {
    const canceled = vi.fn();
    vi.stubGlobal('fetch', async () => new Response(new ReadableStream({ cancel: canceled })));
    for (let i = 0; i < 70; i++) {
      const controller = new AbortController();
      const r = await safeFetch(MEDIA, { signal: controller.signal }, OPTIONS);
      const reading = r.text();
      controller.abort();
      await expect(reading).rejects.toMatchObject({ name: 'AbortError' });
    }
    expect(canceled).toHaveBeenCalledTimes(70);
  });
  it('maxBytes=0 does not disable activity bounds or idle cleanup for unread bodies', async () => {
    vi.useFakeTimers();
    const canceled = vi.fn();
    vi.stubGlobal('fetch', async () => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(1)); }, cancel: canceled })));
    const held = await Promise.all(Array.from({ length: 16 }, () => safeFetch(MEDIA, undefined, { ...OPTIONS, maxBytes: 0, bodyIdleTimeoutMs: 10 })));
    await expect(safeFetch(MEDIA, undefined, { ...OPTIONS, maxBytes: 0 })).rejects.toThrow('body concurrency limit');
    await vi.advanceTimersByTimeAsync(11);
    for (const r of held) await expect(r.text()).rejects.toThrow('idle timeout');
    expect(canceled).toHaveBeenCalledTimes(17); // The refused 17th response is canceled as well.
    vi.stubGlobal('fetch', async () => audio());
    expect(await (await safeFetch(MEDIA, undefined, OPTIONS)).text()).toBe('audio');
  });
  it('cancels a trickling upstream at the total body deadline and releases its slot', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    let source!: ReadableStreamDefaultController<Uint8Array>;
    vi.stubGlobal('fetch', async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { source = controller; },
      cancel,
    })));
    const response = await safeFetch(MEDIA, undefined, {
      ...OPTIONS, bodyIdleTimeoutMs: 30, bodyTotalTimeoutMs: 75,
    });
    const reading = expect(response.arrayBuffer()).rejects.toMatchObject({
      name: 'TimeoutError', message: 'Upstream body total timeout',
    });
    for (let chunk = 0; chunk < 4; chunk++) {
      source.enqueue(Uint8Array.of(chunk));
      await vi.advanceTimersByTimeAsync(chunk === 3 ? 16 : 20);
    }
    await reading;
    expect(cancel).toHaveBeenCalledOnce();
    expect(getSafeFetchPoolStatsForTest().bodies.json).toBe(0);
  });
  it('stream and forward expose overload as retryable 503 without changing the error envelope', async () => {
    vi.stubGlobal('fetch', async () => new Response(new ReadableStream()));
    // stream/forward draw from the media pool: exhaust exactly that pool.
    await Promise.all(Array.from({ length: 48 }, async () => remember(await safeFetch(MEDIA, undefined, { ...OPTIONS, pool: 'media' }))));
    for (const handler of [stream, forward]) {
      // forward draws from the media pool only for type=audio requests.
      const suffix = handler === forward ? '&type=audio' : '';
      const r = await handler({ request: request(`/api/music/stream?url=${encodeURIComponent(MEDIA)}${suffix}`), env: {} });
      expect(r.status).toBe(503);
      expect(r.headers.get('Retry-After')).toBeTruthy();
      expect((await r.json() as any).error.code).toBe('UPSTREAM_BUSY');
    }
  });
});

describe('public beta: synthetic source production gate', () => {
  it.each(['default', 'strict-allowlist'])('denies explicit production flags and allowlist in %s mode', async (policy) => {
    const env: AppEnv = { SONIC_ENV: '  PRODUCTION ', SONIC_CONTENT_POLICY: policy, SONIC_ENABLE_SYNTHETIC_TEST_SOURCE: '1', SONIC_ALLOWED_SOURCES: 'synthetic' };
    expect(evaluateContentFlags(env).enableSynthetic).toBe(false);
    expect(isSourceEnabledByPolicy('synthetic', env)).toBe(false);
    expect(getSonicConfig(env).enableSynthetic).toBe(false);
    for (const id of ['syn-440hz', 'syn-fault-500']) {
      const r = await testAudio({ request: request(`/api/sonic/test-audio?id=${id}`), env });
      expect(r.status).toBe(403);
      expect((await r.json() as any).error.code).toBe('SOURCE_DISABLED_BY_POLICY');
    }
  });
  it('keeps the default closed and explicitly enabled staging test audio functional', async () => {
    expect(getSonicConfig({}).enableSynthetic).toBe(false);
    expect((await testAudio({ request: request('/api/sonic/test-audio?id=syn-440hz'), env: {} })).status).toBe(403);
    const env = { SONIC_ENV: 'staging', SONIC_ENABLE_SYNTHETIC_TEST_SOURCE: '1' };
    const r = await testAudio({ request: request('/api/sonic/test-audio?id=syn-440hz', { headers: { Range: 'bytes=0-43' } }), env });
    expect(r.status).toBe(206);
    expect(new TextDecoder().decode(new Uint8Array(await r.arrayBuffer()).slice(0, 4))).toBe('RIFF');
  });
});

describe('protected gateway responses never enter shared HTTP caches', () => {
  const lockedRoutes = [
    ['/api/music/stream', { SONIC_REQUIRE_AUTH: '1' }],
    ['/api/music/cover', { SONIC_ACCESS_MODE: 'invite' }],
    ['/api/sonic/engine/health', {}],
    ['/proxy', { SONIC_REQUIRE_ENGINE_AUTH: '1' }],
  ] as const;
  for (const [path, env] of lockedRoutes) {
    it(`forces private response headers on ${path} (${JSON.stringify(env)})`, async () => {
      const response = await middleware({
        request: new Request(`https://sonic.test${path}`, { headers: { 'X-Sonic-Engine-Key': 'unit-test-access-key-of-32-bytes-valid' } }),
        env: { SONIC_ENV: 'test', SONIC_ENGINE_SECRET: 'unit-test-access-key-of-32-bytes-valid', ...env },
        next: async () => new Response('public-looking data', { headers: { 'Cache-Control': 'public, max-age=600' } }),
      });
      expect(response.status).toBe(200);
      for (const header of ['cache-control', 'cdn-cache-control', 'cloudflare-cdn-cache-control'])
        expect(response.headers.get(header)).toBe('private, no-store');
      await response.arrayBuffer();
    });
  }

  it('does not change cache policy on an open unsigned stream', async () => {
    const response = await middleware({
      request: new Request('https://sonic.test/api/music/stream'),
      env: { SONIC_ENV: 'test', SONIC_ACCESS_MODE: 'open' },
      next: async () => new Response('public media', { headers: { 'Cache-Control': 'public, max-age=600' } }),
    });
    expect(response.headers.get('cache-control')).toBe('public, max-age=600');
    await response.arrayBuffer();
  });
});
