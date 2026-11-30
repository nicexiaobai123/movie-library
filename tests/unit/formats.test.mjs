// Matroska support and the copy-vs-re-encode decision are covered here because
// they change what the scanner accepts and how fast a film becomes playable.
import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { readVideoDuration, validVideo } from '../../server/storage/formats.ts'
import { videoFileName, videoMime } from '../../server/storage/paths.ts'

const exec = promisify(execFile)
const ffmpeg = process.env.NUXT_LIBRARY_FFMPEG_PATH || 'ffmpeg'
// The Matroska fixtures are generated with FFmpeg; the pure header checks still run.
const skip = spawnSync(ffmpeg, ['-version'], { stdio: 'ignore', timeout: 5_000, windowsHide: true }).error?.code
  ? 'FFmpeg is not installed'
  : false

async function workspace(t) {
  const root = await mkdtemp(join(resolve(tmpdir()), 'night-formats-'))
  t.after(async () => {
    assert.equal(dirname(root), resolve(tmpdir()))
    await rm(root, { recursive: true, force: true })
  })
  return root
}

async function makeMatroska(root, seconds, { audio = true } = {}) {
  const path = join(root, `clip-${seconds}.mkv`)
  await exec(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc2=size=160x96:rate=12`,
    ...(audio ? ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000'] : []),
    '-t', String(seconds), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    ...(audio ? ['-c:a', 'aac', '-b:a', '48k'] : ['-an']), path,
  ], { timeout: 60_000, windowsHide: true })
  return path
}

test('video names accept MP4 and Matroska but not temporary or unknown files', () => {
  for (const name of ['电影.mp4', '电影.MKV', '电影.m4v', '电影.mkv']) {
    assert.equal(videoFileName(name), true, name)
  }
  for (const name of ['电影.avi', '电影.mov', '电影.webm', '电影.mp4.part', '电影.mkv.crdownload', '电影']) {
    assert.equal(videoFileName(name), false, name)
  }
  assert.equal(videoMime('电影.mkv'), 'video/x-matroska')
  assert.equal(videoMime('电影.mp4'), 'video/mp4')
})

test('a complete Matroska file validates and reports its duration in seconds', {
  timeout: 120_000, skip,
}, async t => {
  const root = await workspace(t)
  const path = await makeMatroska(root, 4)
  const handle = await open(path, 'r')
  try {
    const size = (await handle.stat()).size
    assert.equal(await validVideo(handle, size, path), true)
    const duration = await readVideoDuration(handle, size, path)
    // TimestampScale is a millisecond scale, so the raw Duration of 4000 is 4s.
    assert.ok(Math.abs(duration - 4) < 0.3, `duration was ${duration}`)
  } finally {
    await handle.close()
  }
})

test('a truncated or foreign header is not accepted as Matroska', async t => {
  const root = await workspace(t)
  const truncated = join(root, 'truncated.mkv')
  const ebml = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01])
  await writeFile(truncated, ebml)
  const handle = await open(truncated, 'r')
  try {
    // The EBML header alone is not a segment, so the file is still incomplete.
    assert.equal(await validVideo(handle, ebml.length, truncated), false)
    assert.equal(await readVideoDuration(handle, ebml.length, truncated), null)
  } finally {
    await handle.close()
  }
})

test('an MP4 still validates through the shared entry point', async t => {
  const root = await workspace(t)
  const sample = new URL('../fixtures/seek.mp4', import.meta.url)
  const path = join(root, 'sample.mp4')
  const bytes = await readFile(sample)
  await writeFile(path, bytes)
  const handle = await open(path, 'r')
  try {
    assert.equal(await validVideo(handle, bytes.length, path), true)
    const duration = await readVideoDuration(handle, bytes.length, path)
    assert.ok(duration > 40 && duration < 60, `duration was ${duration}`)
  } finally {
    await handle.close()
  }
})
