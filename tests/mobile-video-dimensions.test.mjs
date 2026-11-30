// Run against the existing production output: node --test tests/mobile-video-dimensions.test.mjs
// No FFmpeg is needed. runtimeFixture copies the synthetic H.264 sample into a
// temporary library; Playwright intercepts compatibility requests, never transcodes.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { assertStatus, runtimeFixture, waitFor } from './helpers/runtime.mjs'

const videoSelector = '.watch-stage video'
const playSelector = '[data-test="player-play"]'
const warningSelector = '[data-test="compatibility-status"]'
const sourcePath = id => `/api/media/${encodeURIComponent(id)}`

async function openPlayer(browser, fx, title, episode, mode = 'zero') {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN',
    userAgent: 'Mozilla/5.0 (Linux; Android 13; CPH2451) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/117.0.0.0 Mobile Safari/537.36 HeyTapBrowser/45.13.0.0',
  })
  const page = await context.newPage()
  const requests = []
  // Expose a temporary/constant zero width to the application. In the buffering
  // case only, also mask readyState until explicitly released. The real Edge
  // pipeline and its playback still use the original H.264 bytes.
  await page.addInitScript(mode => {
    const nativeWidth = Object.getOwnPropertyDescriptor(HTMLVideoElement.prototype, 'videoWidth').get
    const nativeReadyState = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'readyState').get
    let exposeZero = mode !== 'native'
    let exposeBuffering = mode === 'buffering'
    window.dimensionEvents = []
    Object.defineProperty(HTMLVideoElement.prototype, 'videoWidth', {
      configurable: true,
      get() { return exposeZero ? 0 : nativeWidth.call(this) },
    })
    Object.defineProperty(HTMLMediaElement.prototype, 'readyState', {
      configurable: true,
      get() { return exposeBuffering ? Math.min(1, nativeReadyState.call(this)) : nativeReadyState.call(this) },
    })
    window.releaseBufferedMedia = () => {
      const video = document.querySelector('.watch-stage video')
      exposeBuffering = false
      video.dispatchEvent(new Event('loadeddata'))
      video.dispatchEvent(new Event('canplay'))
    }
    let restorationScheduled = false
    for (const type of ['loadedmetadata', 'loadeddata', 'canplay', 'playing', 'pause', 'ended', 'resize', 'error']) {
      document.addEventListener(type, event => {
        const video = event.target
        if (!(video instanceof HTMLVideoElement) || !video.closest('.watch-stage')) return
        window.dimensionEvents.push({
          type, source: video.currentSrc || video.src, width: video.videoWidth,
          nativeWidth: nativeWidth.call(video), readyState: video.readyState,
          nativeReadyState: nativeReadyState.call(video),
          paused: video.paused, error: video.error?.code ?? null,
          time: performance.timeOrigin + performance.now(),
        })
        if (mode === 'delayed' && type === 'playing' && !restorationScheduled) {
          restorationScheduled = true
          setTimeout(() => {
            window.dimensionSnapshot = {
              width: video.videoWidth, paused: video.paused, source: video.currentSrc,
              warning: Boolean(document.querySelector('[data-test="compatibility-status"], .watch-stage-error')),
              note: document.querySelector('.watch-note')?.textContent ?? '',
            }
          }, 200)
          setTimeout(() => {
            exposeZero = false
            video.dispatchEvent(new Event('resize'))
          }, 600)
        }
      }, true)
    }
  }, mode)
  // Intercept the actual $fetch URL at the network layer, not the real media GET.
  await page.route('**/api/media/*/compatibility', async route => {
    const request = route.request()
    requests.push({ method: request.method(), url: request.url(), time: Date.now() })
    await route.fulfill({
      status: request.method() === 'POST' ? 202 : 200,
      contentType: 'application/json', body: JSON.stringify({ state: 'queued', message: '正在排队生成兼容版…' }),
    })
  })
  return { context, page, requests, url: `${fx.base}/watch/${title.id}?episode=${episode.id}` }
}

