// The recipe decides between a remux and a re-encode, and picks the encoder from
// what the host can actually run. Both are checked against real FFmpeg output.
import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { mkdtemp, open, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { encodeCompatibility } from '../../server/services/transcode.ts'

const exec = promisify(execFile)
const ffmpeg = process.env.NUXT_LIBRARY_FFMPEG_PATH || 'ffmpeg'
const skip = spawnSync(ffmpeg, ['-version'], { stdio: 'ignore', timeout: 5_000, windowsHide: true }).error
  ? 'FFmpeg is not installed'
  : false

async function workspace(t) {
  const root = await mkdtemp(join(resolve(tmpdir()), 'night-recipe-'))
  t.after(async () => {
    assert.equal(dirname(root), resolve(tmpdir()))
    await rm(root, { recursive: true, force: true })
  })
  return root
}

async function fixture(root, name, args) {
  const path = join(root, name)
  await exec(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '6',
    ...args, path,
  ], { timeout: 120_000, windowsHide: true })
  return path
}

async function codecs(path) {
  // The banner form is used because the JSON form needs a second binary.
  const { stderr } = await exec(ffmpeg, ['-hide_banner', '-nostdin', '-i', path, '-f', 'null', '-'],
    { timeout: 60_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 })
    .catch(error => ({ stderr: String(error.stderr ?? '') }))
  const find = type => new RegExp(`Stream #0:\\d+.*: ${type}: ([a-z0-9_]+)`).exec(stderr)?.[1]
  return { video: find('Video'), audio: find('Audio') }
}

async function transcode(config, source, target) {
  await encodeCompatibility({
    config, sourcePath: source, targetPath: target, cacheDirectory: dirname(target),
    outputLimit: 4 * 1024 ** 3, signal: new AbortController().signal,
    checkSource: async () => {}, progress: () => {},
  })
  return { size: (await stat(target)).size, codecs: await codecs(target) }
}

const config = { ffmpegPath: ffmpeg, ffprobePath: process.env.NUXT_LIBRARY_FFPROBE_PATH || 'ffprobe' }

test('H.264 with a non-AAC track becomes MP4 by copying the video, not re-encoding it', {
  timeout: 180_000, skip,
}, async t => {
  const root = await workspace(t)
  const source = await fixture(root, 'source.mp4', ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'ac3', '-b:a', '192k'])
  const target = join(root, 'out.mp4')
  const started = Date.now()
  const result = await transcode(config, source, target)
  const elapsed = Date.now() - started
  assert.deepEqual(result.codecs, { video: 'h264', audio: 'aac' })
  // A remux of six seconds must not spend time in the encoder.
  assert.ok(elapsed < 10_000, `remux took ${elapsed}ms`)
  // Copying the video keeps its size: a re-encode would change it.
  const sourceSize = (await stat(source)).size
  assert.ok(Math.abs(result.size - sourceSize) / sourceSize < 0.25,
    `output ${result.size} should be close to the copied source ${sourceSize}`)
})

test('HEVC is re-encoded to H.264 yuv420p with an AAC track', {
  timeout: 180_000, skip,
}, async t => {
  const root = await workspace(t)
  const source = await fixture(root, 'source.mkv', [
    '-c:v', 'libx265', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-x265-params', 'log-level=error', '-tag:v', 'hvc1', '-c:a', 'aac', '-b:a', '64k',
  ])
  const target = join(root, 'out.mp4')
  const result = await transcode(config, source, target)
  assert.deepEqual(result.codecs, { video: 'h264', audio: 'aac' })
})

test('a Matroska source with H.264 is remuxed into MP4 without re-encoding', {
  timeout: 180_000, skip,
}, async t => {
  const root = await workspace(t)
  const source = await fixture(root, 'source.mkv', ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '64k'])
  const target = join(root, 'out.mp4')
  const started = Date.now()
  const result = await transcode(config, source, target)
  const elapsed = Date.now() - started
  assert.deepEqual(result.codecs, { video: 'h264', audio: 'aac' })
  assert.ok(elapsed < 10_000, `remux took ${elapsed}ms`)
})

test('a missing or blocked tool reports itself as unavailable, not as a bad file', async () => {
  // When ffprobe and ffmpeg cannot be started the probe must fail cleanly rather
  // than pretend a derivative was written.
  const work = await mkdtemp(join(resolve(tmpdir()), 'night-encoder-'))
  try {
    const missing = { ffmpegPath: join(work, 'no-ffmpeg.exe'), ffprobePath: join(work, 'no-ffprobe.exe') }
    await assert.rejects(transcode(missing, join(work, 'in.mp4'), join(work, 'out.mp4')),
      error => error.name === 'TranscodeError' && error.toolUnavailable === true)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
})

test('the output opens as a complete file', { timeout: 180_000, skip }, async t => {
  const root = await workspace(t)
  const source = await fixture(root, 'source.mp4', ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'ac3', '-b:a', '192k'])
  const target = join(root, 'out.mp4')
  await transcode(config, source, target)
  const handle = await open(target, 'r')
  try {
    // faststart puts the index first, so a reader can seek immediately.
    const head = Buffer.alloc(64)
    await handle.read(head, 0, head.length, 0)
    assert.ok(head.includes(Buffer.from('moov')), 'moov must appear near the start')
  } finally {
    await handle.close()
  }
})
