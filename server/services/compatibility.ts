import { createHash, randomUUID } from 'node:crypto'
import { rename, unlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { CompatibilityStatus } from '../../shared/types/playback.ts'
import type { LibraryConfig } from '../domain/config.ts'
import { LibraryError } from '../domain/errors.ts'
import { cacheDirectory, hasVariant, openVariant, reserveSpace, variantPath } from '../storage/playback-cache.ts'
import { pathKey } from '../storage/paths.ts'
import type { Catalog } from './catalog.ts'
import { encodeCompatibility, TranscodeError } from './transcode.ts'

// Bumping the recipe invalidates every cached derivative: the encoder, quality
// target, and copy paths all changed, so old files must not be served as current.
const recipe = 'h264-aac-v2'
const maxSourceBytes = 64 * 1024 ** 3
const minimumOutputSpace = 16 * 1024 ** 2
const maxWaiting = 8
const failureLimit = 128
const changed = '原文件在转换期间有变化，请扫描确认后再试。'
const notReady = '兼容版还没有准备好。'
const cacheUnavailable = '兼容版缓存暂不可用，请联系管理员检查磁盘空间和目录设置。'
const ready: CompatibilityStatus = { state: 'ready', percent: 100 }
const idle: CompatibilityStatus = { state: 'idle' }
const unavailable = (message: string): CompatibilityStatus => ({ state: 'unavailable', message })

type Source = Awaited<ReturnType<Catalog['compatibilitySource']>>

function sourceKey(source: Source): string {
  const info = source.info
  return createHash('sha256').update(JSON.stringify([
    recipe, pathKey(source.path), info.dev.toString(), info.ino.toString(), info.size.toString(),
    info.mtimeNs.toString(), info.ctimeNs.toString(),
  ])).digest('hex')
}

interface Job {
  id: string
  key: string
  source: Source
  status: CompatibilityStatus
}

interface Failure {
  status: CompatibilityStatus
  retryAt: number
  attempts: number
}

export function createCompatibility(catalog: Pick<Catalog, 'compatibilitySource'>, config: LibraryConfig) {
  const queue: Job[] = []
  const jobs = new Map<string, Job>()
  const failures = new Map<string, Failure>()
  const readers = new Map<string, number>()
  const stopping = new AbortController()
  let worker: Promise<void> | undefined
  let missingTool: { status: CompatibilityStatus; retryAt: number } | undefined

  async function demand(id: string) {
    const source = await catalog.compatibilitySource(id)
    return { id, source, key: sourceKey(source) }
  }

  async function currentSource(job: Pick<Job, 'id' | 'key'>): Promise<void> {
    if (stopping.signal.aborted || (await demand(job.id)).key !== job.key) throw new LibraryError(404, changed)
  }

  async function convert(job: Job): Promise<void> {
    let temp: string | undefined
    try {
      await currentSource(job)
      const directory = await cacheDirectory(config.dbPath, job.source.root, true)
      if (!directory) throw new LibraryError(503, cacheUnavailable)
      const target = variantPath(directory, job.key)
      if (await hasVariant(target)) {
        failures.delete(job.key)
        return
      }
      const outputLimit = await reserveSpace(directory, job.source.size, key => readers.has(key))
      if (outputLimit < minimumOutputSpace) throw new TranscodeError('缓存磁盘空间不足，暂时无法生成兼容版。')
      temp = join(directory, `compat-${randomUUID()}.part`)
      await currentSource(job)
      await encodeCompatibility({
        config, sourcePath: job.source.path, targetPath: temp, cacheDirectory: directory, outputLimit, signal: stopping.signal,
        checkSource: () => currentSource(job),
        progress(percent) {
          if (percent > (job.status.percent ?? -1)) job.status = { state: 'processing', percent }
        },
      })
      if (stopping.signal.aborted || await cacheDirectory(config.dbPath, job.source.root) !== directory) {
        throw new LibraryError(503, cacheUnavailable)
      }
      await rename(temp, target)
      failures.delete(job.key)
    } catch (error) {
      if (stopping.signal.aborted) return
      const attempts = Math.min(4, 1 + (failures.get(job.key)?.attempts ?? 0))
      const retryAt = Date.now() + 15_000 * 2 ** (attempts - 1)
      const message = error instanceof TranscodeError ? error.message
        : error instanceof LibraryError && error.status === 404 ? changed : cacheUnavailable
      const status: CompatibilityStatus = error instanceof TranscodeError && error.toolUnavailable
        ? unavailable(message) : { state: 'failed', message }
      if (status.state === 'unavailable') missingTool = { status, retryAt }
      failures.delete(job.key)
      failures.set(job.key, { status, attempts, retryAt })
      if (failures.size > failureLimit) failures.delete(failures.keys().next().value!)
    } finally {
      if (temp) await unlink(temp).catch(() => {})
    }
  }

  function pump(): void {
    if (worker || stopping.signal.aborted) return
    worker = (async () => {
      while (queue.length && !stopping.signal.aborted) {
        const job = queue.shift()!
        job.status = { state: 'processing' }
        await convert(job)
        jobs.delete(job.key)
      }
    })().finally(() => {
      worker = undefined
      if (queue.length && !stopping.signal.aborted) pump()
    })
  }

  async function status(id: string, request = false): Promise<CompatibilityStatus> {
    const item = await demand(id)
    if (!config.compatibilityEnabled) return unavailable('服务器已关闭兼容版转换。')
    if (stopping.signal.aborted) return unavailable('服务器正在关闭，暂不能生成兼容版。')
    if (item.source.size > maxSourceBytes) return unavailable('原文件超过兼容版转换的大小限制。')
    try {
      const directory = await cacheDirectory(config.dbPath, item.source.root)
      if (directory && await hasVariant(variantPath(directory, item.key))) return ready
    } catch {
      return unavailable(cacheUnavailable)
    }
    const pending = jobs.get(item.key)
    if (pending) return pending.status
    const failure = failures.get(item.key)
    if (!request) return failure?.status ?? idle
    if (failure && failure.retryAt > Date.now()) return failure.status
    if (missingTool && missingTool.retryAt > Date.now()) return missingTool.status
    if (queue.length >= maxWaiting) return unavailable('兼容版转换队列已满，请稍后重试。')
    const job: Job = { ...item, status: { state: 'queued' } }
    jobs.set(item.key, job)
    queue.push(job)
    pump()
    return job.status
  }

  async function open(id: string) {
    const item = await demand(id)
    if (!config.compatibilityEnabled || stopping.signal.aborted) throw new LibraryError(404, notReady)
    const { key } = item
    readers.set(key, (readers.get(key) ?? 0) + 1)
    const release = () => {
      const count = readers.get(key) ?? 0
      if (count <= 1) readers.delete(key)
      else readers.set(key, count - 1)
    }
    let video: Awaited<ReturnType<typeof openVariant>> | undefined
    try {
      const directory = await cacheDirectory(config.dbPath, item.source.root)
      video = directory ? await openVariant(variantPath(directory, key)) : null
      if (!video) throw new LibraryError(404, notReady)
      await currentSource(item)
      return { ...video, name: basename(item.source.path), etagKey: `compatible-${key}`, release }
    } catch (error) {
      await video?.file.close().catch(() => {})
      release()
      if (error instanceof LibraryError) throw error
      throw new LibraryError(503, cacheUnavailable)
    }
  }

  async function close(): Promise<void> {
    stopping.abort()
    queue.length = 0
    await worker
    jobs.clear()
  }

  return { status, open, close }
}