async function waitForEvent(page, type, source) {
  await page.waitForFunction(({ type, source }) => window.dimensionEvents?.some(event =>
    event.type === type && event.source === source), { type, source }, { timeout: 15_000 })
}

async function assertNoWarning(page) {
  assert.equal(await page.locator(warningSelector).count(), 0, 'no compatibility notice')
  assert.equal(await page.locator('.watch-stage-error').count(), 0, 'no player error overlay')
  assert.doesNotMatch(await page.locator('.watch-note').innerText(), /无法|错误|兼容版/, 'no erroneous warning')
}

async function startPlaying(page, source) {
  assert.equal(await page.locator(warningSelector).count(), 0, 'player must not enter compatibility mode before the gesture')
  await page.locator(playSelector).tap()
  await waitForEvent(page, 'playing', source)
  await page.waitForFunction(source => {
    const video = document.querySelector('.watch-stage video')
    return video?.currentSrc === source && video.readyState >= 2 && !video.paused
  }, source, { timeout: 10_000 })
}

async function assertAdvancingFrames(page, source) {
  const frames = await page.locator(videoSelector).evaluate(video => new Promise((resolve, reject) => {
    let callback
    const timer = setTimeout(() => {
      video.cancelVideoFrameCallback(callback)
      reject(new Error('real video frames did not advance'))
    }, 5000)
    callback = video.requestVideoFrameCallback((_now, first) => {
      const next = (_now, frame) => {
        if (frame.mediaTime - first.mediaTime < 0.15) {
          callback = video.requestVideoFrameCallback(next)
          return
        }
        clearTimeout(timer)
        resolve({ source: video.currentSrc, width: frame.width, height: frame.height,
          delta: frame.presentedFrames - first.presentedFrames, paused: video.paused })
      }
      callback = video.requestVideoFrameCallback(next)
    })
  }))
  assert.equal(frames.source, source)
  assert.deepEqual([frames.width, frames.height], [480, 270])
  assert.ok(frames.delta > 0 && !frames.paused, JSON.stringify(frames))
}

