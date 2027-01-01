import {echoLocations} from '../../shared-types/echo'
// Ours
import type { Frame, Layer, Note, Recording, Revision, Session, Step } from '../../shared-types/records'
import { requireThat } from './errors'
import { Scrubber } from './privacy'
import { annotation, read_annotations, write_annotations } from './interchange/annotations'
import { bounded, color, json, MAX_ROWS, MAX_TIME, number, record, terminal_text, text, time } from './interchange/fields'
import { context_mark, extract, recording_exit } from './interchange/terminal-steps'

export { extract, annotation }
export { layer } from './interchange/annotations'
export const parseJson = json

export interface Imported {
    recording: Recording
    layers: Layer[]
    notes: Note[]
    steps: Step[]
    title: string
    history?: Revision[]
    provenance?: Session['provenance']
    warnings?: string[]
    annotated?: boolean
    noteRefs?: Map<string, string | undefined>
    stepRefs?: Map<string, Step | undefined>
}

/** Read an object where the protocol requires a record. */
export function object(value: unknown): Record<string, unknown> {
    const result = record(value)
    requireThat(result, 'Expected an object')
    return result
}

/** Validate the renderer dimensions before allocating a terminal. */
export function dimensions(width: unknown, height: unknown): {width: number; height: number} {
    requireThat(typeof width === 'number' && Number.isInteger(width) && width > 0 && width <= 1000 &&
        typeof height === 'number' && Number.isInteger(height) && height > 0 && height <= 500, 'Invalid terminal dimensions')
    return { width, height }
}

/** Validate a frame and normalize relative offsets to absolute seconds. */
export function frame(value: unknown, previous: number, relative = false): Frame {
    requireThat(Array.isArray(value) && value.length >= 2 && typeof value[0] === 'number' &&
        Number.isFinite(value[0]) && value[0] >= 0, 'Invalid terminal event')
    const [, type, payload] = value
    requireThat(type === 'o' || type === 'i' || type === 'r' || type === 'm' || type === 'x', 'Invalid terminal event')
    const data = type === 'm' && payload === undefined ? '' : type === 'x' && Number.isInteger(payload) ? String(payload) : payload
    requireThat(typeof data === 'string', 'Invalid terminal event data')
    const at = (relative ? previous : 0) + value[0]
    requireThat(at >= previous && at < MAX_TIME, 'Events must use ascending recording times')
    if (type === 'r') {
        const resize = /^(\d+)x(\d+)$/.exec(data)
        requireThat(resize, 'Invalid terminal dimensions')
        dimensions(Number(resize[1]), Number(resize[2]))
    }
    if (type === 'x') requireThat(/^-?\d{1,10}$/.test(data), 'Invalid terminal exit status')
    return [at, type, data]
}

/** Scrub across adjacent output chunks without moving surviving text across time boundaries. */
export function sanitize(frames: Frame[], mask: Scrubber): Frame[] {
    const out: Frame[] = []
    let pending: Frame[] = []
    let size = 0
    let tail = '', private_key = false, redact_continuation = false
    const flush = (): void => {
        if (!pending.length) return
        const output = pending.filter(item => item[1] === 'o')
        const joined = output.map(item => item[2]).join('')
        const clean = redact_continuation ? '[PRIVATE]\r\n' : terminal_text(joined, mask)
        if (clean !== joined) {
            // A replacement across multiple frames cannot safely be assigned to an earlier time.
            out.push([pending[0][0], 'o', output.length === 1 ? clean : '[PRIVATE]\r\n'])
            for (const other of pending) if (other[1] !== 'o') out.push(other)
        } else for (const original of pending) out.push(original)
        pending = []
        size = 0
        redact_continuation = private_key
    }
    for (const item of frames) {
        const [at, type, data] = item
        if (type === 'i') continue
        if (type !== 'o') {
            // Metadata can arrive between two pieces of the same terminal line.
            const event: Frame = [at, type, type === 'm' ? mask.text(data) : data]
            if (pending.length) pending.push(event)
            else out.push(event)
            if (type === 'x' || pending.length >= 32_768) flush()
            continue
        }
        pending.push(item)
        size += data.length
        const search = tail + data
        for (const key of search.matchAll(/-----(BEGIN|END) [^\r\n]{0,120}PRIVATE KEY-----/g)) {
            if (key.index + key[0].length > tail.length) private_key = key[1] === 'BEGIN'
        }
        tail = search.slice(-160)
        if ((!private_key && data.endsWith('\n')) || size >= 262_144 || pending.length >= 32_768) flush()
    }
    flush()
    return out
}

