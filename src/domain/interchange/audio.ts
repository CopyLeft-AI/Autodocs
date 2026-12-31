// Ours
import { requireThat, uuid } from '../errors'
import type { Scrubber } from '../privacy'
import { json, record, source_id, text } from './fields'
import { utf8 } from './zip'

export interface AudioResource {
    id: string
    data: Uint8Array
    mime: string
    caption: string
    speaker?: string
    role?: 'interview' | 'followup'
    sourceId?: string
}
interface AudioEntry { transcript?: string; speaker?: string; role?: AudioResource['role']; sourceId?: string }
const formats = new Map([
    ['webm', 'audio/webm'], ['ogg', 'audio/ogg'], ['opus', 'audio/ogg'], ['wav', 'audio/wav'],
    ['mp3', 'audio/mpeg'], ['m4a', 'audio/mp4'], ['flac', 'audio/flac'],
])
export const MAX_AUDIO = 24 * 1024 * 1024
export const MAX_TRANSCRIPT = 200_000

/** Map the supported audio MIME labels to portable file extensions. */
export function extension(mime: string): string | undefined {
    const normalized = mime.split(';', 1)[0].trim().toLowerCase()
    for (const [ext, allowed] of formats) if (normalized === allowed) return ext
}

/** Validate an audio header before serving the member through the application. */
export function audio_header(bytes: Uint8Array, mime: string): boolean {
    if (bytes.length < 12 || bytes.length > MAX_AUDIO) return false
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    switch (mime) {
        case 'audio/webm': return buffer.readUInt32BE(0) === 0x1a45dfa3
        case 'audio/ogg': return buffer.toString('ascii', 0, 4) === 'OggS' && bytes[4] === 0
        case 'audio/wav': return has_wave_audio(buffer)
        case 'audio/mpeg': return buffer.toString('ascii', 0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)
        case 'audio/mp4': return buffer.toString('ascii', 4, 8) === 'ftyp'
        case 'audio/flac': return buffer.toString('ascii', 0, 4) === 'fLaC'
        default: return false
    }
}

/** Require bounded RIFF chunks with a format description and actual audio data. */
function has_wave_audio(buffer: Buffer): boolean {
    if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') return false
    const end = buffer.readUInt32LE(4) + 8
    if (end > buffer.length) return false
    let format = false, data = false, offset = 12
    for (; offset + 8 <= end;) {
        const tag = buffer.toString('ascii', offset, offset + 4)
        const size = buffer.readUInt32LE(offset + 4)
        offset += 8 + size + size % 2
        if (offset > end) return false
        if (tag === 'fmt ' && size >= 16) format = true
        if (tag === 'data' && size) data = true
    }
    return offset === end && format && data
}