test('mobile Edge: transient zero dimensions do not masquerade as a decode failure', { timeout: 120_000 }, async t => {
  const fx = await runtimeFixture(t, { interval: 0, stable: 100 })
  const browser = await chromium.launch({ channel: 'msedge' })
  try {
    await fx.login()
    await fx.stage('宽度回归 第1集.mp4')
    await fx.stage('宽度回归 第2集.mp4')
    await fx.scan()
    const library = await (await assertStatus(await fx.request('/api/library?kind=series'), 200)).json()
    const title = library.items.find(item => item.title === '宽度回归')
    assert.ok(title, 'temporary series is indexed')
    const detail = await (await assertStatus(await fx.request(`/api/library/${title.id}`), 200)).json()
    const episodes = [...detail.episodes].sort((a, b) => a.episode - b.episode)
    assert.equal(episodes.length, 2)
    const [first, second] = episodes
    const original = `${fx.base}${sourcePath(first.media.id)}`
    const secondSource = `${fx.base}${sourcePath(second.media.id)}`

    await t.test('healthy native H.264 plays on the original stream without conversion', async () => {
      const { context, page, requests, url } = await openPlayer(browser, fx, title, first, 'native')
      try {
        await page.goto(url, { waitUntil: 'networkidle' })
        await waitForEvent(page, 'loadedmetadata', original)
        await startPlaying(page, original)
        await assertAdvancingFrames(page, original)
        assert.deepEqual(requests.filter(request => request.method === 'POST'), [])
        await assertNoWarning(page)
      } finally { await context.close() }
    })

    await t.test('metadata/data/canplay/playing can all report zero until a 600ms resize', async () => {
      const { context, page, requests, url } = await openPlayer(browser, fx, title, first, 'delayed')
      try {
        await page.goto(url, { waitUntil: 'networkidle' })
        await waitForEvent(page, 'loadedmetadata', original)
        // Loaded metadata is not by itself evidence of an unsupported video.
        await page.waitForTimeout(800)
        assert.deepEqual(requests.filter(request => request.method === 'POST'), [])
        await assertNoWarning(page)
        await startPlaying(page, original)
        for (const type of ['loadeddata', 'canplay', 'playing']) await waitForEvent(page, type, original)
        await page.waitForFunction(() => window.dimensionEvents.some(event => event.type === 'resize' && event.width > 0))
        const snapshot = await page.evaluate(() => window.dimensionSnapshot)
        assert.equal(snapshot.width, 0, 'width remains zero after real playback starts')
        assert.equal(snapshot.paused, false)
        assert.equal(snapshot.source, original)
        assert.equal(snapshot.warning, false, 'no compatibility or error overlay while width is zero')
        assert.doesNotMatch(snapshot.note, /无法|错误|兼容版/, 'no misleading note while width is zero')
        assert.deepEqual(requests.filter(request => request.method === 'POST'), [])
        const events = await page.evaluate(() => window.dimensionEvents)
        for (const type of ['loadedmetadata', 'loadeddata', 'canplay', 'playing']) {
          const event = events.find(event => event.type === type && event.source === original)
          assert.equal(event?.width, 0, `first ${type} must still see width zero: ${JSON.stringify(events)}`)
          assert.equal(event?.nativeWidth, 480, `Edge actually decoded the sample at ${type}`)
        }
        const playing = events.find(event => event.type === 'playing' && event.source === original)
        const resized = events.find(event => event.type === 'resize' && event.width > 0)
        assert.ok(resized.time - playing.time >= 550, `resize was delayed: ${JSON.stringify(events)}`)
        assert.equal(resized.width, 480)
        await assertAdvancingFrames(page, original)
        // Wait past the failure deadline, not just past the delayed resize.
        await page.waitForTimeout(3200)
        assert.deepEqual(requests.filter(request => request.method === 'POST'), [])
        await assertNoWarning(page)
        assert.equal(await page.locator(videoSelector).evaluate((video, source) => !video.paused && video.currentSrc === source, original), true)
      } finally { await context.close() }
    })

    await t.test('persistent zero waits for a real play gesture and then falls back once within a bounded delay', async () => {
      const { context, page, requests, url } = await openPlayer(browser, fx, title, first)
      try {
        await page.goto(url, { waitUntil: 'networkidle' })
        await waitForEvent(page, 'loadedmetadata', original)
        await page.waitForTimeout(3600)
        assert.equal(await page.locator(videoSelector).evaluate(video => video.paused), true)
        assert.deepEqual(requests.filter(request => request.method === 'POST'), [], 'opening a paused page does not submit')
        await assertNoWarning(page)
        await startPlaying(page, original)
        for (const type of ['loadeddata', 'canplay', 'playing']) await waitForEvent(page, type, original)
        const events = await page.evaluate(() => window.dimensionEvents)
        const playing = events.find(event => event.type === 'playing' && event.source === original)
        assert.equal(playing.width, 0)
        assert.ok(playing.readyState >= 2 && !playing.paused, JSON.stringify(playing))
        await page.waitForTimeout(900)
        assert.deepEqual(requests.filter(request => request.method === 'POST'), [], 'zero width is given a grace period')
        await waitFor(() => requests.some(request => request.method === 'POST' && request.url === `${original}/compatibility`),
          'no compatibility POST after playback began', 5500)
        const posts = requests.filter(request => request.method === 'POST')
        assert.equal(posts.length, 1)
        const delay = posts[0].time - playing.time
        assert.ok(delay >= 2000 && delay <= 5500, `bounded fallback delay was ${delay}ms`)
        await page.locator(warningSelector).waitFor({ state: 'visible' })
        await page.waitForTimeout(1800)
        assert.equal(requests.filter(request => request.method === 'POST').length, 1, 'one fallback submission')
      } finally { await context.close() }
    })

    await t.test('pausing cancels the timer and resuming starts a fresh bounded wait', async () => {
      const { context, page, requests, url } = await openPlayer(browser, fx, title, first)
      try {
        await page.goto(url, { waitUntil: 'networkidle' })
        await startPlaying(page, original)
        await page.waitForTimeout(400)
        await page.locator(playSelector).tap()
        await page.waitForFunction(() => document.querySelector('.watch-stage video')?.paused)
        await page.waitForTimeout(3800)
        assert.deepEqual(requests.filter(request => request.method === 'POST'), [], 'paused playback cancels the original timer')
        await assertNoWarning(page)

        await page.locator(playSelector).tap()
        await page.waitForFunction(source => window.dimensionEvents.filter(event =>
          event.type === 'playing' && event.source === source).length >= 2, original)
        const resumed = await page.evaluate(source => window.dimensionEvents.filter(event =>
          event.type === 'playing' && event.source === source).at(-1), original)
        assert.equal(resumed.width, 0)
        assert.ok(resumed.readyState >= 2 && !resumed.paused, JSON.stringify(resumed))
        await page.waitForTimeout(900)
        assert.deepEqual(requests.filter(request => request.method === 'POST'), [], 'resume gets a fresh grace period')
        await waitFor(() => requests.some(request => request.method === 'POST' && request.url === `${original}/compatibility`),
          'resuming persistent zero dimensions did not request compatibility', 5500)
        const posts = requests.filter(request => request.method === 'POST')
        assert.equal(posts.length, 1)
        const delay = posts[0].time - resumed.time
        assert.ok(delay >= 2000 && delay <= 5500, `resume fallback delay was ${delay}ms`)
        await page.waitForTimeout(1600)
        assert.equal(requests.filter(request => request.method === 'POST').length, 1)
      } finally { await context.close() }
    })

    await t.test('a zero-width episode that ends before the deadline falls back rather than advancing', async () => {
      const { context, page, requests, url } = await openPlayer(browser, fx, title, first)
      try {
        await page.goto(url, { waitUntil: 'networkidle' })
        await startPlaying(page, original)
        assert.deepEqual(requests.filter(request => request.method === 'POST'), [])
        // The existing real 48-second sample acts like a short video: seek near
        // its end and let Edge produce its actual pause/ended events.
        await page.locator(videoSelector).evaluate(video => { video.currentTime = video.duration - 0.2 })
        await waitForEvent(page, 'ended', original)
        const events = await page.evaluate(() => window.dimensionEvents)
        const playing = events.find(event => event.type === 'playing' && event.source === original)
        const ended = events.find(event => event.type === 'ended' && event.source === original)
        assert.equal(ended.width, 0)
        assert.ok(ended.time - playing.time < 2800, `episode must end before the 3s timer: ${JSON.stringify(events)}`)
        await waitFor(() => requests.some(request => request.method === 'POST' && request.url === `${original}/compatibility`),
          'a zero-width episode ended without requesting compatibility', 3000)
        const posts = requests.filter(request => request.method === 'POST')
        assert.equal(posts.length, 1)
        assert.ok(posts[0].time >= ended.time - 50 && posts[0].time - ended.time < 2000,
          'fallback is caused by ending, not by the normal deadline')
        await page.locator(warningSelector).waitFor({ state: 'visible' })
        await page.waitForTimeout(2600) // beyond the normal next-episode countdown
        assert.equal(new URL(page.url()).searchParams.get('episode'), first.id, 'must not advance to episode 2')
        assert.equal(await page.locator('[data-test="next-up"]').count(), 0)
        assert.equal(requests.filter(request => request.method === 'POST').length, 1)
      } finally { await context.close() }
    })

    await t.test('buffering below HAVE_CURRENT_DATA does not consume the grace period', async () => {
      const { context, page, requests, url } = await openPlayer(browser, fx, title, first, 'buffering')
      try {
        await page.goto(url, { waitUntil: 'networkidle' })
        await waitForEvent(page, 'loadedmetadata', original)
        assert.equal(await page.locator(warningSelector).count(), 0, 'buffered video must remain available to play')
        await page.locator(playSelector).tap()
        await waitForEvent(page, 'playing', original)
        const playing = await page.evaluate(() => window.dimensionEvents.find(event => event.type === 'playing'))
        assert.equal(playing.width, 0)
        assert.equal(playing.readyState, 1, 'application observes HAVE_METADATA only')
        assert.ok(playing.nativeReadyState >= 2 && !playing.paused, 'underlying real Edge playback is active')
        await page.waitForTimeout(3600)
        assert.deepEqual(requests.filter(request => request.method === 'POST'), [], 'buffering alone must not submit')
        await assertNoWarning(page)

        // Release the simulated buffering and deliver fresh readiness events to
        // the application, as a browser would when data subsequently arrives.
        const released = await page.evaluate(() => {
          const time = performance.timeOrigin + performance.now()
          window.releaseBufferedMedia()
          const video = document.querySelector('.watch-stage video')
          return { time, readyState: video.readyState, paused: video.paused, width: video.videoWidth }
        })
        assert.ok(released.readyState >= 2 && !released.paused && released.width === 0, JSON.stringify(released))
        await page.waitForTimeout(900)
        assert.deepEqual(requests.filter(request => request.method === 'POST'), [], 'data readiness starts a fresh grace period')
        await waitFor(() => requests.some(request => request.method === 'POST' && request.url === `${original}/compatibility`),
          'ready playback with persistent zero width did not fall back', 5500)
        const posts = requests.filter(request => request.method === 'POST')
        assert.equal(posts.length, 1)
        const delay = posts[0].time - released.time
        assert.ok(delay >= 2000 && delay <= 5500, `post-readiness fallback delay was ${delay}ms`)
        await page.waitForTimeout(1600)
        assert.equal(requests.filter(request => request.method === 'POST').length, 1)
      } finally { await context.close() }
    })

    await t.test('switching episode cancels the old source timer', async () => {
      const { context, page, requests, url } = await openPlayer(browser, fx, title, first)
      try {
        await page.goto(url, { waitUntil: 'networkidle' })
        await startPlaying(page, original)
        await page.locator('.episode-tile').filter({ hasText: '第 2 集' }).tap()
        await page.waitForURL(next => next.searchParams.get('episode') === second.id)
        await page.waitForFunction(source => document.querySelector('.watch-stage video')?.currentSrc === source,
          secondSource, { timeout: 15_000 })
        assert.equal(await page.locator(videoSelector).evaluate(video => video.paused), true)
        await page.waitForTimeout(3800)
        assert.deepEqual(requests.filter(request => request.method === 'POST'), [])
        await assertNoWarning(page)
      } finally { await context.close() }
    })

    await t.test('leaving the watch page cancels the old source timer', async () => {
      const { context, page, requests, url } = await openPlayer(browser, fx, title, first)
      try {
        await page.goto(url, { waitUntil: 'networkidle' })
        await startPlaying(page, original)
        await page.locator('[data-test="watch-back"]').tap()
        await page.waitForURL(next => next.pathname.startsWith('/movie/'))
        await page.waitForTimeout(3800)
        assert.deepEqual(requests.filter(request => request.method === 'POST'), [])
      } finally { await context.close() }
    })

    await t.test('a genuine decode error still falls back immediately without a play gesture', async () => {
      const { context, page, requests, url } = await openPlayer(browser, fx, title, first)
      try {
        await page.route(original, route => route.request().method() === 'GET'
          ? route.fulfill({ contentType: 'video/mp4', body: Buffer.from('invalid MP4 decode-error fixture') })
          : route.continue())
        await page.goto(url, { waitUntil: 'domcontentloaded' })
        await waitForEvent(page, 'error', original)
        await waitFor(() => requests.some(request => request.method === 'POST' && request.url === `${original}/compatibility`),
          'decode error did not request compatibility', 3000)
        const events = await page.evaluate(() => window.dimensionEvents)
        const failure = events.find(event => event.type === 'error' && event.source === original)
        assert.ok([3, 4].includes(failure.error), JSON.stringify(failure))
        assert.equal(events.some(event => event.type === 'playing'), false)
        const posts = requests.filter(request => request.method === 'POST')
        assert.equal(posts.length, 1)
        assert.ok(posts[0].time - failure.time < 1500, `decode error should not wait for the width timeout`)
        await page.locator(warningSelector).waitFor({ state: 'visible' })
      } finally { await context.close() }
    })
  } finally { await browser.close() }
})
