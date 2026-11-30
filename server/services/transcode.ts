import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import type { LibraryConfig } from '../domain/config.ts'
import { errorCode } from '../domain/errors.ts'
import { diskReserve, freeBytes } from '../storage/playback-cache.ts'
import { isMissing, isMp4Name } from '../storage/paths.ts'

const probeTimeout = 30_000
const encodeTimeout = 3 * 60 * 60_000
const probeOutputLimit = 256 * 1024
const unreadable = '无法读取此视频，请检查原文件是否完整。'
const encodeFailed = '无法生成兼容版，请检查原文件或服务器的 FFmpeg 配置。'
const spaceExceeded = '兼容版超过大小限制，或缓存磁盘空间不足。'

export class TranscodeError extends Error {
  readonly toolUnavailable: boolean

  constructor(message: string, toolUnavailable = false) {
    super(message)
    this.name = 'TranscodeError'
    this.toolUnavailable = toolUnavailable
  }
}

// The container is chosen by extension. MOV-only options must not be passed for
// MKV, or the demuxer rejects the whole invocation.
const commonInputArgs = [
  '-protocol_whitelist', 'file',
  '-max_streams', '64', '-probesize', `${16 * 1024 ** 2}`, '-analyzeduration', '10000000',
  '-max_pixels', '50000000',
]

function inputArgs(path: string): string[] {
  if (!isMp4Name(path)) return commonInputArgs
  // Reference movies (even relative local data references) are disabled for MP4.
  return ['-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0', '-use_absolute_path', '0',
    ...commonInputArgs.slice(2)]
}

interface ToolOptions {
  signal: AbortSignal
  timeout: number
  failure: string
  chunk: (chunk: Buffer) => void
  monitor?: () => Promise<void>
  // Diagnostics arrive on stderr; a probe reads them instead of stdout.
  stderr?: 'ignore' | 'pipe'
}

