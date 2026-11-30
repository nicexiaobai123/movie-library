import type { FileHandle } from 'node:fs/promises'
import { extname } from 'node:path'
import { isMp4Name } from './paths.ts'

/** Picks the container check that matches the file name. */
export async function validVideo(file: FileHandle, size: number, name: string): Promise<boolean> {
  return isMp4Name(name) ? validMp4(file, size) : validMatroska(file, size)
}

/** Duration for either container, read from headers without decoding a frame. */
export async function readVideoDuration(file: FileHandle, size: number, name: string): Promise<number | null> {
  return isMp4Name(name) ? readDuration(file, size) : readMatroskaDuration(file, size)
}

export async function validMp4(file: FileHandle, size: number): Promise<boolean> {
  // Inspect only top-level box headers. This is not a decoder or codec check.
  let offset = 0
  let ftyp = false
  let moov = false
  let mdat = false
  const header = Buffer.alloc(16)
  for (let i = 0; i < 128 && offset + 8 <= size; i++) {
    if ((await file.read(header, 0, 8, offset)).bytesRead !== 8) return false
    const type = header.toString('ascii', 4, 8)
    let length = header.readUInt32BE(0)
    let headerLength = 8
    if (length === 1) {
      if ((await file.read(header, 8, 8, offset + 8)).bytesRead !== 8) return false
      const large = header.readBigUInt64BE(8)
      if (large > BigInt(Number.MAX_SAFE_INTEGER)) return false
      length = Number(large)
      headerLength = 16
    } else if (length === 0) length = size - offset
    if (length < headerLength || offset + length > size) return false
    if (type === 'ftyp' && length >= headerLength + 8) ftyp = true
    if (type === 'moov' && length > headerLength) moov = true
    if (type === 'mdat' && length > headerLength) mdat = true
    if (ftyp && moov && mdat) return true
    offset += length
  }
  return false
}

/**
 * Reads the duration from the movie header (`moov/mvhd`) without decoding the
 * video, so no FFmpeg is needed. Returns null when the box cannot be found.
 */
export async function readDuration(file: FileHandle, size: number): Promise<number | null> {
  const header = Buffer.alloc(16)
  let offset = 0
  // Find `moov` among the top-level boxes first.
  for (let i = 0; i < 128 && offset + 8 <= size; i++) {
    if ((await file.read(header, 0, 8, offset)).bytesRead !== 8) return null
    const type = header.toString('ascii', 4, 8)
    let length = header.readUInt32BE(0)
    let headerLength = 8
    if (length === 1) {
      if ((await file.read(header, 8, 8, offset + 8)).bytesRead !== 8) return null
      const large = header.readBigUInt64BE(8)
      if (large > BigInt(Number.MAX_SAFE_INTEGER)) return null
      length = Number(large)
      headerLength = 16
    } else if (length === 0) length = size - offset
    if (length < headerLength || offset + length > size) return null
    if (type === 'moov') return readMvhd(file, offset + headerLength, length - headerLength)
    offset += length
  }
  return null
}