/** Check that the transcript supplies at least one spoken segment and its time. */
export function timestamped(caption: string): boolean {
    if (!caption || caption.length > MAX_TRANSCRIPT) return false
    const input = caption.trim()
    if (input.startsWith('{') || input.startsWith('[') && /^[\s]*\[\s*\{/.test(input)) {
        try {
            const parsed = json(input)
            const segments = Array.isArray(parsed) ? parsed : record(parsed)?.segments
            return Array.isArray(segments) && segments.length > 0 && segments.every(value => {
                const segment = record(value)
                return segment && typeof segment.start === 'number' && Number.isFinite(segment.start) && segment.start >= 0 &&
                    typeof segment.end === 'number' && Number.isFinite(segment.end) && segment.end >= segment.start &&
                    typeof segment.text === 'string' && segment.text.trim().length > 0
            })
        } catch { return false }
    }
    const clock = '(?:\\d{1,3}:)?[0-5]?\\d:[0-5]\\d(?:[.,]\\d{1,3})?'
    const inline = new RegExp('^\\s*\\[(' + clock + ')(?:\\s*-->\\s*(' + clock + '))?\\]\\s*\\S', 'm')
    const block = new RegExp('^(' + clock + ')\\s+-->\\s+(' + clock + ')[^\\r\\n]*\\r?\\n([^\\r\\n]+)', 'm')
    const match = input.match(inline) ?? input.match(block)
    if (!match) return false
    const seconds = (value: string): number => value.replace(',', '.').split(':').reduce((total, part) => total * 60 + Number(part), 0)
    return (!match[3] || Boolean(match[3].trim())) && (!match[2] || seconds(match[1]) <= seconds(match[2]))
}

/** Load each audio member and its paired transcript, using new IDs for local storage. */
export function read_audio(files: Record<string, Uint8Array>, manifest: unknown, mask: Scrubber): {clips: AudioResource[]; links: Map<string, string>; incomplete: string[]} {
    const declared = read_manifest(manifest, files, mask)
    const audio = new Map<string, AudioResource>()
    const links = new Map<string, string>()
    const incomplete: string[] = []
    const transcript_paths = new Set<string>()
    const id_counts = new Map<string, number>()
    for (const [name, bytes] of Object.entries(files)) {
        const match = /^(.+)\.([a-z0-9]+)$/i.exec(name)
        if (!match) continue
        const mime = formats.get(match[2].toLowerCase())
        if (!mime) continue
        const stem = match[1]
        requireThat(!audio.has(stem) && audio_header(bytes, mime), 'Invalid or duplicate interview audio member')
        const local = uuid(), foreign = stem.split('/').at(-1)!
        const entry = declared.get(name)
        const fixed = entry?.transcript
        const captions = fixed ? [fixed] : ['txt', 'vtt', 'srt', 'json'].map(ext => stem + '.' + ext).filter(path => files[path])
        const transcript = captions[0]
        requireThat(captions.length <= 1 && (!transcript || files[transcript].length <= MAX_TRANSCRIPT * 4), 'Invalid interview transcript members')
        if (transcript) {
            requireThat(!transcript_paths.has(transcript), 'An interview transcript cannot be shared between audio clips')
            transcript_paths.add(transcript)
        }
        const caption = transcript ? text(utf8(files[transcript]), mask, MAX_TRANSCRIPT) : ''
        if (!timestamped(caption)) incomplete.push('Every interview clip needs a timestamped transcript')
        audio.set(stem, { id: local, data: bytes, mime, caption, speaker: entry?.speaker, role: entry?.role, sourceId: entry?.sourceId })
        links.set(stem, local)
        id_counts.set(foreign, (id_counts.get(foreign) ?? 0) + 1)
    }
    for (const [stem, clip] of audio) {
        const foreign = stem.split('/').at(-1)!
        const unique = id_counts.get(foreign) === 1
        if (unique) links.set(foreign, clip.id)
        clip.sourceId ??= source_id(unique ? foreign : stem, mask) || undefined
    }
    return { clips: [...audio.values()], links, incomplete: [...new Set(incomplete)] }
}

/** Validate optional interview labels and explicit audio/transcript pairings. */
function read_manifest(value: unknown, files: Record<string, Uint8Array>, mask: Scrubber): Map<string, AudioEntry> {
    const manifest = new Map<string, AudioEntry>()
    if (value === undefined) return manifest
    requireThat(Array.isArray(value) && value.length <= 200, 'Invalid interview manifest')
    for (const sample of value) {
        const row = record(sample)
        const file = row?.file, transcript = row?.transcript, role = row?.role
        requireThat(typeof file === 'string' && files[file] && !manifest.has(file) && formats.has((file.split('.').at(-1) ?? '').toLowerCase()),
            'Invalid or missing interview audio member')
        requireThat(transcript === undefined || typeof transcript === 'string' && /\.(?:txt|vtt|srt|json)$/i.test(transcript) &&
            files[transcript] && !['review.json', 'session.yaml'].includes(transcript), 'Invalid or missing interview transcript')
        requireThat(role === undefined || role === 'interview' || role === 'followup', 'Invalid interview recording role')
        requireThat(row?.speaker === undefined || typeof row.speaker === 'string', 'Invalid interview speaker label')
        manifest.set(file, { transcript, speaker: text(row?.speaker, mask, 500).trim() || undefined, role,
            sourceId: source_id(row?.sourceId, mask) || undefined })
    }
    return manifest
}
