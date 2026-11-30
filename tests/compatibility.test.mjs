import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { chromium } from 'playwright-core'
import { assertStatus, runtimeFixture, waitFor, within } from './helpers/runtime.mjs'

const exec = promisify(execFile)
const ffmpeg = process.env.NUXT_LIBRARY_FFMPEG_PATH || 'ffmpeg'
const ffprobe = process.env.NUXT_LIBRARY_FFPROBE_PATH || 'ffprobe'
// The fixture needs FFmpeg with libx265/AAC. FFprobe is optional, as in the
// application: a missing or blocked FFprobe can fall back to FFmpeg's input banner.
function toolAvailable(command) {
  const result = spawnSync(command, ['-version'], { stdio: 'ignore', timeout: 5_000, windowsHide: true })
  return !result.error && result.status === 0
}
const ffprobeAvailable = toolAvailable(ffprobe)
const skip = toolAvailable(ffmpeg) ? false : `FFmpeg unavailable: ${ffmpeg}`
const runOptions = { timeout: 30_000, windowsHide: true }
const dimensions = [160, 96]
const filename = '远山来信 - 兼容播放 (2024).mp4'
const mediaPath = id => `/api/media/${encodeURIComponent(id)}`
const statusPath = id => `${mediaPath(id)}/compatibility`
const compatiblePath = id => `${mediaPath(id)}/compatible`
const readBytes = async response => Buffer.from(await response.arrayBuffer())
const states = ['idle', 'queued', 'processing', 'ready', 'failed', 'unavailable']
const isPending = state => state === 'queued' || state === 'processing'

async function makeHevc(fx) {
  const path = within(fx.media, filename)
  await exec(ffmpeg, [
    '-nostdin', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `testsrc2=size=${dimensions.join('x')}:rate=24`,
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
    '-t', '8', '-c:v', 'libx265', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-x265-params', 'pools=1:frame-threads=1:log-level=error', '-tag:v', 'hvc1',
    '-c:a', 'aac', '-b:a', '48k', '-movflags', '+faststart', path,
  ], runOptions)
  return path
}

async function codecs(path) {
  if (ffprobeAvailable) {
    const { stdout } = await exec(ffprobe, [
      '-v', 'error', '-show_entries', 'stream=codec_type,codec_name', '-of', 'json', path,
    ], runOptions)
    return Object.fromEntries(JSON.parse(stdout).streams.map(stream => [stream.codec_type, stream.codec_name]))
  }
  const { stderr } = await exec(ffmpeg, [
    '-hide_banner', '-nostdin', '-i', path, '-map', '0:v?', '-map', '0:a?',
    '-c', 'copy', '-t', '0.1', '-f', 'null', '-',
  ], runOptions)
  const streams = {}
  for (const line of stderr.split('Stream mapping:', 1)[0].split(/\r?\n/)) {
    const match = /^\s*Stream #0:\d+(?:\[[^\]]*\])?(?:\([^)]*\))?:\s*(Video|Audio):\s*([a-z0-9_]+)/i.exec(line)
    if (match) streams[match[1].toLowerCase()] = match[2].toLowerCase()
  }
  return streams
}

async function catalog(fx) {
  await fx.scan()
  const { items } = await (await assertStatus(await fx.request('/api/admin/library', { auth: true }), 200)).json()
  return name => {
    const item = items.find(item => item.fileName === name)
    assert.ok(item?.id && item.titleId, `scanner indexed ${name}`)
    return item
  }
}

async function readStatus(response) {
  const status = await response.json()
  assert.ok(states.includes(status.state), `unrecognized status: ${JSON.stringify(status)}`)
  if ('percent' in status) {
    assert.ok(Number.isFinite(status.percent) && status.percent >= 0 && status.percent <= 100,
      `invalid progress: ${JSON.stringify(status)}`)
  }
  if ('message' in status) assert.equal(typeof status.message, 'string')
  return status
}

async function getStatus(fx, id) {
  return readStatus(await assertStatus(await fx.request(statusPath(id)), 200))
}

async function postStatus(fx, id) {
  const response = await fx.request(statusPath(id), { method: 'POST' })
  if (![200, 202].includes(response.status)) await assertStatus(response, 202)
  const status = await readStatus(response)
  assert.equal(response.status, isPending(status.state) ? 202 : 200)
  return status
}

