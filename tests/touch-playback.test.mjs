import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { runtimeFixture } from './helpers/runtime.mjs'

const control = id => `[data-test="${id}"]`

function waitForTransport(page, visible) {
  return page.waitForFunction(expected => {
    const bar = document.querySelector('.watch-transport')
    if (!bar) return false
    const style = getComputedStyle(bar)
    const visible = style.display !== 'none' && style.visibility === 'visible' && Number(style.opacity) > 0.9
    const hidden = style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) < 0.1
    return expected ? visible : hidden
  }, visible, { timeout: 10_000 })
}

test('Edge touch: tap reveals controls, double tap seeks, swipe previews, and fullscreen keeps the custom player', { timeout: 240_000 }, async t => {
  await mkdir('.test-artifacts', { recursive: true })
  const fx = await runtimeFixture(t, { interval: 0, stable: 100 })
  const browser = await chromium.launch({ channel: 'msedge' })
  try {
    await fx.login()
    for (let i = 1; i <= 2; i++) await fx.stage(`触屏规则 第${i}集.mp4`)
    await fx.scan()
    const series = (await (await fx.request('/api/library?kind=series')).json()).items[0]
    const detail = await (await fx.request(`/api/library/${series.id}`)).json()
    const first = [...detail.episodes].sort((a, b) => a.episode - b.episode)[0]

    const phone = await browser.newContext({
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3, locale: 'zh-CN',
    })
    const page = await phone.newPage()
    await page.goto(`${fx.base}/watch/${series.id}?episode=${first.id}`, { waitUntil: 'networkidle' })
    const video = page.locator('video')
    await page.waitForFunction(() => document.querySelector('video')?.readyState >= 1, null, { timeout: 20_000 })
    const stage = page.locator('.watch-stage')
    const box = await stage.boundingBox()
    assert.ok(box, 'the stage is visible')
    const x = ratio => box.x + box.width * ratio
    const y = box.y + box.height * 0.45
    const play = stage.locator(control('player-play'))
    await play.tap()
    await page.waitForFunction(() => !document.querySelector('video').paused)
    await waitForTransport(page, false)

    // A lone tap on a side zone brings back the transport without pausing or seeking.
    const beforeSingle = await video.evaluate(node => node.currentTime)
    await page.touchscreen.tap(x(0.85), y)
    await waitForTransport(page, true)
    const afterSingle = await video.evaluate(node => ({ paused: node.paused, time: node.currentTime }))
    assert.equal(afterSingle.paused, false, 'a touch on the picture does not pause playback')
    assert.ok(Math.abs(afterSingle.time - beforeSingle) < 3, 'one tap on a side zone does not seek')
    assert.equal(await stage.locator('.watch-seek').filter({ hasText: '快进' }).count(), 0)

    await waitForTransport(page, false)
    const beforeDouble = await video.evaluate(node => node.currentTime)
    const bar = stage.locator('.watch-transport')
    await page.touchscreen.tap(x(0.85), y)
    assert.ok(await bar.evaluate(node => node.classList.contains('is-hidden')), 'the first tap of a possible double tap does not wake the bar')
    await page.touchscreen.tap(x(0.85), y)
    const forward = stage.locator('.watch-seek').filter({ hasText: /快进\s*5\s*秒/ })
    await forward.locator('svg').waitFor({ timeout: 5000 })
    assert.ok(await bar.evaluate(node => node.classList.contains('is-hidden')), 'double tap seeks without revealing the transport')
    const afterDouble = await video.evaluate(node => node.currentTime)
    assert.ok(afterDouble - beforeDouble >= 4.8 && afterDouble - beforeDouble <= 6.5,
      `double tap advances five seconds (${beforeDouble.toFixed(2)} -> ${afterDouble.toFixed(2)})`)

    // On touch, Next stays next to play in the left group underneath the track.
    const next = stage.locator(`.watch-transport-row ${control('episode-next')}`)
    const [nextBox, playBox, trackBox] = await Promise.all([
      next.boundingBox(), play.boundingBox(), stage.locator(control('player-track')).boundingBox(),
    ])
    assert.ok(nextBox && playBox && trackBox, 'transport controls are present')
    assert.ok(nextBox.x >= playBox.x + playBox.width - 1 && nextBox.x + nextBox.width <= x(0.5), 'Next sits after play in the left group')
    assert.ok(nextBox.y >= trackBox.y + trackBox.height - 1, 'Next is below the progress track')

    // Send a genuine horizontal touch gesture and keep the finger down while checking the preview.
    const cdp = await phone.newCDPSession(page)
    const startTime = await video.evaluate(node => node.currentTime)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x(0.25), y }] })
    for (const ratio of [0.35, 0.45, 0.55, 0.65, 0.75]) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x(ratio), y }] })
    }
    const preview = stage.locator(control('scrub-preview'))
    await preview.waitFor({ timeout: 5000 })
    assert.ok(await bar.evaluate(node => node.classList.contains('is-hidden')), 'swiping previews without revealing the transport')
    const previewBox = await preview.boundingBox()
    assert.ok(previewBox && previewBox.x < x(0.5) && previewBox.y >= box.y, 'the pending position appears inside the left half')
    assert.ok(previewBox.y + previewBox.height <= trackBox.y + 1, 'the preview clears the transport')
    assert.match((await preview.innerText()).replace(/\s+/g, ' '), /\+\d+ 秒/, 'the preview shows a forward delta')
    const duringSwipe = await video.evaluate(node => node.currentTime)
    assert.ok(Math.abs(duringSwipe - startTime) < 5, 'the seek is not committed while swiping')
    await page.screenshot({ path: '.test-artifacts/touch-swipe-preview.png' })

    const beforeRelease = await video.evaluate(node => node.currentTime)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await preview.waitFor({ state: 'hidden' })
    const afterSwipe = await video.evaluate(node => node.currentTime)
    assert.ok(afterSwipe - beforeRelease >= 8 && afterSwipe - beforeRelease <= 13, 'releasing the swipe commits its seek')
    assert.ok(await bar.evaluate(node => node.classList.contains('is-hidden')), 'releasing the swipe keeps the transport hidden')
    await cdp.detach()

    await page.touchscreen.tap(x(0.5), y)
    await waitForTransport(page, true)
    await play.tap()
    await page.waitForFunction(() => document.querySelector('video').paused)
    const mark = stage.locator(`.watch-paused-mark${control('paused-mark')}`)
    await mark.locator('svg').waitFor()
    const markBox = await mark.boundingBox()
    assert.ok(markBox && Math.abs(markBox.x + markBox.width / 2 - x(0.5)) < 20
      && Math.abs(markBox.y + markBox.height / 2 - (box.y + box.height / 2)) < 20, 'the touch play overlay is centred')
    await page.screenshot({ path: '.test-artifacts/touch-paused.png' })

    const fullscreen = stage.locator(`.watch-transport ${control('player-fullscreen')}`)
    await fullscreen.tap()
    await page.waitForFunction(() => document.fullscreenElement === document.querySelector('.watch-stage'))
    await waitForTransport(page, true)
    assert.ok(await mark.isVisible(), 'the paused overlay remains visible in fullscreen')
    await fullscreen.tap()
    await page.waitForFunction(() => document.fullscreenElement === null)
    await phone.close()
  } finally {
    await browser.close()
  }
})