function runTool(command: string, args: string[], options: ToolOptions): Promise<void> {
  return new Promise((resolve, reject) => {
    const interrupted = () => new TranscodeError('兼容版转换已中止。')
    if (options.signal.aborted) return reject(interrupted())
    // FFREPORT can otherwise cause either program to write an unbounded report
    // with full command lines (including the absolute source path).
    const env = { ...process.env }
    delete env.FFREPORT
    // Windows Application Control refuses a blocked binary synchronously, while
    // other launch failures only emit `error` later; both are handled here.
    let child: ChildProcess
    try {
      child = spawn(command, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', options.stderr ?? 'ignore'], env })
    } catch (error) {
      const code = errorCode(error)
      const blocked = ['ENOENT', 'EACCES', 'EPERM', 'ENOEXEC', 'EINVAL', 'UNKNOWN', 'ECANCELED'].includes(code ?? '')
      return reject(blocked
        ? new TranscodeError('服务器未安装或无法运行 FFmpeg / FFprobe。', true)
        : new TranscodeError(options.failure))
    }
    let problem: Error | undefined
    let done = false
    const stop = (error: Error) => {
      if (done || problem) return
      problem = error
      child.kill('SIGKILL')
    }
    const abort = () => stop(interrupted())
    options.signal.addEventListener('abort', abort, { once: true })
    const timeout = setTimeout(() => stop(new TranscodeError('生成兼容版超时，请稍后重试。')), options.timeout).unref()
    let checking = false
    const monitor = options.monitor && setInterval(() => {
      if (checking || problem) return
      checking = true
      void options.monitor!().catch(() => stop(new TranscodeError(spaceExceeded))).finally(() => { checking = false })
    }, 2_000).unref()
    const consume = (chunk: Buffer) => {
      if (problem) return
      try { options.chunk(chunk) } catch { stop(new TranscodeError(options.failure)) }
    }
    child.stdout?.on('data', consume)
    // `-i` diagnostics are written to stderr, so a text probe listens there.
    child.stderr?.on('data', consume)
    child.stdout?.once('error', () => stop(new TranscodeError(options.failure)))
    child.stderr?.once('error', () => stop(new TranscodeError(options.failure)))
    child.on('error', error => {
      if (problem) return
      const code = errorCode(error)
      // EINVAL/UNKNOWN are what Windows reports when Application Control refuses
      // to start the binary; the caller treats them the same as a missing tool.
      const missing = ['ENOENT', 'EACCES', 'EPERM', 'ENOEXEC', 'EINVAL', 'UNKNOWN', 'ECANCELED'].includes(code ?? '')
      problem = missing
        ? new TranscodeError('服务器未安装或无法运行 FFmpeg / FFprobe。', true)
        : new TranscodeError(options.failure)
    })
    child.once('close', code => {
      done = true
      options.signal.removeEventListener('abort', abort)
      clearTimeout(timeout)
      if (monitor) clearInterval(monitor)
      if (problem) reject(problem)
      else if (code !== 0) reject(new TranscodeError(options.failure))
      else resolve()
    })
  })
}

interface MediaStream {
  index: number
  codec_type?: string
  codec_name?: string
  profile?: string
  pix_fmt?: string
  width?: number
  height?: number
  channels?: number
  sample_rate?: string
  duration?: string
  disposition?: { default?: number; attached_pic?: number }
}

// Windows Application Control (Smart App Control / AppLocker) can block one binary
// of an unpacked FFmpeg while allowing the other. Once ffprobe is known to be
// blocked, the same facts come from the `-i` banner of the configured ffmpeg.
let ffprobeUsable: boolean | undefined

function summarize(streams: MediaStream[] | undefined, duration: string | undefined) {
  const usable = streams?.filter(stream => Number.isSafeInteger(stream.index) && stream.index >= 0) ?? []
  const pick = (matches: MediaStream[]) => matches.find(stream => stream.disposition?.default === 1) ?? matches[0]
  const video = pick(usable.filter(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic
    && (stream.width ?? 0) > 0 && (stream.height ?? 0) > 0))
  const audio = pick(usable.filter(stream => stream.codec_type === 'audio'))
  return { video, audio, duration: positive(video?.duration) ?? positive(duration) }
}

async function probe(
  config: { ffprobePath: string; ffmpegPath: string },
  path: string,
  signal: AbortSignal,
  failure = unreadable,
) {
  if (ffprobeUsable !== false) {
    try {
      const result = await probeJson(config.ffprobePath, path, signal, failure)
      ffprobeUsable = true
      return result
    } catch (error) {
      if (error instanceof TranscodeError && error.toolUnavailable) ffprobeUsable = false
      else throw error
    }
  }
  return await probeText(config.ffmpegPath, path, signal, failure)
}

async function probeText(command: string, path: string, signal: AbortSignal, failure = unreadable) {
  const chunks: Buffer[] = []
  let bytes = 0
  await runTool(command, [
    '-hide_banner', '-nostdin', '-loglevel', 'info', ...inputArgs(path),
    '-i', `file:${path}`, '-map', '0', '-c', 'copy', '-f', 'null', '-',
  ], {
    signal, timeout: probeTimeout, failure, stderr: 'pipe',
    chunk(chunk) {
      bytes += chunk.length
      if (bytes > probeOutputLimit) throw new Error('probe output limit')
      chunks.push(chunk)
    },
  })
  return parseProbeText(Buffer.concat(chunks, bytes).toString('utf8'), failure)
}

async function probeJson(command: string, path: string, signal: AbortSignal, failure = unreadable) {
  let bytes = 0
  const chunks: Buffer[] = []
  await runTool(command, [
    '-v', 'error', '-max_alloc', `${256 * 1024 ** 2}`, ...inputArgs(path),
    '-show_entries', 'stream=index,codec_type,codec_name,profile,pix_fmt,width,height,channels,sample_rate,duration:stream_disposition=default,attached_pic:format=duration',
    '-of', 'json', `file:${path}`,
  ], {
    signal, timeout: probeTimeout, failure,
    chunk(chunk) {
      bytes += chunk.length
      if (bytes > probeOutputLimit) throw new Error('probe output limit')
      chunks.push(chunk)
    },
  })
  try {
    const result = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) as {
      streams?: MediaStream[]; format?: { duration?: string }
    }
    return summarize(result.streams, result.format?.duration)
  } catch {
    throw new TranscodeError(failure)
  }
}

function positive(value: string | number | undefined): number | undefined {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : undefined
}

/**
 * Parses the `-i` banner into the same shape ffprobe's JSON gives. The banner is
 * not a machine interface, so only the fields the recipe needs are read: stream
 * index and type, codec name and profile, picture size and pixel format, audio
 * layout, the default flag, and the format duration.
 */
