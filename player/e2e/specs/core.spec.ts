import { test, expect, getAudio, expectPlaying, expectPaused, horizontalOverflow } from '../fixtures'

/**
 * 核心播放路径 E2E（SONIC-P1-01 浏览器层）。
 * 数据来自 e2e/mock-server.mjs 的确定性夹具；音频为本地生成的 20s WAV。
 */
test.describe('核心播放路径', () => {
  test('首页加载：布局、搜索入口与播放器控制可见，无横向溢出', async ({ page }) => {
    await page.goto('/')
    await expect(page.getByTestId('nav-search-input')).toBeVisible()
    await expect(page.locator('#footer-song-info')).toBeVisible()
    await expect(page.getByTestId('player-toggle')).toBeVisible()
    await expect(page.getByTestId('player-next')).toBeVisible()
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1)
  })

  test('搜索 → 播放 → 暂停 → 恢复', async ({ page }) => {
    await page.goto('/#/search?q=sonic')
    const row = page.getByTestId('song-row-9001')
    await expect(row).toBeVisible()
    await row.click()

    await expect(page.getByTestId('now-playing-title')).toHaveText('Test Song One')
    await expectPlaying(page)

    const playingAt = (await getAudio(page))!.currentTime
    await page.getByTestId('player-toggle').click()
    await expectPaused(page)

    const pausedAt = (await getAudio(page))!.currentTime
    await page.waitForTimeout(500)
    const pausedLater = (await getAudio(page))!.currentTime
    expect(Math.abs(pausedLater - pausedAt)).toBeLessThan(0.15)
    expect(pausedAt).toBeGreaterThanOrEqual(playingAt)

    await page.getByTestId('player-toggle').click()
    await expectPlaying(page)
    await expect
      .poll(async () => (await getAudio(page))!.currentTime, { timeout: 10_000 })
      .toBeGreaterThan(pausedLater + 0.3)
  })

  test('切歌与快速连点下一首：最终只播放最后一次选择', async ({ page }) => {
    await page.goto('/#/search?q=sonic')
    await page.getByTestId('song-row-9001').click()
    await expectPlaying(page)

    await page.getByTestId('player-next').click()
    await expect(page.getByTestId('now-playing-title')).toHaveText('Test Song Two')

    // 连续两次“下一首”，第二次点击不得被旧请求覆盖
    await page.getByTestId('player-next').click()
    await page.getByTestId('player-next').click()
    await expect(page.getByTestId('now-playing-title')).toHaveText('Test Song Four')
    await expect.poll(async () => (await getAudio(page))?.src ?? '').toContain('id=9004')
    await expectPlaying(page)
  })

  test('Seek：点击进度条 50% 后真实音频时间跳转并继续播放', async ({ page }) => {
    await page.goto('/#/search?q=sonic')
    await page.getByTestId('song-row-9001').click()
    await expectPlaying(page)

    const progress = page.getByTestId('player-progress')
    await expect(progress).toBeVisible()
    await expect
      .poll(async () => {
        const a = await getAudio(page)
        return a?.duration ?? 0
      }, { timeout: 15_000 })
      .toBeGreaterThan(10)

    const box = await progress.boundingBox()
    expect(box).not.toBeNull()
    await page.mouse.click(box!.x + box!.width * 0.5, box!.y + box!.height / 2)

    await expect.poll(async () => (await getAudio(page))!.currentTime, { timeout: 10_000 }).toBeGreaterThan(7)
    await expect.poll(async () => (await getAudio(page))!.currentTime, { timeout: 10_000 }).toBeLessThan(15)
    await expectPlaying(page)
    await expect(progress).toHaveAttribute('aria-valuenow', /\d+/)
  })

  test('歌词：随当前歌曲加载并高亮推进，切歌后歌词同步切换', async ({ page }) => {
    await page.goto('/#/search?q=sonic')
    await page.getByTestId('song-row-9001').click()
    await expectPlaying(page)

    await page.locator('#footer-cover').click()
    const lyrics = page.getByTestId('lyrics-container')
    await expect(lyrics).toBeVisible()
    await expect(lyrics).toContainText('Test Song One line')
    expect(await lyrics.locator('.lyric-line').count()).toBeGreaterThanOrEqual(3)
    await expect(lyrics.locator('.lyric-line.current')).toHaveCount(1)

    // 切歌后歌词必须切换为目标歌曲，而不是保留旧歌歌词（播放器弹层为模态，使用其内部按钮）
    const dialog = page.getByRole('dialog', { name: /full-screen music player/i })
    await dialog.getByRole('button', { name: 'Next track' }).click()
    await expect(page.getByTestId('now-playing-title')).toHaveText('Test Song Two')
    await expect(lyrics).toContainText('Test Song Two line')
    await expect(lyrics).not.toContainText('Test Song One line')
  })

  test('收藏：喜欢后进入收藏页可见，刷新后保持', async ({ page }) => {
    await page.goto('/#/search?q=sonic')
    const row = page.getByTestId('song-row-9001')
    await expect(row).toBeVisible()
    await row.hover()
    await row.getByRole('button', { name: 'Like', exact: true }).click()

    await page.goto('/#/likes')
    await expect(page.getByText('Test Song One', { exact: true })).toBeVisible()
    await page.reload()
    await expect(page.getByText('Test Song One', { exact: true })).toBeVisible()
  })

  test('播放历史：播过的歌曲进入最近播放并刷新后保持', async ({ page }) => {
    await page.goto('/#/search?q=sonic')
    await page.getByTestId('song-row-9001').click()
    await expectPlaying(page)

    await page.goto('/#/recent')
    await expect(page.getByTestId('song-row-9001')).toBeVisible()

    await page.reload()
    await expect(page.getByTestId('song-row-9001')).toBeVisible()
  })

  test('歌词降级：纯音乐与无歌词返回明确提示而不是崩溃', async ({ page }) => {
    await page.goto('/#/playlist/123')
    await expect(page.getByTestId('song-row-9200')).toBeVisible()

    await page.getByTestId('song-row-9200').getByRole('heading').click()
    await page.locator('#footer-cover').click()
    const lyrics = page.getByTestId('lyrics-container')
    await expect(lyrics).toBeVisible()
    await expect(lyrics).toContainText(/instrumental/i)

    const dialog = page.getByRole('dialog', { name: /full-screen music player/i })
    await dialog.getByRole('button', { name: 'Next track' }).click()
    await expect(page.getByTestId('now-playing-title')).toHaveText('No Lyric Track')
    await expect(lyrics).toContainText(/no lyrics/i)
  })
})