/** Validate color metadata before passing it on to terminal players. */
function read_theme(value: unknown): Recording['theme'] {
    const theme = record(value)
    const fg = color(theme?.fg), bg = color(theme?.bg)
    if (!fg || !bg || typeof theme?.palette !== 'string') return
    const colors = theme.palette.split(':')
    if ((colors.length === 8 || colors.length === 16) && colors.every(item => color(item))) return { fg, bg, palette: theme.palette }
}

/** Normalize asciicast v1 delays, v2 absolute timestamps, and v3 event intervals. */
export function readCast(source: string, mask = new Scrubber()): Imported {
    const body = source.replace(/^\uFEFF/, '').trim()
    bounded(body)
    const newline = body.indexOf('\n')
    let header: Record<string, unknown>
    try { header = object(json(newline < 0 ? body : body.slice(0, newline))) }
    catch { header = object(json(body)) }
    const version = number(header.version)
    requireThat(version === 1 || version === 2 || version === 3, 'Supported recording versions are 1, 2 and 3')
    const term = version === 3 ? object(header.term) : header
    const dims = dimensions(term.cols ?? term.width, term.rows ?? term.height)
    let at = 0, count = 0, ignored = 0
    const captured: Frame[] = []
    const add = (value: unknown): void => {
        requireThat(++count <= MAX_ROWS, 'Recording contains too many terminal events')
        if (version !== 1 && Array.isArray(value) && typeof value[1] === 'string' && !['i', 'o', 'r', 'm', 'x'].includes(value[1])) {
            const event = frame([value[0], 'm', ''], at, version !== 2)
            at = event[0]
            ignored++
            return
        }
        const event = frame(value, at, version !== 2)
        at = event[0]
        captured.push(event)
    }
    if (version === 1) {
        requireThat(Array.isArray(header.stdout), 'Missing version 1 output')
        for (const row of header.stdout) {
            requireThat(Array.isArray(row), 'Invalid version 1 output row')
            add([row[0], 'o', row[1]])
        }
    } else if (newline >= 0) {
        for (const match of body.matchAll(/[^\n]+/g)) {
            if (match.index < newline) continue
            const line = match[0].trim()
            if (line && !(version === 3 && line.startsWith('#'))) add(json(line))
        }
    }
    const frames = sanitize(captured, mask)
    const { layers, notes, warnings, noteRefs } = read_annotations(header, mask)
    const annotated = notes.length > 0
    const markers = new Set(notes.map(note => JSON.stringify([note.start, note.end, note.kind, note.text])))
    for (const [at, type, label] of frames) {
        if ((type !== 'm' && type !== 'x') || type === 'm' && context_mark(label)) continue
        const ended = type === 'x' || recording_exit.test(label)
        const kind = ended ? 'session-exit' : /^(?:Capture paused|Capture resumed|Private interval (?:started|ended)|Recording ended while )/.test(label) ? 'interruption' : 'discovery'
        const description = type === 'x' ? 'Recording shell exit status ' + label : label || 'Recording marker'
        if (!markers.has(JSON.stringify([at, at, kind, description]))) {
            notes.push({ ...annotation(layers[0].id, at, at, description), kind })
        }
    }
    const duration = notes.reduce((end, note) => Math.max(end, note.end), Math.max(at, time(header.duration) ?? 0))
    const title = text(header.title, mask, 500).trim()
    const recording: Recording = { ...dims, version, duration, frames, masked: mask.count, timestamp: number(header.timestamp),
        theme: read_theme(term.theme), idleTimeLimit: time(header.idle_time_limit) }
    const echoes=echoLocations(captured,frames)
    if(echoes.length)recording.echoes=echoes
    if (header.autodocs_reconstructed === true) recording.reconstructed = true
    if (ignored) warnings.push(`Skipped ${ignored} unrecognized terminal events`)
    return { recording, layers, notes, steps: extract(recording), title, warnings, annotated, noteRefs }
}

/** Emit a player-compatible recording and optional nested LibreCode annotations. */
export function writeCast(recording: Recording, title: string, notes?: Note[], layers: Layer[] = []): string {
    const header = {
        version: 2, width: recording.width, height: recording.height, title,
        timestamp: recording.timestamp, duration: recording.duration,
        theme: recording.theme, idle_time_limit: recording.idleTimeLimit,
        autodocs_reconstructed: recording.reconstructed || undefined,
        librecode_annotations: notes ? write_annotations(notes, layers) : undefined,
    }
    return [JSON.stringify(header), ...recording.frames.map(item => JSON.stringify(item))].join('\n') + '\n'
}

/** Escape the restricted XML representation used by the legacy exporter. */
export function xml(source: string): string {
    return source.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
        .replaceAll('\x1b', '\\u001b').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '')
}
