// External
import { Inflate } from 'fflate'
// Ours
import { Problem, requireThat } from '../errors'
import { MAX_BYTES } from './fields'

export const MAX_FILES = 200
const ZIP_END = 0x06054b50
const ZIP_DIRECTORY = 0x02014b50
const ZIP_ENTRY = 0x04034b50
const ZIP_DESCRIPTOR = 0x08074b50
interface Member { name: string; start: number; end: number; size: number; checksum: number; method: number }

/** Decode UTF-8 members without accepting concealed replacement characters in filenames. */
export function utf8(bytes: Uint8Array): string {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
    catch { throw new Problem(400, 'Archive contains invalid UTF-8') }
}

/** Abort inflation as soon as the member exceeds the declared output size. */
function expand(data: Uint8Array, size: number): Uint8Array {
    const expanded = new Uint8Array(size)
    let written = 0
    const inflater = new Inflate(chunk => {
        requireThat(written + chunk.length <= size, 'ZIP member exceeds its declared size')
        expanded.set(chunk, written)
        written += chunk.length
    })
    try {
        requireThat(data.length, 'Empty compressed ZIP member')
        for (let offset = 0; offset < data.length; offset += 8192) {
            const end = Math.min(offset + 8192, data.length)
            inflater.push(data.subarray(offset, end), end === data.length)
        }
    } catch (error) {
        if (error instanceof Problem) throw error
        throw new Problem(400, 'Invalid compressed ZIP member')
    }
    requireThat(written === size, 'ZIP member failed its integrity check')
    return expanded
}

/** Validate every ZIP member before decompressing it into explicitly bounded memory. */
export function archive(source: string): Record<string, Uint8Array> {
    const encoded = source.trim()
    requireThat(encoded.length > 0 && encoded.length % 4 === 0 && encoded.length <= Math.ceil(MAX_BYTES / 3) * 4 &&
        /^[A-Za-z0-9+/]+={0,2}$/.test(encoded), 'Expected a base64-encoded session ZIP')
    const bytes = Buffer.from(encoded, 'base64')
    requireThat(bytes.length >= 22 && bytes.length <= MAX_BYTES, 'Invalid session ZIP size')
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const short = (offset: number): number => view.getUint16(offset, true)
    const long = (offset: number): number => view.getUint32(offset, true)
    const minimum = Math.max(0, bytes.length - 22 - 65535)
    let end = bytes.length - 22
    for (; end >= minimum; end--) {
        if (long(end) === ZIP_END && end + 22 + short(end + 20) === bytes.length) break
    }
    requireThat(end >= minimum && short(end + 4) === 0 && short(end + 6) === 0, 'Invalid session ZIP directory')
    const entries = short(end + 10)
    const directory = long(end + 16)
    requireThat(entries > 0 && entries <= MAX_FILES && entries === short(end + 8) && directory + long(end + 12) === end,
        'Invalid session ZIP directory')
    const files: Record<string, Uint8Array> = Object.create(null)
    const seen = new Set<string>()
    const segments: [number, number][] = []
    const members: Member[] = []
    let offset = directory, total = 0
    for (let index = 0; index < entries; index++) {
        requireThat(offset + 46 <= end && long(offset) === ZIP_DIRECTORY && short(offset + 34) === 0, 'Invalid ZIP member directory')
        const flags = short(offset + 8), method = short(offset + 10), checksum = long(offset + 16)
        const compressed = long(offset + 20), size = long(offset + 24), start = long(offset + 42)
        const name_length = short(offset + 28), extra_length = short(offset + 30), comment_length = short(offset + 32)
        const next = offset + 46 + name_length + extra_length + comment_length
        total += size
        requireThat(next <= end && name_length > 0 && name_length <= 512 && total <= MAX_BYTES &&
            (flags & ~0x080e) === 0 && (method === 0 || method === 8) && (method !== 0 || compressed === size), 'Unsupported ZIP member or size')
        const name = utf8(bytes.subarray(offset + 46, offset + 46 + name_length))
        const folder = name.endsWith('/')
        const normalized = name.replace(/\/$/, '').normalize('NFC').toLowerCase()
        requireThat(normalized.split('/').every(part => /^[\p{L}\p{M}\p{N}_ -][\p{L}\p{M}\p{N}_. -]*$/u.test(part) && !/[. ]$/.test(part)) &&
            !seen.has(normalized), 'Invalid or duplicate filename in ZIP')
        seen.add(normalized)
        const mode = (long(offset + 38) >>> 16) & 0xf000
        requireThat(mode === 0 || mode === (folder ? 0x4000 : 0x8000), 'ZIP contains a link or unsupported file type')
        requireThat(start + 30 <= directory && long(start) === ZIP_ENTRY && short(start + 6) === flags && short(start + 8) === method,
            'Invalid ZIP member header')
        requireThat(short(start + 26) === name_length && start + 30 + name_length <= directory &&
            bytes.subarray(start + 30, start + 30 + name_length).equals(bytes.subarray(offset + 46, offset + 46 + name_length)),
            'ZIP filenames do not agree')
        const data_start = start + 30 + name_length + short(start + 28)
        const data_end = data_start + compressed
        requireThat(data_end <= directory && (!folder || size === 0), 'ZIP member extends outside the archive')
        let entry_end = data_end
        if (flags & 8) {
            requireThat(data_end + 12 <= directory, 'Invalid ZIP member data descriptor')
            const descriptor = long(data_end) === ZIP_DESCRIPTOR && data_end + 16 <= directory && long(data_end + 4) === checksum
                ? data_end + 4 : data_end
            entry_end = descriptor + 12
            requireThat(long(descriptor) === checksum && long(descriptor + 4) === compressed && long(descriptor + 8) === size,
                'Invalid ZIP member data descriptor')
        } else requireThat(long(start + 14) === checksum && long(start + 18) === compressed && long(start + 22) === size,
            'ZIP member sizes do not agree')
        segments.push([start, entry_end])
        if (!folder) members.push({ name, start: data_start, end: data_end, size, checksum, method })
        offset = next
    }
    requireThat(offset === end, 'Invalid session ZIP directory')
    const sorted = segments.sort((a, b) => a[0] - b[0])
    requireThat(sorted.every((segment, index) => !index || sorted[index - 1][1] <= segment[0]), 'ZIP members overlap')
    for (const member of members) {
        const raw = bytes.subarray(member.start, member.end)
        const expanded = member.method === 8 ? expand(raw, member.size) : raw
        requireThat((Bun.hash.crc32(expanded) >>> 0) === member.checksum, 'ZIP member failed its integrity check')
        files[member.name] = expanded
    }
    requireThat(files['recording.asciinema']?.length && files['session.yaml']?.length, 'Expected recording.asciinema and session.yaml')
    return files
}