test('public playback uses one gateway HEAD and resumes directly from the CDN', async ({ page, baseURL }) => {
  const cdn = 'https://cdn.sonic.test/preview.wav'
  const gatewayCalls: string[] = []
  await page.route('**/api/music/stream?**', async route => {
    gatewayCalls.push(route.request().method())
    expect(new URL(route.request().url()).searchParams.get('mode')).toBe('playback')
    await route.fulfill({ status: 200, headers: { 'X-Sonic-Playback-Url': cdn } })
  })
  await page.route(cdn, async route => {
    const media = await route.fetch({ url: new URL('/api/music/stream?id=9001', baseURL).href })
    await route.fulfill({ response: media, headers: { ...media.headers(), 'Access-Control-Allow-Origin': '*' } })
  })

  await page.goto('/#/search?q=sonic')
  await page.getByTestId('song-row-9001').click()
  await expectPlaying(page)
  await expect.poll(async () => (await getAudio(page))?.src).toBe(cdn)
  await page.getByTestId('player-toggle').click()
  await expectPaused(page)
  await page.getByTestId('player-toggle').click()
  await expectPlaying(page)
  expect(gatewayCalls).toEqual(['HEAD'])
})

test('home shows ready sections while another source is slow, with local artwork fallback', async ({ page }) => {
  const pending = Promise.withResolvers<void>()
  const respond = Promise.withResolvers<void>()
  const cover = 'https://covers.sonic.test/unavailable.webp'
  let proxyRequests = 0
  await page.route('**/api/top/song?**', async route => {
    pending.resolve()
    await respond.promise
    await route.fulfill({ status: 503, json: { error: { code: 'CHART_UPSTREAM_UNAVAILABLE' } } })
  })
  await page.route('**/api/top/artists?**', route => route.fulfill({
    json: { code: 200, artists: [{ id: 42, name: 'Ready artist', picUrl: cover }] },
  }))
  const coverRequested = page.waitForRequest(cover)
  await page.route(cover, route => route.abort('failed'))
  await page.route('**/api/music/cover?**', route => {
    if (new URL(route.request().url()).searchParams.get('url') === cover) proxyRequests += 1
    return route.continue()
  })
  try {
    await page.goto('/')
    await pending.promise
    await expect(page.getByText('Ready artist', { exact: true })).toBeVisible()
    await coverRequested
    await expect(page.locator(`img[src="${cover}"]`)).toHaveCount(0)
  } finally {
    respond.resolve()
  }
  await expect(page.getByText('Some home content is temporarily unavailable.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Retry', exact: true })).toBeVisible()
  expect(proxyRequests).toBe(0)
})