test('compatibility API transcodes real HEVC/AAC, serves ranges, and reuses the derivative without changing the original', {
  timeout: 120_000, skip,
}, async t => {
  const fx = await runtimeFixture(t)
  await fx.login()
  const file = await makeHevc(fx)
  assert.deepEqual(await codecs(file), { video: 'hevc', audio: 'aac' })
  const original = await readFile(file)
  const { id } = (await catalog(fx))(filename)
  const originalHead = await assertStatus(await fx.request(mediaPath(id), { method: 'HEAD' }), 200)
  assert.equal((await getStatus(fx, id)).state, 'idle')
  await assertStatus(await fx.request(compatiblePath(id), { method: 'HEAD' }), 404)
  await assertStatus(await fx.request(statusPath(id), {
    method: 'POST', headers: { origin: 'http://untrusted.invalid' },
  }), 403)
  assert.equal((await getStatus(fx, id)).state, 'idle', 'a rejected origin must not queue a job')

  // Multiple same-origin viewers ask for the same derivative. The transcode runs
  // asynchronously, so at least one public POST should acknowledge pending work.
  const submission = await Promise.all(Array.from({ length: 3 }, () => postStatus(fx, id)))
  assert.ok(submission.some(({ state }) => isPending(state)), JSON.stringify(submission))
  assert.ok(submission.every(({ state }) => isPending(state) || state === 'ready'), JSON.stringify(submission))
  await waitFor(async () => {
    const status = await getStatus(fx, id)
    if (status.state === 'ready') return true
    assert.ok(isPending(status.state), `conversion did not become ready: ${JSON.stringify(status)}\n${fx.logs.join('')}`)
    return false
  }, 'timed out polling for a real H.264 derivative', 45_000)

  const stream = await assertStatus(await fx.request(compatiblePath(id)), 200)
  assert.equal(stream.headers.get('content-type'), 'video/mp4')
  assert.equal(stream.headers.get('accept-ranges'), 'bytes')
  const etag = stream.headers.get('etag')
  assert.ok(etag, 'the compatible file is streamed with a validator')
  const derivative = await readBytes(stream)
  assert.notDeepEqual(derivative, original)
  assert.ok(derivative.length > 512, 'a complete MP4 was generated')
  assert.equal(Number(stream.headers.get('content-length')), derivative.length)
  const output = within(fx.root, 'downloaded-compatible.mp4')
  await writeFile(output, derivative)
  assert.deepEqual(await codecs(output), { video: 'h264', audio: 'aac' })

  const head = await assertStatus(await fx.request(compatiblePath(id), { method: 'HEAD' }), 200)
  assert.equal(head.headers.get('etag'), etag)
  assert.equal(Number(head.headers.get('content-length')), derivative.length)
  assert.equal((await readBytes(head)).length, 0)
  for (const method of ['GET', 'HEAD']) {
    const range = await assertStatus(await fx.request(compatiblePath(id), {
      method, headers: { range: 'bytes=123-456', 'if-range': etag },
    }), 206)
    assert.equal(range.headers.get('content-range'), `bytes 123-456/${derivative.length}`)
    assert.equal(Number(range.headers.get('content-length')), 334)
    assert.deepEqual(await readBytes(range), method === 'GET' ? derivative.subarray(123, 457) : Buffer.alloc(0))
  }
  const invalidRange = await assertStatus(await fx.request(compatiblePath(id), {
    headers: { range: `bytes=${derivative.length}-` },
  }), 416)
  assert.equal(invalidRange.headers.get('content-range'), `bytes */${derivative.length}`)
  assert.equal((await readBytes(invalidRange)).length, 0)

  // A repeat must return ready immediately and serve the same generated file,
  // not requeue a replacement (the stream ETag includes size and actual mtime).
  for (const status of await Promise.all([postStatus(fx, id), postStatus(fx, id)])) {
    assert.equal(status.state, 'ready')
  }
  const reused = await assertStatus(await fx.request(compatiblePath(id)), 200)
  assert.equal(reused.headers.get('etag'), etag)
  assert.deepEqual(await readBytes(reused), derivative)
  const native = await assertStatus(await fx.request(mediaPath(id)), 200)
  assert.equal(native.headers.get('etag'), originalHead.headers.get('etag'))
  assert.deepEqual(await readBytes(native), original)
  const download = await assertStatus(await fx.request(`${mediaPath(id)}/download`), 200)
  const disposition = download.headers.get('content-disposition') || ''
  assert.match(disposition, /^attachment/)
  assert.equal(decodeURIComponent(disposition.split("filename*=UTF-8''")[1] ?? ''), filename)
  assert.deepEqual(await readBytes(download), original)
  assert.deepEqual(await readFile(file), original)
})

