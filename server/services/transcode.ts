import { spawn } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import type { LibraryConfig } from '../domain/config.ts'
import { errorCode } from '../domain/errors.ts'
import { diskReserve, freeBytes } from '../storage/playback-cache.ts'
import { isMissing } from '../storage/paths.ts'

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
    this.toolUnavailable = toolUnavailable
  }
}

// Both tools see an explicit local MOV/MP4 input, not a user-supplied URL.
// Reference movies (even relative local data references) are deliberately disabled.
const inputArgs = [
  '-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0', '-use_absolute_path', '0',
  '-max_streams', '64', '-probesize', `${16 * 1024 ** 2}`, '-analyzeduration', '10000000',
  '-threads', '2', '-max_pixels', '50000000',
]

interface ToolOptions {
  signal: AbortSignal
  timeout: number
  failure: string
  chunk: (chunk: Buffer) => void
  monitor?: () => Promise<void>
}

function runTool(command: string, args: string[], options: ToolOptions): Promise<void> {
  return new Promise((resolve, reject) => {
    const interrupted = () => new TranscodeError('兼容版转换已中止。')
    if (options.signal.aborted) return reject(interrupted())
    // FFREPORT can otherwise cause either program to write an unbounded report
    // with full command lines (including the absolute source path).
    const env = { ...process.env }
    delete env.FFREPORT
    const child = spawn(command, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env })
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
    child.stdout?.on('data', (chunk: Buffer) => {
      if (problem) return
      try { options.chunk(chunk) } catch { stop(new TranscodeError(options.failure)) }
    })
    child.stdout?.once('error', () => stop(new TranscodeError(options.failure)))
    child.on('error', error => {
      if (problem) return
      const missing = ['ENOENT', 'EACCES', 'EPERM', 'ENOEXEC'].includes(errorCode(error) ?? '')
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

async function probe(command: string, path: string, signal: AbortSignal, failure = unreadable) {
  let bytes = 0
  const chunks: Buffer[] = []
  await runTool(command, [
    '-v', 'error', '-max_alloc', `${256 * 1024 ** 2}`, ...inputArgs,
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
    const streams = result.streams?.filter(stream => Number.isSafeInteger(stream.index) && stream.index >= 0) ?? []
    const pick = (matches: MediaStream[]) => matches.find(stream => stream.disposition?.default === 1) ?? matches[0]
    const video = pick(streams.filter(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic
      && (stream.width ?? 0) > 0 && (stream.height ?? 0) > 0))
    const audio = pick(streams.filter(stream => stream.codec_type === 'audio'))
    return { video, audio, duration: positive(video?.duration) ?? positive(result.format?.duration) }
  } catch {
    throw new TranscodeError(failure)
  }
}

function positive(value: string | undefined): number | undefined {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : undefined
}

function isCopyableAac(stream: MediaStream): boolean {
  return stream.codec_name === 'aac' && stream.profile === 'LC' && (stream.channels === 1 || stream.channels === 2)
    && ['32000', '44100', '48000'].includes(stream.sample_rate ?? '')
}

// Use display width so anamorphic input becomes square-pixel without distorting
// the picture. The bound follows orientation; never enlarge square-pixel input.
const displayWidth = '(iw*if(gt(sar,0),sar,1))'
const landscape = `gte(${displayWidth},ih)`
const shrink = `min(1,min(if(${landscape},1920,1080)/${displayWidth},if(${landscape},1080,1920)/ih))`
const scale = `scale=w='max(2,trunc(${displayWidth}*${shrink}/2)*2)':h='max(2,trunc(ih*${shrink}/2)*2)':flags=lanczos,setsar=1`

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
  const input = await probe(config.ffprobePath, sourcePath, signal)
  if (!input.video) throw new TranscodeError('此文件没有可转换的视频轨道。')
  await checkSource()

  const audioArgs = input.audio ? ['-map', `0:${input.audio.index}`, ...(isCopyableAac(input.audio)
    ? ['-c:a', 'copy']
    : ['-c:a', 'aac', '-profile:a', 'aac_low', '-ar', '48000', '-ac', input.audio.channels === 1 ? '1' : '2', '-b:a', '160k'])] : []
  let pending = ''
  await runTool(config.ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-n', '-max_alloc', `${256 * 1024 ** 2}`,
    '-stats_period', '1', '-progress', 'pipe:1', ...inputArgs, '-i', `file:${sourcePath}`,
    '-map', `0:${input.video.index}`, ...audioArgs, '-map_metadata', '-1', '-map_chapters', '-1',
    '-filter_threads', '2', '-vf', scale, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21',
    '-pix_fmt', 'yuv420p', '-threads:v', '2', '-abort_on', 'empty_output+empty_output_stream',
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

  const result = await lstat(targetPath)
  if (result.size >= outputLimit || await freeBytes(cacheDirectory) < diskReserve) throw new TranscodeError(spaceExceeded)
  if (!result.isFile() || result.isSymbolicLink() || !result.size) throw new TranscodeError(encodeFailed)
  const output = await probe(config.ffprobePath, targetPath, signal, encodeFailed)
  if (output.video?.codec_name !== 'h264' || output.video.pix_fmt !== 'yuv420p' || !output.duration
    || (input.audio && (!output.audio || !isCopyableAac(output.audio)))) throw new TranscodeError(encodeFailed)
  // `-fs` may exit successfully on hitting a limit. Never publish a short file
  // when the source's stream metadata gives a meaningful duration to compare.
  if (input.duration && output.duration < input.duration * 0.95 - 2) throw new TranscodeError(spaceExceeded)
  await checkSource()
}
