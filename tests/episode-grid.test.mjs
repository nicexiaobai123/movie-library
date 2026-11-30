// Renders multiple seasons and many episodes to verify the compact grid layout.
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { runtimeFixture, sample } from './helpers/runtime.mjs'

test('episode grid stays compact with multiple seasons and many episodes', { timeout: 180_000 }, async (t) => {
  await mkdir('.test-artifacts', { recursive: true })
  const fixture = await runtimeFixture(t, { interval: 0, stable: 100 })
  const browser = await chromium.launch({ channel: 'msedge' })
  const report = []
  try {
    await fixture.login()
    const context = await browser.newContext({ viewport: { width: 1440, height: 950 }, locale: 'zh-CN' })
    const page = await context.newPage()
    await page.goto(`${fixture.base}/admin/login`, { waitUntil: 'networkidle' })
    await page.locator('[data-test="admin-login-username"]').fill(fixture.username)
    await page.locator('[data-test="admin-login-password"]').fill(fixture.password)
    await Promise.all([
      page.waitForURL(`${fixture.base}/admin`),
      page.locator('[data-test="admin-login-submit"]').click(),
    ])
    await page.locator('[data-test="admin-tab-ingest"]').click()

    // Two seasons, ten episodes: enough to exercise the grid.
    const bytes = await import('node:fs/promises').then(fs => fs.readFile(sample))
    const names = []
    for (const season of [1, 2]) {
      for (let episode = 1; episode <= 5; episode++) {
        names.push({ name: `潮声来处 S0${season}E0${episode}.mp4`, mimeType: 'video/mp4', buffer: bytes })
      }
    }
    await page.locator('[data-test="admin-video-file"]').setInputFiles(names)
    await page.locator('[data-test="admin-upload-submit"]').click()
    await page.waitForFunction(() => document.querySelectorAll('[data-test="admin-upload-results"] li').length >= 10, null, { timeout: 180_000 })
    report.push('uploaded 10 episodes across 2 seasons')

    const library = (await (await fetch(`${fixture.base}/api/library`)).json()).items
    const series = library.find(item => item.kind === 'series')
    report.push(`series: ${series?.title} (${library.length} titles)`)

    assert.ok(series, 'the uploaded episodes form a series')
    const detail = await (await fetch(`${fixture.base}/api/library/${series.id}`)).json()
    const seasons = new Set(detail.episodes.map(e => e.season))
    report.push(`episodes: ${detail.episodes.length}, seasons: ${seasons.size}`)
    assert.equal(detail.episodes.length, 10)
    assert.deepEqual([...seasons].sort(), [1, 2])

    await page.goto(`${fixture.base}/movie/${series.id}`, { waitUntil: 'networkidle' })
    await page.waitForTimeout(600)
    const metrics = await page.evaluate(() => {
      const grid = document.querySelector('.episode-grid')
      const tiles = [...document.querySelectorAll('.episode-tile')]
      const columns = grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').length : 0
      const rows = new Set(tiles.map(tile => Math.round(tile.getBoundingClientRect().top))).size
      const clipped = tiles.filter(tile => {
        const label = tile.querySelector('.tile-label')
        return label ? label.scrollWidth > label.clientWidth + 1 : false
      }).length
      const buttons = document.querySelectorAll('.episode-action').length
      return { columns, rows, tiles: tiles.length, clipped, buttons, height: grid ? Math.round(grid.getBoundingClientRect().height) : 0 }
    })
    report.push(`grid: ${metrics.columns} columns x ${metrics.rows} rows, ${metrics.tiles} tiles, ${metrics.height}px tall`)
    report.push(`clipped labels: ${metrics.clipped}, per-episode buttons: ${metrics.buttons}`)
    // The grid must flow horizontally, never clip a label, and stay button-free.
    assert.ok(metrics.columns >= 4, `expected a horizontal grid, got ${metrics.columns} column(s)`)
    assert.ok(metrics.rows <= 2, `10 episodes should fit in at most 2 rows, got ${metrics.rows}`)
    assert.equal(metrics.tiles, 10)
    assert.equal(metrics.clipped, 0, 'episode labels must not be truncated')
    assert.equal(metrics.buttons, 0, 'episodes must not repeat play/download buttons')
    await page.screenshot({ path: '.test-artifacts/episodes-desktop.png', fullPage: false })

    await page.setViewportSize({ width: 390, height: 844 })
    await page.waitForTimeout(500)
    const mobile = await page.evaluate(() => {
      const grid = document.querySelector('.episode-grid')
      return {
        columns: grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').length : 0,
        overflow: document.documentElement.scrollWidth - innerWidth,
      }
    })
    report.push(`mobile: ${mobile.columns} columns, page overflow ${mobile.overflow}px`)
    assert.ok(mobile.columns >= 2, `phones should still show a horizontal grid, got ${mobile.columns}`)
    assert.ok(mobile.overflow <= 1, `no horizontal overflow on phones, got ${mobile.overflow}px`)
    await page.screenshot({ path: '.test-artifacts/episodes-mobile.png', fullPage: false })
    await context.close()
  } finally {
    console.log(report.join('\n'))
    await browser.close()
  }
})