// `mvhd` sits directly inside `moov` and holds timescale + duration.
async function readMvhd(file: FileHandle, start: number, span: number): Promise<number | null> {
  const header = Buffer.alloc(8)
  let offset = start
  const end = start + span
  for (let i = 0; i < 64 && offset + 8 <= end; i++) {
    if ((await file.read(header, 0, 8, offset)).bytesRead !== 8) return null
    const type = header.toString('ascii', 4, 8)
    let length = header.readUInt32BE(0)
    let headerLength = 8
    if (length === 1) {
      const largeBuffer = Buffer.alloc(8)
      if ((await file.read(largeBuffer, 0, 8, offset + 8)).bytesRead !== 8) return null
      const large = largeBuffer.readBigUInt64BE(0)
      if (large > BigInt(Number.MAX_SAFE_INTEGER)) return null
      length = Number(large)
      headerLength = 16
    } else if (length === 0) length = end - offset
    if (length < headerLength || offset + length > end) return null
    if (type === 'mvhd') {
      // version(1) + flags(3) then either 32-bit or 64-bit timescale/duration.
      const body = Buffer.alloc(Math.min(length - headerLength, 32))
      if ((await file.read(body, 0, body.length, offset + headerLength)).bytesRead < 20) return null
      const version = body.readUInt8(0)
      let timescale: number
      let units: number
      if (version === 1) {
        if (body.length < 28) return null
        timescale = body.readUInt32BE(20)
        const high = body.readUInt32BE(24)
        const low = body.length >= 32 ? body.readUInt32BE(28) : 0
        units = high * 2 ** 32 + low
      } else {
        timescale = body.readUInt32BE(12)
        units = body.readUInt32BE(16)
      }
      if (!timescale) return null
      const seconds = units / timescale
      return Number.isFinite(seconds) && seconds > 0 ? seconds : null
    }
    offset += length
  }
  return null
}

/**
 * Matroska is an EBML document: an `EBML` header, then a segment whose header
 * carries an unknown length for a file that is still being written. Only the
 * top-level structure is checked here, never a codec.
 */
