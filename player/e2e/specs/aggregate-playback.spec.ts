import { test, expect, getAudio } from '../fixtures'

const title = '在你的身边 (伴奏)'
const artist = '盛哲'
const primary = { platform: 'kugou', platformId: '9F73B710E90D7E9B156A738B9F100058' }
// A second mapping for this test recording, distinct from the real vocal edition.
const alternate = { platform: 'kugou', platformId: 'fixture-instrumental-alternate' }

for (const scenario of ['single', 'stalled primary', 'stalled proxy', 'HEAD unsupported', 'temporary outage'] as const) {
  test(`instrumental search row plays and seeks with ${scenario}`, async ({ page }, testInfo) => {
    const multi = scenario.startsWith('stalled')
    const first = multi ? primary : alternate
    const track = {
      id: first.platformId, platformId: first.platformId, platform: multi ? 'sonic' : first.platform,
      title, artist, duration: 262, sources: multi ? [primary, alternate] : [],
    }
    const requests: string[] = []
    let preflights = 0
    await page.route(/\/api\/sonic\/search\/(smart|nexus)\?/, route =>
      route.fulfill({ json: { data: { tracks: [track], total: 1, totalKnown: true } } }))
    await page.route('https://cdn.sonic.test/stalled-primary.wav', route => route.abort())
    await page.route('**/api/music/stream?**', async route => {
      const request = route.request()
      const params = new URL(request.url()).searchParams
      const id = params.get('id')
      if (params.get('source') !== 'kugou' || ![primary.platformId, alternate.platformId].includes(id || '')) {
        return route.fulfill({ status: 404 })
      }
      if (request.method() === 'HEAD') {
        preflights++
        if (scenario === 'temporary outage' && preflights === 1) return route.fulfill({ status: 503 })
        if (scenario === 'HEAD unsupported') return route.fulfill({ status: 405 })
        const headers = id === primary.platformId && scenario === 'stalled proxy'
          ? { 'X-Sonic-Playback-Url': 'https://cdn.sonic.test/stalled-primary.wav' } : {}
        return route.fulfill({ status: 200, headers })
      }
      if (scenario === 'temporary outage' && preflights === 1) return route.fulfill({ status: 503 })
      if (request.resourceType() === 'media') requests.push(id!)
      if (id === primary.platformId) {
        if (request.resourceType() !== 'media') return route.fulfill({ status: 206 })
        // The mock server accepts the connection and never sends audio bytes.
        return route.continue({ url: new URL('/api/music/stream?id=9306', request.url()).href })
      }
      return route.continue()
    })
    await page.goto('/#/search?q=' + encodeURIComponent(title))
    await page.getByTestId('song-row-' + first.platformId).click()
    await expect.poll(async () => (await getAudio(page))?.currentTime || 0, { timeout: 25000 }).toBeGreaterThan(0.4)
    await page.locator('#audioPlayer').evaluate((audio: HTMLAudioElement) => { audio.currentTime = 6 })
    await expect.poll(async () => (await getAudio(page))?.currentTime || 0).toBeGreaterThan(6.3)
    if (scenario === 'temporary outage') expect(preflights).toBe(2)
    expect(requests).toContain(alternate.platformId)
    expect(requests.filter(id => id === primary.platformId)).toHaveLength(multi ? 1 : 0)
    await testInfo.attach('playing-instrumental', { body: await page.screenshot(), contentType: 'image/png' })
  })
}

test('QQ starts its ranged media request before optional metadata', async ({ page }) => {
  const track = { ...primary, platform: 'qq', title, artist, duration: 262 }
  const events: string[] = []
  await page.route(/\/api\/sonic\/search\/(smart|nexus)\?/, route =>
    route.fulfill({ json: { data: { tracks: [track], total: 1, totalKnown: true } } }))
  await page.route('**/api/music/stream?**', route => {
    events.push(route.request().method())
    return route.continue()
  })
  await page.goto('/#/search?q=' + encodeURIComponent(title))
  await page.getByTestId('song-row-' + track.platformId).click()
  await expect.poll(async () => (await getAudio(page))?.currentTime || 0).toBeGreaterThan(0.4)
  expect(events[0]).toBe('GET')
  await expect.poll(() => events.includes('HEAD')).toBe(true)
})
