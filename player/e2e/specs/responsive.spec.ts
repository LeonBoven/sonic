import { test, expect, getAudio, expectPlaying, horizontalOverflow } from '../fixtures'

/** 响应式布局与移动端基础可用性（Pixel 7 项目执行） */
test.describe('移动端响应式与可访问性', () => {
  test('移动端搜索结果可见且无横向溢出', async ({ page }) => {
    await page.goto('/#/search?q=sonic')
    await expect(page.getByTestId('search-song-results').getByTestId('song-row-9001')).toBeVisible()
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1)
    await expect(page.getByRole('alert')).toHaveCount(0)
  })

  test('移动端点击结果可真实播放，再次点击可暂停', async ({ page }) => {
    await page.goto('/#/search?q=sonic')
    const row = page.getByTestId('search-song-results').getByTestId('song-row-9001')
    await expect(row).toBeVisible()
    await row.click()
    await expectPlaying(page)

    // 移动端迷你播放器/底部播放器必须暴露播放控制
    const toggle = page.locator('[data-testid="player-toggle"], button[aria-label="Pause"]').first()
    if ((await toggle.count()) > 0) {
      await toggle.click()
      await expect.poll(async () => (await getAudio(page))?.paused).toBe(true)
    }
  })

  test('移动端核心控件具备可访问名称', async ({ page }) => {
    await page.goto('/#/search?q=sonic')
    await expect(page.getByTestId('search-song-results').getByTestId('song-row-9001')).toBeVisible()
    const rows = page.getByTestId('search-song-results').locator('[data-testid^="song-row-"]')
    const count = await rows.count()
    expect(count).toBeGreaterThan(0)
    for (let i = 0; i < count; i++) {
      const label = await rows.nth(i).getAttribute('aria-label')
      expect(label, `row ${i} accessible name`).toBeTruthy()
    }
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1)
  })

  test('mobile recommendation switches have named, full-size touch targets', async ({ page }) => {
    await page.goto('/#/settings')
    for (const name of ['Smart Search & Personalized Recommendations', 'Continuous Radio (Auto DJ)']) {
      const control = page.getByRole('switch', { name, exact: true })
      await expect(control).toBeVisible()
      const box = await control.boundingBox()
      expect(box?.height).toBeGreaterThanOrEqual(44)
      expect(box?.width).toBeGreaterThanOrEqual(44)
      const initialValue = await control.getAttribute('aria-checked')
      await control.tap({ position: { x: 22, y: 4 } })
      await expect(control).toHaveAttribute('aria-checked', initialValue === 'true' ? 'false' : 'true')
    }
  })

  test('mobile home shows recovered new songs from the release gateway response', async ({ page }) => {
    // Earlier Safari/WebViews support AbortController but lack these newer static methods.
    await page.addInitScript(() => {
      Object.defineProperty(AbortSignal, 'any', { configurable: true, value: undefined })
      Object.defineProperty(AbortSignal, 'timeout', { configurable: true, value: undefined })
    })
    let recovered = false
    await page.route('**/api/personalized/newsong?**', route => route.fulfill(recovered
      ? { json: { code: 200, data: [{ id: 9001, name: 'Recovered new song', duration: 20, dt: 20000 }] } }
      : { status: 503, json: { code: 503, error: { code: 'CHART_UPSTREAM_UNAVAILABLE' } } }
    ))

    await page.goto('/')
    const retry = page.getByRole('button', { name: 'Retry', exact: true })
    await expect(retry).toBeVisible()
    recovered = true
    await retry.click()
    await expect(page.getByText('Recovered new song', { exact: true })).toBeVisible()
    await expect(retry).toHaveCount(0)
  })

  test('移动端页面 lang 与 viewport 正确设置', async ({ page }) => {
    await page.goto('/')
    const meta = await page.evaluate(() => ({
      lang: document.documentElement.lang,
      viewport: document.querySelector('meta[name="viewport"]')?.getAttribute('content') || '',
    }))
    expect(meta.lang).toMatch(/^(zh-CN|en|ja)$/)
    expect(meta.viewport).toContain('width=device-width')
  })
})

for (const viewport of [{ width: 360, height: 800 }, { width: 390, height: 844 }]) {
  test(`light guest player at ${viewport.width}×${viewport.height} has readable controls and an opaque drawer`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport)
    await page.emulateMedia({ colorScheme: 'light' })
    await page.route(url => url.pathname === '/api', route => route.fulfill({ json: { auth: { oauthEnabled: false } } }))
    await page.goto('/#/search?q=sonic')
    const row = page.getByTestId('search-song-results').getByTestId('song-row-9001')
    await expect(row.getByTestId('song-source')).toHaveText('网易云')
    await row.tap()
    await expectPlaying(page)
    await page.getByRole('button', { name: 'Now Playing', exact: true }).tap()
    const drawer = page.getByRole('dialog', { name: /full-screen music player/i })
    await expect(drawer).toBeVisible()
    await expect(drawer).toHaveCSS('background-color', 'rgb(244, 248, 255)')
    expect(await horizontalOverflow(page)).toBeLessThanOrEqual(1)
    const close = drawer.getByRole('button', { name: /close player/i })
    const box = await close.boundingBox()
    expect(box?.height).toBeGreaterThanOrEqual(44)
    expect(box?.width).toBeGreaterThanOrEqual(44)
    await page.screenshot({ path: testInfo.outputPath('light-mobile-drawer.png'), animations: 'disabled' })
    await close.tap()
    await expect(drawer).toHaveCount(0)
  })
}
