// Search results must paginate rather than silently truncate at 24.
import assert from 'node:assert/strict'
import { copyFile } from 'node:fs/promises'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { runtimeFixture, sample, waitFor } from './helpers/runtime.mjs'

test('search pages through every result and resets when the query changes', { timeout: 240_000 }, async (t) => {
  const fx = await runtimeFixture(t, { interval: 0, stable: 100 })
  const report = []
  // Thirty films sharing a word so one search spans two pages.
  const names = Array.from({ length: 30 }, (_, i) => `分页测试${String(i + 1).padStart(2, '0')} (2020).mp4`)
  for (const name of names) await copyFile(sample, `${fx.media}/${name}`)

  const browser = await chromium.launch({ channel: 'msedge' })
  try {
    await fx.login()
    await fx.scan()
    await waitFor(async () => {
      const items = (await (await fetch(`${fx.base}/api/library`)).json()).items
      return items.length >= names.length ? items : false
    }, 'indexed films did not appear', 30_000)

    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' })
    // Search paging: the summary counts every hit, and the pager reaches the last one.
    await page.goto(`${fx.base}/search?q=${encodeURIComponent('分页测试')}`, { waitUntil: 'networkidle' })
    await page.locator('.search-grid .card').first().waitFor()
    const firstCount = await page.locator('.search-grid .card').count()
    const summary = await page.locator('.search-summary').innerText()
    report.push(`page 1 cards: ${firstCount}, summary: ${summary.trim()}`)
    assert.equal(firstCount, 24, 'first page shows a full page')
    assert.match(summary, /30 个结果/)

    const pager = page.locator('[data-test="search-pager"]')
    await pager.waitFor()
    await page.locator('[data-test="search-next"]').click()
    await page.waitForURL(url => url.searchParams.get('page') === '2')
    await page.waitForFunction(() => document.querySelectorAll('.search-grid .card').length === 6, null, { timeout: 15_000 })
    const secondCount = await page.locator('.search-grid .card').count()
    report.push(`page 2 cards: ${secondCount}`)
    assert.equal(secondCount, 6, 'the remaining six results are on page 2')
    assert.equal(await page.locator('[data-test="search-next"]').isDisabled(), true)

    // Typing a new keyword must fall back to page 1.
    await page.locator('[data-test="search-input"]').fill('分页测试1')
    await page.waitForURL(url => !url.searchParams.has('page'), { timeout: 10_000 })
    report.push('new keyword resets to page 1')
    await page.screenshot({ path: '.test-artifacts/search-paged.png', fullPage: false })
  } finally {
    console.log(report.join('\n'))
    await browser.close()
  }
})
