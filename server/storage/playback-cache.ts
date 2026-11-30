import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, statfs, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { errorCode, LibraryError } from '../domain/errors.ts'
import { isMissing, pathKey, within } from './paths.ts'

const folderName = '.night-library-compatible'
const variantName = /^compat-([a-f0-9]{64})\.mp4$/
const tempName = /^compat-[a-f0-9-]{36}\.part$/
const cacheLimit = 32 * 1024 ** 3
const maxVariants = 512
const maxAge = 30 * 24 * 60 * 60_000
const orphanAge = 6 * 60 * 60_000 // longer than any conversion can run
export const variantLimit = 8 * 1024 ** 3
export const diskReserve = 512 * 1024 ** 2

const cacheUnavailable = () => new LibraryError(503, '兼容版缓存暂不可用，请联系管理员检查磁盘空间和目录设置。')

export async function cacheDirectory(dbPath: string, mediaRoot: string, create = false): Promise<string | null> {
  const database = await realpath(resolve(dbPath))
  const path = join(dirname(database), folderName)
  if (pathKey(path) === pathKey(mediaRoot) || within(mediaRoot, path) || within(path, mediaRoot)) throw cacheUnavailable()
  if (create) {
    try { await mkdir(path, { mode: 0o700 }) } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error
    }
  }
  try {
    const info = await lstat(path)
    if (!info.isDirectory() || info.isSymbolicLink() || pathKey(await realpath(path)) !== pathKey(path)) throw cacheUnavailable()
    return path
  } catch (error) {
    if (isMissing(error) && !create) return null
    throw error
  }
}

export const variantPath = (directory: string, key: string) => join(directory, `compat-${key}.mp4`)

async function variantInfo(path: string) {
  try {
    const info = await lstat(path)
    return info.isFile() && !info.isSymbolicLink() && info.size > 0 && info.size < variantLimit ? info : null
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
}

export const hasVariant = async (path: string) => Boolean(await variantInfo(path))

export async function openVariant(path: string) {
  const before = await variantInfo(path)
  if (!before) return null
  try {
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const info = await file.stat()
      if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino
        || info.mtimeMs !== before.mtimeMs || info.size !== before.size) {
        await file.close()
        return null
      }
      // Record reuse without changing the mtime sent to range readers. This also
      // works on filesystems which do not update atime on reads.
      if (info.atimeMs < Date.now() - 60 * 60_000) await file.utimes(new Date(), info.mtime).catch(() => {})
      return { file, size: info.size, mtime: Math.trunc(info.mtimeMs) }
    } catch (error) {
      await file.close().catch(() => {})
      throw error
    }
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
}

export async function freeBytes(directory: string): Promise<number> {
  const info = await statfs(directory, { bigint: true })
  return Number(info.bavail * info.bsize)
}

// Only names owned by the playback cache are considered. Pruning is done by the
// single worker before starting a conversion, never by a status or range read.
export async function reserveSpace(directory: string, sourceBytes: number, pinned: (key: string) => boolean): Promise<number> {
  const live: { path: string; size: number; usedAt: number; key: string }[] = []
  const now = Date.now()
  let used = 0
  let removed = 0
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    const key = variantName.exec(entry.name)?.[1]
    if (!key && !tempName.test(entry.name)) continue
    const path = join(directory, entry.name)
    let info
    try { info = await lstat(path) } catch (error) {
      if (isMissing(error)) continue
      throw error
    }
    if (!info.isFile() || info.isSymbolicLink()) continue
    used += info.size
    if (key) live.push({ path, size: info.size, usedAt: Math.max(info.atimeMs, info.mtimeMs), key })
    else if (info.mtimeMs < now - orphanAge && await remove(path)) removed += info.size
  }
  let free = await freeBytes(directory)
  let count = live.length
  // Small clips do not need to evict gigabytes of useful renditions; the actual
  // output is still capped by all the free space/quota left after pruning.
  const desired = Math.min(variantLimit, Math.max(64 * 1024 ** 2, sourceBytes * 2))
  used -= removed
  for (const item of live.sort((a, b) => a.usedAt - b.usedAt)) {
    if (pinned(item.key)) continue
    if (item.usedAt > now - maxAge && count < maxVariants && used + desired <= cacheLimit && free >= diskReserve + desired) break
    if (await remove(item.path)) {
      used -= item.size
      free += item.size
      count--
    }
  }
  if (count >= maxVariants) return 0
  return Math.floor(Math.min(variantLimit, cacheLimit - used, (await freeBytes(directory)) - diskReserve))
}

async function remove(path: string): Promise<boolean> {
  try { await unlink(path); return true } catch { return false }
}