export async function validMatroska(file: FileHandle, size: number): Promise<boolean> {
  const head = Buffer.alloc(4)
  if ((await file.read(head, 0, 4, 0)).bytesRead !== 4) return false
  if (!head.equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return false
  const segment = await findMatroskaSegment(file, size)
  // A segment header with a known length must have arrived; its payload may still
  // be growing, which is exactly what an in-progress download looks like.
  return segment !== null
}

interface MatroskaSegment { start: number; end: number }

// Walks the top-level EBML elements until the Segment (0x18538067) is found.
async function findMatroskaSegment(file: FileHandle, size: number): Promise<MatroskaSegment | null> {
  const voice = Buffer.alloc(12)
  let offset = 0
  for (let i = 0; i < 64 && offset + 2 <= size; i++) {
    const read = (await file.read(voice, 0, Math.min(voice.length, size - offset), offset)).bytesRead
    if (read < 2) return null
    const id = readMatroskaId(voice, read)
    if (!id) return null
    const lengthInfo = readMatroskaLength(voice, id.bytes, read)
    if (!lengthInfo) return null
    const headerLength = id.bytes + lengthInfo.bytes
    if (headerLength > read) return null
    if (id.value === 0x18538067) {
      const end = lengthInfo.unknown ? size : offset + headerLength + lengthInfo.value
      return { start: offset + headerLength, end: Math.min(end, size) }
    }
    if (lengthInfo.unknown) return null
    offset += headerLength + lengthInfo.value
  }
  return null
}

function readMatroskaId(buffer: Buffer, available: number): { value: number; bytes: number } | null {
  const first = buffer[0]!
  let bytes = 1
  while (bytes <= 4 && !(first & (0x80 >> (bytes - 1)))) bytes++
  if (bytes > 4 || bytes > available) return null
  let value = 0
  for (let i = 0; i < bytes; i++) value = value * 256 + buffer[i]!
  return { value, bytes }
}

// The length field drops its marker bit; all-ones means "unknown size", which is
// legal only for a few elements — the Segment being the one that matters here.
function readMatroskaLength(buffer: Buffer, start: number, available: number): { value: number; bytes: number; unknown: boolean } | null {
  if (start >= available) return null
  const first = buffer[start]!
  let bytes = 1
  while (bytes <= 8 && !(first & (0x80 >> (bytes - 1)))) bytes++
  if (bytes > 8 || start + bytes > available) return null
  let value = first & (0xff >> bytes)
  let unknown = value === (0xff >> bytes)
  for (let i = 1; i < bytes; i++) {
    const byte = buffer[start + i]!
    value = value * 256 + byte
    if (byte !== 0xff) unknown = false
  }
  return { value, bytes, unknown }
}

/**
 * Duration comes from the Segment > Info > Duration element (a float in
 * TimestampScale units, which default to one millisecond), so the timecode
 * scale has to be divided out before it can be shown as seconds. Missing
 * metadata is not an error: the entry is still playable, it just has no runtime.
 */
export async function readMatroskaDuration(file: FileHandle, size: number): Promise<number | null> {
  const segment = await findMatroskaSegment(file, size)
  if (!segment) return null
  const info = await findMatroskaChild(file, size, segment.start, 0x1549a966, 4)
  if (!info) return null
  const infoHead = await readMatroskaHeader(file, size, info.start)
  if (!infoHead || infoHead.id !== 0x1549a966 || infoHead.unknown) return null
  let offset = info.start + infoHead.headerLength
  const end = Math.min(segment.end, offset + Math.max(0, Math.min(infoHead.value, 1024 * 1024)))
  let scale = 1_000_000
  let duration: number | null = null
  for (let i = 0; i < 64; i++) {
    const child = await readMatroskaHeader(file, end, offset)
    if (!child || child.unknown || offset + child.headerLength + child.value > end) break
    const body = offset + child.headerLength
    if (child.id === 0x2ad7b1) scale = (await readMatroskaUnsigned(file, body, child.value)) ?? scale
    else if (child.id === 0x4489) duration = await readMatroskaFloat(file, body, child.value)
    offset = body + child.value
  }
  if (duration === null || !Number.isFinite(scale) || scale <= 0) return null
  const seconds = duration * scale / 1e9
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null
}

async function findMatroskaChild(file: FileHandle, size: number, start: number, id: number, limit: number) {
  let offset = start
  for (let i = 0; i < limit; i++) {
    const head = await readMatroskaHeader(file, size, offset)
    if (!head) return null
    if (head.id === id) return { start: offset }
    if (head.unknown) return null
    offset += head.headerLength + head.value
  }
  return null
}

async function readMatroskaHeader(file: FileHandle, size: number, offset: number) {
  if (offset + 2 > size) return null
  const buffer = Buffer.alloc(12)
  const read = (await file.read(buffer, 0, Math.min(buffer.length, size - offset), offset)).bytesRead
  if (read < 2) return null
  const id = readMatroskaId(buffer, read)
  if (!id) return null
  const length = readMatroskaLength(buffer, id.bytes, read)
  if (!length) return null
  return {
    id: id.value,
    value: length.value,
    unknown: length.unknown,
    headerLength: id.bytes + length.bytes,
  }
}

async function readMatroskaUnsigned(file: FileHandle, offset: number, length: number): Promise<number | null> {
  if (length < 1 || length > 8) return null
  const buffer = Buffer.alloc(length)
  if ((await file.read(buffer, 0, length, offset)).bytesRead !== length) return null
  let value = 0
  for (const byte of buffer) value = value * 256 + byte
  return value > 0 ? value : null
}

async function readMatroskaFloat(file: FileHandle, offset: number, length: number): Promise<number | null> {
  if (length !== 4 && length !== 8) return null
  const buffer = Buffer.alloc(length)
  if ((await file.read(buffer, 0, length, offset)).bytesRead !== length) return null
  const value = length === 8 ? buffer.readDoubleBE(0) : buffer.readFloatBE(0)
  return Number.isFinite(value) && value > 0 ? value : null
}

const images = new Map([['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.png', 'image/png'], ['.webp', 'image/webp']])
export const posterMime = (path: string): string | undefined => images.get(extname(path).toLowerCase())

export async function verifyPoster(file: FileHandle, path: string): Promise<string | null> {
  const type = posterMime(path)
  const bytes = Buffer.alloc(12)
  if (!type || (await file.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length) return null
  const valid = (
    (type === 'image/jpeg' && bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])))
    || (type === 'image/png' && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')))
    || (type === 'image/webp' && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP')
  )
  return valid ? type : null
}