function parseProbeText(text: string, failure: string) {
  const streams: MediaStream[] = []
  let duration: number | undefined
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('Input #0')) continue
    const format = /^\s*Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(line)
    if (format && duration === undefined) {
      duration = Number(format[1]) * 3600 + Number(format[2]) * 60 + Number(format[3])
      continue
    }
    const header = /^\s*Stream #0:(\d+)(?:\[\w*\])?(?:\([^)]*\))?:\s*(Video|Audio|Subtitle|Data|Attachment)/.exec(line)
    if (!header) continue
    const stream: MediaStream = { index: Number(header[1]), codec_type: header[2]!.toLowerCase() }
    // The codec name always follows the stream type's colon; its bracketed
    // profile, the size and the pixel format are optional and appear next.
    const codec = /^:\s*([A-Za-z0-9_-]+)(?:\s*\(([^)]*)\))?/.exec(line.slice(header[0].length))
    if (codec) {
      stream.codec_name = codec[1]!.toLowerCase()
      if (codec[2]) stream.profile = codec[2]
    }
    const size = /,\s*(\d+)x(\d+)/.exec(line)
    if (size) {
      stream.width = Number(size[1])
      stream.height = Number(size[2])
    }
    const pixel = /,\s*(yuv[a-z0-9]+|nv12|p010le|rgb24|gbrp)/.exec(line)
    if (pixel) stream.pix_fmt = pixel[1]
    const audio = /,\s*(\d+)\s*Hz,\s*(mono|monaural|stereo|5\.1|7\.1)/.exec(line)
    if (audio) {
      stream.sample_rate = audio[1]
      stream.channels = audio[2] === 'mono' || audio[2] === 'monaural' ? 1 : 2
    }
    if (line.includes('(default)')) stream.disposition = { default: 1 }
    streams.push(stream)
  }
  if (!streams.length && duration === undefined) throw new TranscodeError(failure)
  return summarize(streams, duration === undefined ? undefined : String(duration))
}

// The browser accepts AAC-LC in mono or stereo at these rates; anything else is
// decoded and re-encoded so the compatible file works everywhere.
function isCopyableAac(stream: MediaStream): boolean {
  return stream.codec_name === 'aac' && stream.profile === 'LC' && (stream.channels === 1 || stream.channels === 2)
    && ['32000', '44100', '48000'].includes(stream.sample_rate ?? '')
}

// H.264 8-bit 4:2:0 in a browser-decodable profile can be remuxed untouched:
// a container or audio swap then costs a fraction of a re-encode.
function isCopyableVideo(stream: MediaStream): boolean {
  return stream.codec_name === 'h264' && ['yuv420p', 'yuvj420p'].includes(stream.pix_fmt ?? '')
}

// Use display width so anamorphic input becomes square-pixel without distorting
// the picture. The bound follows orientation; never enlarge square-pixel input.
const displayWidth = '(iw*if(gt(sar,0),sar,1))'
const landscape = `gte(${displayWidth},ih)`
const shrink = `min(1,min(if(${landscape},1920,1080)/${displayWidth},if(${landscape},1080,1920)/ih))`
const scale = `scale=w='max(2,trunc(${displayWidth}*${shrink}/2)*2)':h='max(2,trunc(ih*${shrink}/2)*2)':flags=lanczos,setsar=1`

// The filter reads the source's SAR and bounds the long edge to 1080p, so an
// anamorphic or 4K input still lands in a square-pixel, browser-friendly size.

type Encoder = {
  args: string[]
  // Quick Sync takes nv12 surfaces; x264 accepts the scaled yuv420p directly.
  filter: (scaled: string) => string
}

// Quality targets differ per encoder: x264 uses CRF, QSV uses ICQ (`-global_quality`).
// QSV is only chosen when the configured FFmpeg reports it, so a build without
// Quick Sync (or a host without the hardware) falls back to software automatically.
const softwareEncoder: Encoder = {
  args: ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p'],
  filter: scaled => scaled,
}

// QSV cannot take the 4:2:2/4:4:4 or high-bit-depth surfaces a film may carry, so
// the scale chain always ends in nv12 before the encoder sees a frame.
const hardwareEncoder: Encoder = {
  args: ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-global_quality', '25'],
  filter: scaled => `${scaled},format=nv12`,
}

let encoderCache: { command: string; encoder: Encoder } | undefined

async function detectEncoder(command: string): Promise<Encoder> {
  if (encoderCache?.command === command) return encoderCache.encoder
  const encoder = await hasEncoder(command, 'h264_qsv') ? hardwareEncoder : softwareEncoder
  encoderCache = { command, encoder }
  return encoder
}

// A few frames through the real encoder is the only reliable capability check:
// `-encoders` lists codecs that the runtime may still refuse to open.
function hasEncoder(command: string, name: string): Promise<boolean> {
  return new Promise(resolve => {
    const env = { ...process.env }
    delete env.FFREPORT
    let child: ChildProcess
    try {
      child = spawn(command, [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-max_alloc', `${128 * 1024 ** 2}`,
        '-f', 'lavfi', '-i', 'nullsrc=s=256x144:d=0.1', '-frames:v', '1', '-pix_fmt', 'nv12',
        '-c:v', name, '-f', 'null', '-',
      ], { shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'], env })
    } catch {
      return resolve(false)
    }
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(false) }, 10_000).unref()
    child.once('error', () => { clearTimeout(timer); resolve(false) })
    child.once('close', code => { clearTimeout(timer); resolve(code === 0) })
  })
}

