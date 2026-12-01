import type { Page } from '@playwright/test'
import { test, expect, expectPlaying, getAudio } from '../fixtures'

async function playerState(page: Page) {
  return page.evaluate(() => {
    const root = document.querySelector('#app') as HTMLElement & { __vue_app__: any }
    const { isLoading, _isWaiting, isPlaying } = root.__vue_app__.config.globalProperties.$pinia._s.get('audio').audio
    const audio = document.querySelector<HTMLAudioElement>('#audioPlayer')!
    return { isLoading, isWaiting: Boolean(_isWaiting), isPlaying, paused: audio.paused, src: audio.getAttribute('src') }
  })
}

test('anonymous mode hides account entry points and skips session verification', async ({ page }, testInfo) => {
  let apiCalls = 0
  let userCalls = 0
  await page.route(url => url.pathname === '/api', route => {
    apiCalls++
    return route.fulfill({ json: { auth: { oauthEnabled: false } } })
  })
  await page.route('**/api/auth/user', route => {
    userCalls++
    return route.fulfill({ status: 401 })
  })
  await page.goto('/')
  await expect(page.getByTestId('sidebar-guest')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Account menu' })).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath('anonymous-home.png'), animations: 'disabled' })
  await page.goto('/#/settings')
  await expect(page.getByRole('heading', { name: /settings/i }).first()).toBeVisible()
  await expect(page.getByTestId('settings-account')).toHaveCount(0)
  await page.evaluate(() => {
    window.dispatchEvent(new Event('focus'))
    window.dispatchEvent(new Event('online'))
  })
  expect(apiCalls).toBe(1)
  expect(userCalls).toBe(0)
})

test('OAuth-enabled startup coalesces verification and has a readable light account popover', async ({ page }, testInfo) => {
  const unblock = Promise.withResolvers<void>()
  let userCalls = 0
  await page.emulateMedia({ colorScheme: 'light' })
  await page.route('**/api/auth/user', async route => {
    userCalls++
    await unblock.promise
    return route.fulfill({ json: { ok: false } })
  })
  await page.goto('/')
  try {
    await expect.poll(() => userCalls).toBe(1)
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'))
      window.dispatchEvent(new Event('online'))
    })
  } finally {
    unblock.resolve()
  }
  const account = page.getByRole('button', { name: 'Account menu' })
  await account.click()
  const menuLabel = page.getByRole('heading', { name: /sign in/i })
  await expect(menuLabel).toBeVisible()
  const menu = menuLabel.locator('../..')
  await expect(menu).toHaveCSS('opacity', '1')
  await expect(menu).toHaveCSS('background-color', 'rgb(244, 248, 255)')
  expect(userCalls).toBe(1)
  await page.screenshot({ path: testInfo.outputPath('light-account-popover.png'), animations: 'disabled' })
})

for (const proxyStatus of [206, 503, 429]) {
  test(`public CDN 503 recovers through one same-provider proxy attempt (${proxyStatus})`, async ({ page, baseURL }) => {
    const cdn = 'https://cdn.sonic.test/firetest.wav'
    let directRequests = 0
    const calls: { method: string; mode: string | null; resource: string }[] = []
    if (proxyStatus === 429) {
      await page.route('**/api/sonic/search/smart?**', route => route.fulfill({ json: { data: { tracks: [{
        id: '9001', platformId: '9001', platform: 'netease', title: 'Throttled track', artist: 'Fixture',
        streamUrl: '/api/music/stream?id=9001&source=netease', duration: 20,
        sources: [{ platform: 'netease', platformId: '9001' }, { platform: 'qq', platformId: 'alternate' }],
      }], total: 1 } } }))
    }
    await page.route(cdn, route => {
      directRequests++
      return route.fulfill({ status: 503, headers: { 'Access-Control-Allow-Origin': '*' } })
    })
    await page.route('**/api/music/stream?**', async route => {
      const request = route.request()
      const params = new URL(request.url()).searchParams
      expect(params.get('id')).toBe('9001')
      expect(params.get('source') ?? 'netease').toBe('netease')
      calls.push({ method: request.method(), mode: params.get('mode'), resource: request.resourceType() })
      if (request.method() === 'HEAD') {
        return route.fulfill({ status: 200, headers: { 'X-Sonic-Playback-Url': cdn } })
      }
      if (proxyStatus !== 206) return route.fulfill({ status: proxyStatus, headers: { 'Retry-After': '2' } })
      const wav = await route.fetch({ url: new URL('/api/music/stream?id=9001', baseURL).href })
      expect(wav.status()).toBe(206)
      await route.fulfill({ response: wav })
    })
    await page.goto('/#/search?q=sonic')
    await page.getByTestId('song-row-9001').click()
    if (proxyStatus === 206) {
      await expectPlaying(page)
      expect((await getAudio(page))?.src).toContain('mode=proxy')
      await expect(page.getByRole('alert')).toHaveCount(0)
    } else {
      await expect(page.getByRole('alert').last()).toContainText(proxyStatus === 429 ? /rate limited/i : /music service is degraded/i)
      await expect(page.getByRole('alert').last()).not.toContainText(/copyright/i)
      await expect.poll(() => playerState(page)).toMatchObject({ isLoading: false, isWaiting: false, paused: true, src: null })
      expect(calls.filter(call => call.resource !== 'media' && call.method === 'GET')).toHaveLength(1)
    }
    expect(directRequests).toBe(1)
    expect(calls.filter(call => call.method === 'HEAD')).toEqual([
      { method: 'HEAD', mode: 'playback', resource: 'fetch' },
    ])
    expect(calls.filter(call => call.resource === 'media')).toEqual([
      { method: 'GET', mode: 'proxy', resource: 'media' },
    ])
  })
}