// Real CDP touch events produce primary PointerEvents and exercise browser hit testing.
// For cancellation, dispatch on the original video with the actual pointerId: Chromium
// may otherwise decide on its own when a touch becomes a scroll and emit pointercancel.
test('Edge touch fullscreen: hold right for temporary 2x without changing saved speed', { timeout: 240_000 }, async t => {
  const fx = await runtimeFixture(t, { interval: 0, stable: 100 })
  const browser = await chromium.launch({ channel: 'msedge' })
  try {
    await fx.login()
    await fx.stage('长按规则 第1集.mp4')
    await fx.scan()
    const series = (await (await fx.request('/api/library?kind=series')).json()).items[0]
    const detail = await (await fx.request(`/api/library/${series.id}`)).json()
    const url = `${fx.base}/watch/${series.id}?episode=${detail.episodes[0].id}`

    for (const [device, viewport] of [
      ['phone', { width: 390, height: 844 }],
      ['tablet', { width: 1024, height: 768 }],
    ]) {
      const context = await browser.newContext({ viewport, isMobile: true, hasTouch: true, deviceScaleFactor: 2, locale: 'zh-CN' })
      try {
        const page = await context.newPage()
        await page.goto(url, { waitUntil: 'networkidle' })
        const video = page.locator('video')
        const stage = page.locator('.watch-stage')
        await page.waitForFunction(() => document.querySelector('video')?.readyState >= 1, null, { timeout: 20_000 })
        await stage.locator(control('watch-speed')).tap()
        await stage.locator(control('watch-speed-1.5')).tap()
        await stage.locator(control('player-play')).tap()
        await page.waitForFunction(() => !document.querySelector('video').paused)
        assert.equal(await video.evaluate(node => node.playbackRate), 1.5, `${device}: chosen rate is applied`)
        const savedRate = () => page.evaluate(() => localStorage.getItem('night-library:playback-rate'))
        assert.equal(await savedRate(), '1.5', `${device}: preference is saved`)

        const cdp = await context.newCDPSession(page)
        const point = async ratio => {
          const box = await stage.boundingBox()
          assert.ok(box, `${device}: stage is visible`)
          return { x: box.x + box.width * ratio, y: box.y + box.height * 0.4 }
        }
        const start = async ratio => {
          const position = await point(ratio)
          // Save the browser-assigned pointerId rather than assuming it matches a CDP touch id.
          await video.evaluate(node => {
            delete node.dataset.testPointerId
            node.addEventListener('pointerdown', event => { node.dataset.testPointerId = String(event.pointerId) }, { once: true })
          })
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [position] })
          assert.ok(Number(await video.getAttribute('data-test-pointer-id')) > 0, `${device}: touch reached the video`)
          return position
        }
        const end = () => cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
        const rate = () => video.evaluate(node => node.playbackRate)
        const waitRate = expected => page.waitForFunction(value => document.querySelector('video')?.playbackRate === value, expected, { timeout: 1500 })
        const hold = async () => {
          await page.waitForTimeout(350)
          assert.equal(await rate(), 1.5, `${device}: short press has not reached the hold threshold`)
          await page.waitForFunction(() => document.querySelector('video')?.playbackRate === 2, null, { timeout: 750 })
          assert.equal(await stage.locator(control('hold-speed-indicator')).isVisible(), true, `${device}: acceleration indicator is visible`)
        }

        // Holding the right side outside fullscreen must never change speed.
        await start(0.85)
        await page.waitForTimeout(800)
        assert.equal(await rate(), 1.5, `${device}: non-fullscreen hold does not accelerate`)
        await end()
        await page.waitForTimeout(350)

        await stage.locator(control('player-fullscreen')).tap()
        await page.waitForFunction(() => document.fullscreenElement === document.querySelector('.watch-stage'))
        await stage.locator(control('player-play')).tap()
        await page.waitForFunction(() => document.querySelector('video').paused)
        await start(0.85)
        await page.waitForTimeout(800)
        assert.equal(await rate(), 1.5, `${device}: a paused video does not accelerate or start playing`)
        assert.equal(await video.evaluate(node => node.paused), true)
        await end()
        await page.waitForTimeout(350)
        await stage.locator(control('player-play')).tap()
        await page.waitForFunction(() => !document.querySelector('video').paused)
        await start(0.15)
        await page.waitForTimeout(800)
        assert.equal(await rate(), 1.5, `${device}: fullscreen left hold does not accelerate`)
        await end()
        await page.waitForTimeout(350)

        // A short right-side touch must not start a delayed hold after release.
        await start(0.85)
        await page.waitForTimeout(200)
        await end()
        await page.waitForTimeout(650)
        assert.equal(await rate(), 1.5, `${device}: releasing before the threshold cancels acceleration`)

        // The right half, not just the double-tap seek zone, enables holding.
        await start(0.6)
        await hold()
        assert.equal(await savedRate(), '1.5', `${device}: temporary speed does not overwrite preference`)
        const beforeRelease = await video.evaluate(node => node.currentTime)
        await end()
        await waitRate(1.5)
        assert.equal(await stage.locator(control('hold-speed-indicator')).count(), 0, `${device}: indicator disappears on release`)
        const afterRelease = await video.evaluate(node => node.currentTime)
        assert.ok(Math.abs(afterRelease - beforeRelease) < 2, `${device}: releasing a hold does not seek`)
        assert.equal(await savedRate(), '1.5', `${device}: preference survives release`)
        await page.waitForTimeout(350)

        await start(0.85)
        await hold()
        const pointerId = Number(await video.getAttribute('data-test-pointer-id'))
        assert.ok(pointerId > 0, `${device}: real touch supplied a pointerId`)
        await video.dispatchEvent('pointercancel', { bubbles: true, pointerId, pointerType: 'touch', isPrimary: true })
        await waitRate(1.5)
        assert.equal(await savedRate(), '1.5', `${device}: pointercancel does not change preference`)
        await end()
        await page.waitForTimeout(350)

        // Start a real horizontal swipe before the deadline: it must still preview
        // and commit a seek, and the pending hold must not fire while dragging.
        await video.evaluate(node => { node.currentTime = 20 })
        const swipeStart = await start(0.85)
        const swipeEnd = await point(0.4)
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [swipeEnd] })
        const preview = stage.locator(control('scrub-preview'))
        await preview.waitFor({ state: 'visible', timeout: 5000 })
        await page.waitForTimeout(800)
        assert.equal(await rate(), 1.5, `${device}: moving cancels the pending hold`)
        const beforeSwipeEnd = await video.evaluate(node => node.currentTime)
        await end()
        await preview.waitFor({ state: 'hidden' })
        const afterSwipeEnd = await video.evaluate(node => node.currentTime)
        assert.ok(swipeStart.x > swipeEnd.x && beforeSwipeEnd - afterSwipeEnd > 6, `${device}: swipe still commits a backward seek`)

        // Once active, a hold stays at 2x while moving and does not become a seek.
        await start(0.85)
        await hold()
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [await point(0.5)] })
        assert.equal(await rate(), 2, `${device}: an active hold stays accelerated while moving`)
        const beforeMovingRelease = await video.evaluate(node => node.currentTime)
        await end()
        await waitRate(1.5)
        const afterMovingRelease = await video.evaluate(node => node.currentTime)
        assert.ok(Math.abs(afterMovingRelease - beforeMovingRelease) < 2, `${device}: moving during a hold does not seek`)
        await page.waitForTimeout(350)

        // Double taps on both sides remain seeks rather than long presses.
        for (const [ratio, direction] of [[0.85, 1], [0.15, -1]]) {
          await video.evaluate(node => { node.currentTime = 20 })
          const before = await video.evaluate(node => node.currentTime)
          const position = await point(ratio)
          await page.touchscreen.tap(position.x, position.y)
          await page.touchscreen.tap(position.x, position.y)
          const after = await video.evaluate(node => node.currentTime)
          assert.ok(direction * (after - before) > 4 && direction * (after - before) < 6.5,
            `${device}: ${direction > 0 ? 'right' : 'left'} double tap seeks five seconds`)
          assert.equal(await rate(), 1.5, `${device}: double tap does not change speed`)
          await page.waitForTimeout(350)
        }

        await start(0.85)
        await hold()
        await page.evaluate(() => document.exitFullscreen())
        await page.waitForFunction(() => document.fullscreenElement === null)
        await waitRate(1.5)
        await end()
        assert.equal(await savedRate(), '1.5', `${device}: exiting fullscreen leaves preference unchanged`)
        await cdp.detach()
        await page.reload({ waitUntil: 'networkidle' })
        await page.waitForFunction(() => document.querySelector('video')?.readyState >= 1, null, { timeout: 20_000 })
        assert.equal(await rate(), 1.5, `${device}: persisted preference survives reload`)
      } finally {
        await context.close()
      }
    }
  } finally {
    await browser.close()
  }
})