export async function encodeCompatibility(options: {
  config: Pick<LibraryConfig, 'ffmpegPath' | 'ffprobePath'>
  sourcePath: string
  targetPath: string
  cacheDirectory: string
  outputLimit: number
  signal: AbortSignal
  checkSource: () => Promise<void>
  progress: (percent: number) => void
}): Promise<void> {
  const { config, sourcePath, targetPath, cacheDirectory, outputLimit, signal, checkSource, progress } = options
  const input = await probe(config, sourcePath, signal)
  if (!input.video) throw new TranscodeError('此文件没有可转换的视频轨道。')
  await checkSource()

  // The compatible file must be H.264 + AAC in MP4. Whatever already meets the
  // video half is copied: a film that only needs its container or audio changed
  // must never pay for a full re-encode.
  const copyVideo = isCopyableVideo(input.video)
  const copyAudio = input.audio ? isCopyableAac(input.audio) : true
  const audioArgs = input.audio
    ? ['-map', `0:${input.audio.index}`, ...(copyAudio
      ? ['-c:a', 'copy']
      : ['-c:a', 'aac', '-profile:a', 'aac_low', '-ar', '48000', '-ac', input.audio.channels === 1 ? '1' : '2', '-b:a', '160k'])]
    : []
  const encoder = copyVideo ? undefined : await detectEncoder(config.ffmpegPath)
  const videoArgs = copyVideo
    ? ['-map', `0:${input.video.index}`, '-c:v', 'copy']
    : ['-map', `0:${input.video.index}`, '-vf', encoder!.filter(scale), ...encoder!.args]

  let pending = ''
  await runTool(config.ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-n', '-max_alloc', `${256 * 1024 ** 2}`,
    '-stats_period', '1', '-progress', 'pipe:1', ...inputArgs(sourcePath), '-i', `file:${sourcePath}`,
    ...videoArgs, ...audioArgs, '-map_metadata', '-1', '-map_chapters', '-1',
    '-abort_on', 'empty_output+empty_output_stream',
    '-movflags', '+faststart', '-fs', `${outputLimit}`, '-f', 'mp4', `file:${targetPath}`,
  ], {
    signal, timeout: encodeTimeout, failure: encodeFailed,
    chunk(chunk) {
      if (!input.duration) return
      const lines = (pending + chunk.toString('utf8')).split('\n')
      pending = (lines.pop() ?? '').slice(-1024)
      for (const line of lines) {
        const match = /^out_time_us=(\d+)\r?$/.exec(line)
        if (match) progress(Math.min(99, Math.floor(Number(match[1]) / input.duration / 10_000)))
      }
    },
    async monitor() {
      if (await freeBytes(cacheDirectory) < diskReserve) throw new Error('disk reserve')
      const info = await lstat(targetPath).catch(error => { if (!isMissing(error)) throw error })
      if (info && info.size >= outputLimit) throw new Error('size limit')
    },
  })

  // `-fs` may exit successfully on hitting a limit, so the size and the container
  // are verified before the file is allowed to become the published derivative.
  const result = await lstat(targetPath)
  if (result.size >= outputLimit || await freeBytes(cacheDirectory) < diskReserve) throw new TranscodeError(spaceExceeded)
  if (!result.isFile() || result.isSymbolicLink() || !result.size) throw new TranscodeError(encodeFailed)
  const output = await probe(config, targetPath, signal, encodeFailed)
  // A copied video keeps the source's pixel format, so only a re-encode is held
  // to the exact yuv420p the browser is known to accept.
  const videoOk = output.video?.codec_name === 'h264'
    && (copyVideo ? ['yuv420p', 'yuvj420p'].includes(output.video.pix_fmt ?? '') : output.video.pix_fmt === 'yuv420p')
  if (!videoOk || !output.duration
    || (input.audio && (!output.audio || (copyAudio
      ? !isCopyableAac(output.audio)
      : output.audio.codec_name !== 'aac')))) throw new TranscodeError(encodeFailed)
  // Never publish a truncated file when the source's metadata gives a duration.
  if (input.duration && output.duration < input.duration * 0.95 - 2) throw new TranscodeError(spaceExceeded)
  await checkSource()
}