test('switching to a slow 404 stops live audio before the next HEAD resolves', async ({ page }) => {
  const release = Promise.withResolvers<void>()
  const requestStarted = Promise.withResolvers<void>()
  await page.route('**/api/music/stream?**', async route => {
    if (new URL(route.request().url()).searchParams.get('id') !== '9002') return route.fallback()
    requestStarted.resolve()
    await release.promise
    await route.fulfill({ status: 404 })
  })
  await page.goto('/#/search?q=sonic')
  await page.getByTestId('song-row-9001').click()
  await expectPlaying(page)
  await page.getByTestId('song-row-9002').click()
  try {
    await requestStarted.promise
    expect(await playerState(page)).toMatchObject({ paused: true, isPlaying: false, src: null })
  } finally {
    release.resolve()
  }
  await expect(page.getByRole('alert').last()).toContainText(/audio source is unavailable/i)
  await expect.poll(() => playerState(page)).toMatchObject({ isLoading: false, isWaiting: false, paused: true, src: null })
})

test('eight rapid Next actions settle after the final 404 even when earlier responses arrive late', async ({ page }) => {
  const release = Promise.withResolvers<void>()
  const ids = Array.from({ length: 9 }, (_, index) => String(9500 + index))
  const earlyRequests = new Set<string>()
  const tracks = ids.map((id, index) => ({
    id, platform: 'qq', platformId: id, title: `Race track ${index + 1}`, artist: 'Fixture',
    streamUrl: `/api/music/stream?id=${id}&source=qq`, duration: 20,
  }))
  await page.route('**/api/sonic/search/smart?**', route => route.fulfill({ json: { data: { tracks, total: tracks.length, totalKnown: true } } }))
  await page.route('**/api/music/stream?**', async route => {
    const id = new URL(route.request().url()).searchParams.get('id')!
    if (id !== ids.at(-1)) {
      earlyRequests.add(id)
      await release.promise
    }
    await route.fulfill({ status: 404 }).catch(() => {})
  })
  await page.goto('/#/search?q=race')
  try {
    await page.getByRole('button', { name: /play all/i }).first().click()
    await expect.poll(() => earlyRequests.has(ids[0])).toBe(true)
    for (let index = 1; index <= 8; index++) {
      await page.getByTestId('player-next').click()
      if (index < 8) await expect.poll(() => earlyRequests.has(ids[index])).toBe(true)
    }
    await expect(page.getByTestId('now-playing-title')).toHaveText('Race track 9')
    await expect(page.getByRole('alert').last()).toContainText(/audio source is unavailable/i)
  } finally {
    release.resolve()
  }
  // Drain queued native events from the discarded resource.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  expect(await playerState(page)).toMatchObject({ isLoading: false, isWaiting: false, isPlaying: false, paused: true, src: null })
  await expect(page.locator('audio')).toHaveCount(1)
})

test('QQ artwork stays direct for display and uses one readable proxy image for Canvas', async ({ page }) => {
  const cdn = 'https://y.gtimg.cn/music/photo_new/firetest.png'
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN0sAAAAASUVORK5CYII=', 'base64')
  let directRequests = 0
  const coverErrors: string[] = []
  page.on('console', message => {
    if (message.type() === 'error' && message.text().includes(cdn)) coverErrors.push(message.text())
  })
  let paletteRequests = 0
  await page.route('**/api/sonic/search/smart?**', route => route.fulfill({ json: { data: { tracks: [{
    id: '9001', platformId: '9001', platform: 'qq', title: 'Cover track', artist: 'Fixture',
    cover: cdn, streamUrl: '/api/music/stream?id=9001&source=qq', duration: 20,
  }], total: 1 } } }))
  await page.route(cdn, route => {
    directRequests++
    return route.fulfill({ contentType: 'image/png', body: pixel })
  })
  await page.route('**/api/music/cover?**', route => {
    if (new URL(route.request().url()).searchParams.get('url') !== cdn) return route.fallback()
    paletteRequests++
    return route.fulfill({ contentType: 'image/png', body: pixel })
  })
  await page.goto('/#/search?q=cover')
  const row = page.getByTestId('song-row-9001')
  await expect(row.getByTestId('song-source')).toHaveText('QQ')
  await row.click()
  await expectPlaying(page)
  await page.locator('#footer-cover').click()
  await expect(page.getByRole('dialog', { name: /full-screen music player/i })).toBeVisible()
  await expect.poll(() => paletteRequests).toBe(1)
  expect(directRequests).toBeGreaterThan(0)
  expect(await row.locator('img').first().getAttribute('crossorigin')).toBeNull()
  expect(coverErrors).toEqual([])
})

test('light desktop drawer keeps the no-lyrics state readable', async ({ page }, testInfo) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/#/playlist/123')
  await page.getByTestId('song-row-9201').getByRole('heading').click()
  await expectPlaying(page)
  await page.locator('#footer-cover').click()
  const drawer = page.getByRole('dialog', { name: /full-screen music player/i })
  await expect(drawer).toHaveCSS('background-color', 'rgb(244, 248, 255)')
  const lyrics = drawer.getByTestId('lyrics-container')
  await expect(lyrics).toContainText(/no lyrics/i)
  await expect(lyrics).toHaveCSS('background-color', 'rgba(244, 248, 255, 0.68)')
  await page.screenshot({ path: testInfo.outputPath('light-desktop-drawer.png'), animations: 'disabled' })
})