test('touch hold also works in expanded fullscreen fallback and stops on focus loss', { timeout: 120_000 }, async t => {
  const fx = await runtimeFixture(t, { interval: 0, stable: 100 })
  const browser = await chromium.launch({ channel: 'msedge' })
  try {
    await fx.login()
    await fx.stage('全屏回退测试.mp4')
    await fx.scan()
    const movie = (await (await fx.request('/api/library?kind=movie')).json()).items[0]
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN',
    })
    try {
      await context.addInitScript(() => {
        HTMLElement.prototype.requestFullscreen = () => Promise.reject(new Error('fullscreen unavailable'))
      })
      const page = await context.newPage()
      await page.goto(`${fx.base}/watch/${movie.id}`, { waitUntil: 'networkidle' })
      const stage = page.locator('.watch-stage')
      const video = page.locator('video')
      await page.waitForFunction(() => document.querySelector('video')?.readyState >= 1, null, { timeout: 20_000 })
      await stage.locator(control('player-play')).tap()
      await page.waitForFunction(() => !document.querySelector('video').paused)
      await stage.locator(control('player-fullscreen')).tap()
      await page.waitForFunction(() => document.querySelector('.watch-stage')?.classList.contains('is-expanded-fallback'))
      const box = await stage.boundingBox()
      assert.ok(box)
      const cdp = await context.newCDPSession(page)
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart', touchPoints: [{ x: box.x + box.width * 0.8, y: box.y + box.height * 0.4 }],
      })
      await page.waitForFunction(() => document.querySelector('video')?.playbackRate === 2, null, { timeout: 2000 })
      assert.equal(await stage.locator(control('hold-speed-indicator')).isVisible(), true)
      await page.evaluate(() => window.dispatchEvent(new Event('blur')))
      assert.equal(await video.evaluate(node => node.playbackRate), 1, 'focus loss restores the normal rate')
      assert.equal(await stage.locator(control('hold-speed-indicator')).count(), 0)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await cdp.detach()
    } finally {
      await context.close()
    }
  } finally {
    await browser.close()
  }
})
