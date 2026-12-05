import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseDeploymentOrigin } from './pages-release-lib.mjs';

export function mediaSample(env = process.env) {
  const query = env.SONIC_SMOKE_QUERY?.trim();
  const source = env.SONIC_SMOKE_SOURCE?.trim();
  const id = env.SONIC_SMOKE_TRACK_ID?.trim();
  if (!query || !source || !id) throw new Error('Supply SONIC_SMOKE_QUERY, SONIC_SMOKE_SOURCE and SONIC_SMOKE_TRACK_ID for an approved recording');
  if (env.SONIC_ACCESS_MODE === 'invite' && !env.SONIC_SMOKE_ACCESS_SESSION?.trim()) {
    throw new Error('Supply a dedicated SONIC_SMOKE_ACCESS_SESSION for the invite environment');
  }
  if (env.SONIC_ALLOWED_SOURCES && !env.SONIC_ALLOWED_SOURCES.split(',').map(s => s.trim()).includes(source)) {
    throw new Error('Smoke recording source is outside the configured allowlist');
  }
  return { query, source, id };
}

async function checkMedia(origin, sample, env) {
  const base = parseDeploymentOrigin(origin, { allowLoopback: env.SONIC_DEPLOY_ENV !== 'production' });
  const { chromium } = createRequire(resolve('player/package.json'))('@playwright/test');
  const browser = await chromium.launch({
    args: ['--autoplay-policy=no-user-gesture-required'],
    executablePath: env.E2E_CHROMIUM_EXECUTABLE || undefined,
  });
  try {
    const context = await browser.newContext();
    if (env.SONIC_ACCESS_MODE === 'invite') {
      await context.addCookies([{ name: '__Host-sonic_access', value: env.SONIC_SMOKE_ACCESS_SESSION.trim(),
        url: base, secure: true, httpOnly: true, sameSite: 'Strict' }]);
    }
    const page = await context.newPage();
    const home = await page.goto(base, { waitUntil: 'domcontentloaded', timeout: 20000 });
    if (home?.status() !== 200 || new URL(page.url()).origin !== base) throw new Error('Candidate homepage unavailable or redirected off origin');
    const result = await page.evaluate(async ({ query, source, id }) => {
      const signal = AbortSignal.timeout(30000);
      const search = await fetch('/api/sonic/search/nexus?' + new URLSearchParams({ q: query, count: '20' }), { signal, cache: 'no-store' });
      if (!search.ok) throw new Error('Smoke search failed: HTTP ' + search.status);
      const payload = await search.json();
      const matches = row => (row.platform ?? row.source) === source && String(row.platformId ?? row.id) === id;
      const track = payload.data?.tracks?.find(row => matches(row) || row.sources?.some(matches));
      if (!track) throw new Error('Approved recording missing from search');
      const stream = '/api/music/stream?' + new URLSearchParams({ id, source, mode: 'proxy', title: track.title || '', artist: track.artist || '' });
      const range = await fetch(stream, { signal, headers: { Range: 'bytes=0-43' }, cache: 'no-store' });
      try {
        if (range.status !== 206 || !/^bytes 0-43\/\d+$/i.test(range.headers.get('content-range') || '')) {
          throw new Error('Approved recording did not return the requested byte range');
        }
      } finally { await range.body?.cancel(); }
      const audio = new Audio(stream);
      try {
        await new Promise((done, fail) => {
          let seekTarget;
          let seeked = false;
          const timeout = setTimeout(() => fail(new Error('Audio decode, playback or seek timed out')), 30000);
          function finish(error) {
            clearTimeout(timeout);
            audio.ontimeupdate = audio.onseeked = audio.onerror = null;
            if (error) fail(error); else done();
          }
          audio.onerror = () => finish(new Error('Audio decoder rejected the stream'));
          audio.onseeked = () => { seeked = seekTarget !== undefined && Math.abs(audio.currentTime - seekTarget) < 1; };
          audio.ontimeupdate = () => {
            if (seekTarget === undefined && audio.currentTime > 0.1 && Number.isFinite(audio.duration) && audio.duration > 3) {
              seekTarget = Math.min(5, audio.duration / 2);
              audio.currentTime = seekTarget;
            } else if (seeked && !audio.seeking && audio.currentTime > seekTarget + 0.1) {
              finish();
            }
          };
          audio.play().catch(() => finish(new Error('Approved recording could not start')));
        });
        return { range: range.status, decoded: true, seek: true };
      } finally { audio.pause(); audio.removeAttribute('src'); audio.load(); }
    }, sample);
    console.log(JSON.stringify({ ok: true, origin: base, source: sample.source, ...result }));
  } finally { await browser.close(); }
}

export async function verifyMedia(origin, sample, env = process.env) {
  try {
    await checkMedia(origin, sample, env);
  } catch (error) {
    if (env.SONIC_ALERT_WEBHOOK_URL) {
      try {
        const { createJiti } = await import('jiti');
        const { triggerSonicAlert } = await createJiti(import.meta.url).import('../functions/_lib/sonic/observability.ts');
        const delivery = await triggerSonicAlert(env, {
          code: 'RELEASE_MEDIA_SMOKE_FAILED', severity: 'critical', summary: 'Release media playback verification failed',
        });
        if (!delivery.sent) console.error('Media smoke alert delivery failed:', delivery.reason);
      } catch { console.error('Media smoke alert could not be delivered'); }
    }
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  Promise.resolve().then(() => verifyMedia(process.argv[2] || process.env.SONIC_DEPLOY_VERIFY_URL, mediaSample())).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