async function probeHevc(context, base, originalUrl) {
  const page = await context.newPage()
  try {
    const probeUrl = `${base}/__compatibility-test-probe`
    await page.route(probeUrl, route => route.fulfill({ contentType: 'text/html', body: '<video muted playsinline></video>' }))
    await page.goto(probeUrl)
    // A codec declaration alone can lie: some Edge installs successfully read
    // the AAC track of this MP4, but do not decode its HEVC track.
    return await page.evaluate(source => new Promise(resolve => {
      const video = document.querySelector('video')
      let timer
      const finish = outcome => {
        clearTimeout(timer)
        resolve({ outcome, error: video.error?.code, width: video.videoWidth, height: video.videoHeight,
          advertised: video.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0,mp4a.40.2"') })
      }
      // Zero dimensions at loadedmetadata can be temporary on mobile browsers;
      // only classify it as unsupported if no frame or dimensions arrive in time.
      video.addEventListener('error', () => finish('decode-error'))
      video.requestVideoFrameCallback(() => finish('has-video'))
      timer = setTimeout(() => finish(!video.videoWidth || !video.videoHeight ? 'no-dimensions' : 'timed-out'), 12_000)
      video.src = source
      video.muted = true
      void video.play().catch(() => {})
    }), originalUrl)
  } finally {
    await page.close()
  }
}

async function assertMovingFrames(page, source, expectedDimensions) {
  await page.waitForFunction(source => {
    const video = document.querySelector('.watch-stage video')
    return video?.currentSrc === source && video.videoWidth > 0 && video.videoHeight > 0 && !video.paused
  }, source, { timeout: 45_000 })
  const result = await page.locator('.watch-stage video').evaluate(video => new Promise((resolve, reject) => {
    let callback
    const timer = setTimeout(() => {
      video.cancelVideoFrameCallback(callback)
      reject(new Error(`No advancing video frames from ${video.currentSrc} (time ${video.currentTime})`))
    }, 5_000)
    callback = video.requestVideoFrameCallback((_now, first) => {
      const observe = (_now, next) => {
        if (next.mediaTime - first.mediaTime < 0.12) {
          callback = video.requestVideoFrameCallback(observe)
          return
        }
        clearTimeout(timer)
        resolve({ source: video.currentSrc, width: next.width, height: next.height,
          frameDelta: next.presentedFrames - first.presentedFrames, time: video.currentTime, paused: video.paused })
      }
      callback = video.requestVideoFrameCallback(observe)
    })
  }))
  assert.equal(result.source, source)
  assert.deepEqual([result.width, result.height], expectedDimensions)
  assert.ok(result.frameDelta > 0 && result.time > 0 && !result.paused, JSON.stringify(result))
}

async function assertBrowserFallback(context, fx, item, trigger, replacement) {
  const page = await context.newPage()
  const originalUrl = `${fx.base}${mediaPath(item.id)}`
  const statusUrl = `${fx.base}${statusPath(item.id)}`
  const permitPolling = Promise.withResolvers()
  let posted = false
  let polls = 0
  try {
    assert.equal((await getStatus(fx, item.id)).state, 'idle')
    await page.addInitScript(() => {
      window.originalMediaEvents = []
      for (const type of ['loadedmetadata', 'error']) {
        document.addEventListener(type, event => {
          if (!(event.target instanceof HTMLVideoElement)) return
          const video = event.target
          window.originalMediaEvents.push({ type, source: video.currentSrc || video.src,
            width: video.videoWidth, height: video.videoHeight, error: video.error?.code })
        }, true)
      }
    })
    if (replacement) {
      // Only the browser's original GET is changed. HEAD still checks the real
      // source, and negotiation, conversion, and derivative bytes are all real.
      await page.route(originalUrl, route => route.request().method() === 'GET'
        ? route.fulfill({ contentType: 'video/mp4', body: replacement })
        : route.continue())
    }
    await page.route(statusUrl, async route => {
      if (route.request().method() === 'POST') posted = true
      else if (route.request().method() === 'GET' && posted) {
        polls++
        // Hold real polling until the notice and play intent are observed. No
        // invented API responses or timing assumptions about a tiny transcode.
        await permitPolling.promise
      }
      await route.continue()
    })
    const postPromise = page.waitForResponse(response => response.url() === statusUrl && response.request().method() === 'POST', { timeout: 20_000 })
    await page.goto(`${fx.base}/watch/${item.titleId}`, { waitUntil: 'domcontentloaded' })
    if (trigger === 'no-dimensions') {
      await page.waitForFunction(source => window.originalMediaEvents.some(event => event.source === source
        && event.type === 'loadedmetadata' && event.width === 0), originalUrl, { timeout: 10_000 })
      assert.equal(posted, false, 'zero dimensions during preload do not queue a conversion')
      assert.ok(await page.locator('.watch-stage video').evaluate(video => video.paused), 'an unopened watch page stays paused')
      // A truly unsupported track still gets a bounded retry once playback is requested.
      await page.locator('[data-test="player-play"]').click({ timeout: 10_000 })
    }
    const post = await postPromise
    assert.equal(post.status(), 202, await post.text())
    const originalEvents = (await page.evaluate(() => window.originalMediaEvents)).filter(event => event.source === originalUrl)
    assert.ok(originalEvents.some(event => trigger === 'no-dimensions'
      ? event.type === 'loadedmetadata' && event.width === 0 && event.height === 0
      : event.type === 'error' && [3, 4].includes(event.error)), JSON.stringify(originalEvents))

    const warning = page.locator('[data-test="compatibility-status"]')
    await warning.waitFor({ state: 'visible', timeout: 10_000 })
    assert.match(await warning.innerText(), /兼容/)
    assert.ok(await page.locator('.watch-stage video').evaluate(video => video.paused), 'the original stream is paused while generating')
    if (trigger === 'no-dimensions') {
      assert.match(await page.locator('[data-test="compatibility-play"]').innerText(), /就绪后将自动播放/)
    } else {
      await page.locator('[data-test="player-play"]').click({ timeout: 10_000 })
    }
    permitPolling.resolve()
    // There is no second gesture, source assignment, or video.play() call in
    // the test: playback intent must survive the automatic source switch.
    await assertMovingFrames(page, `${fx.base}${compatiblePath(item.id)}`, dimensions)
    assert.ok(polls > 0, 'the player polled the real compatibility status route')
  } finally {
    permitPolling.resolve()
    await page.close()
  }
}

test('Edge: falls back for undecodable HEVC and keeps healthy H.264 on the original stream', {
  timeout: 180_000, skip,
}, async t => {
  let browser
  try {
    browser = await chromium.launch({ channel: 'msedge' })
  } catch (error) {
    if (!/executable doesn't exist|distribution ['"]?msedge['"]? is not found/i.test(String(error))) throw error
    t.skip('Microsoft Edge is not installed (Playwright msedge channel)')
    return
  }
  try {
    const fx = await runtimeFixture(t)
    await fx.login()
    const file = await makeHevc(fx)
    const secondName = '不同片名 - 兼容播放 (2023).mp4'
    const nativeName = '原生播放 (2022).mp4'
    await fx.stage(secondName, file)
    await fx.stage(nativeName)
    const item = await catalog(fx)
    const [hevc, second, h264] = [item(filename), item(secondName), item(nativeName)]
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
    const observed = await probeHevc(context, fx.base, `${fx.base}${mediaPath(hevc.id)}`)
    t.diagnostic(`Edge ${browser.version()} HEVC probe: ${JSON.stringify(observed)}`)
    assert.notEqual(observed.outcome, 'timed-out', 'the HEVC probe must reach a positive or explicit unsupported outcome')
    if (observed.outcome === 'decode-error') assert.ok([3, 4].includes(observed.error), JSON.stringify(observed))

    let audioOnly
    if (observed.outcome !== 'no-dimensions') {
      const audioFile = within(fx.root, 'audio-only-probe.mp4')
      await exec(ffmpeg, ['-nostdin', '-v', 'error', '-i', file, '-map', '0:a', '-c:a', 'copy', '-movflags', '+faststart', audioFile], runOptions)
      audioOnly = await readFile(audioFile)
    }
    const invalidMedia = Buffer.from('Invalid MP4 for browser decode-error regression testing')
    if (observed.outcome === 'has-video') {
      // On an HEVC-capable host, only the original GET is emulated so both
      // failure signals remain tested without requiring a specific codec setup.
      await assertBrowserFallback(context, fx, hevc, 'no-dimensions', audioOnly)
    } else {
      await assertBrowserFallback(context, fx, hevc, observed.outcome)
    }
    if (observed.outcome === 'decode-error') {
      await assertBrowserFallback(context, fx, second, 'no-dimensions', audioOnly)
    } else {
      await assertBrowserFallback(context, fx, second, 'decode-error', invalidMedia)
    }

    const page = await context.newPage()
    const nativePath = mediaPath(h264.id)
    const nativeSource = `${fx.base}${nativePath}`
    const unexpected = []
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (path === compatiblePath(h264.id) || (request.method() === 'POST' && path === statusPath(h264.id))) {
        unexpected.push(`${request.method()} ${path}`)
      }
    })
    await page.goto(`${fx.base}/watch/${h264.titleId}`, { waitUntil: 'networkidle' })
    await page.locator('[data-test="player-play"]').click()
    await assertMovingFrames(page, nativeSource, [480, 270])
    assert.equal((await getStatus(fx, h264.id)).state, 'idle')
    assert.deepEqual(unexpected, [], 'healthy H.264 must not schedule conversion or switch sources')
  } finally {
    await browser.close()
  }
})
