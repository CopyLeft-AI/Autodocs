// External
import { strToU8, zipSync } from 'fflate'
// Ours
import type { Session } from '../../../shared-types/records'
import { writeCast } from '../cast'
import { Problem, requireThat } from '../errors'
import { hiddenKind, type Scrubber } from '../privacy'
import { audio_header, extension, MAX_TRANSCRIPT, timestamped, type AudioResource } from './audio'
import { write_events } from './events'
import { json, MAX_BYTES, record, text } from './fields'
import { MAX_FILES } from './zip'

export const MAX_YAML = 128 * 1024
export const MAX_REVIEW = 32 * 1024 * 1024
const SAFE_ID = /^[a-z\d][a-z\d_.-]{0,127}$/i

/** Check the required submission contents without claiming reviewed audio or a verified outcome. */
export function packageIssues(session: Session, clips: Pick<AudioResource, 'id' | 'caption' | 'mime' | 'speaker' | 'role'>[]): string[] {
    const issues: string[] = []
    if (!session.recording.frames.some(frame => frame[1] === 'o' && frame[2].length)) issues.push('The package needs a terminal recording')
    if (session.recording.reconstructed) issues.push('The original terminal recording is unavailable')
    if (!session.notes.some(note => !hiddenKind(note.kind) && note.text.trim())) issues.push('The terminal recording needs annotations')
    if (session.notes.some(note => hiddenKind(note.kind))) issues.push('Resolve private spans before submitting an archive')
    if (!clips.length) issues.push('Interview audio is required')
    const ids = new Set<string>()
    const interview = new Set<string>(), followup = new Set<string>()
    const roles = new Map<string, AudioResource['role']>()
    for (const clip of clips) {
        if (!extension(clip.mime)) issues.push('The package contains an unsupported audio type')
        if (!timestamped(clip.caption)) issues.push('Every interview clip needs a timestamped transcript')
        if (!SAFE_ID.test(clip.id) || ids.has(clip.id.toLowerCase())) issues.push('The package contains an invalid or duplicate audio ID')
        ids.add(clip.id.toLowerCase())
        const speaker = clip.speaker?.trim().toLowerCase()
        if (!speaker || (clip.role !== 'interview' && clip.role !== 'followup')) issues.push('Every audio clip needs a speaker label and recording role')
        if (speaker && clip.role === 'interview') interview.add(speaker)
        if (speaker && clip.role === 'followup') followup.add(speaker)
        roles.set(clip.id, clip.role)
    }
    if (interview.size < 2) issues.push('Record each of the two interview speakers separately and label their audio')
    const linked = session.questions.flatMap(question => question.clip ? [question.clip] : [])
    if (linked.some(id => !roles.has(id))) {
        issues.push('The package lacks audio linked from a follow-up question')
    }
    if (linked.some(id => roles.has(id) && roles.get(id) !== 'followup')) issues.push('Audio linked from follow-up questions needs the follow-up recording role')
    if ((linked.length || [...roles.values()].includes('followup')) && followup.size < 2) issues.push('Record both follow-up speakers separately and label their audio')
    return [...new Set(issues)]
}

/** Support optional external metadata while preventing YAML aliases and custom tags. */
export function read_yaml(raw: string): Record<string, unknown> {
    requireThat(Buffer.byteLength(raw) <= MAX_YAML, 'Session metadata exceeds import limits')
    requireThat(!/(?:^|[\s:[\]{},])(?:[&*!](?=[^\s[\]{},])|<<\s*:)|^%TAG\b/mu.test(raw),
        'Session metadata cannot use aliases, merges or custom tags')
    let flow_depth = 0
    for (const line of raw.split(/\r?\n/)) {
        requireThat(!/^\s{256}/.test(line), 'Session metadata exceeds nesting limits')
        const syntax = line.replace(/"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'/g, '')
        for (const token of syntax.matchAll(/[{}[\]]/g)) {
            flow_depth = Math.max(0, flow_depth + (token[0] === '[' || token[0] === '{' ? 1 : -1))
            requireThat(flow_depth <= 64, 'Session metadata exceeds nesting limits')
        }
    }
    let decoded: unknown
    try { decoded = Bun.YAML.parse(raw) }
    catch { throw new Problem(400, 'Invalid session metadata YAML') }
    const metadata = record(decoded)
    requireThat(metadata && (metadata.version === '2.0' || metadata.version === 2 || metadata.version === '2'), 'Unsupported session metadata version')
    requireThat(metadata.status === undefined || metadata.status === 'draft' || metadata.status === 'complete', 'Invalid archive completion status')
    return metadata
}

/** Use YAML-compatible JSON literals and escape tokens screened by the archive reader. */
function yaml_value(value: unknown): string {
    return JSON.stringify(value).replace(/[&*!<]/g, token => '\\u' + token.charCodeAt(0).toString(16).padStart(4, '0'))
}

/** Preserve structured environment or timed check values within the app's text fields. */
export function metadata_text(value: unknown, mask: Scrubber): string {
    if (typeof value === 'string') return text(value, mask)
    // Select scalars from bounded metadata instead of serializing arbitrary YAML structures.
    const fields = record(value)
    if (!fields) return ''
    const pairs: [string, string | number | boolean | null][] = []
    for (const [key, item] of Object.entries(fields).slice(0, 100)) {
        if (typeof item === 'string') pairs.push([text(key, mask, 500), text(item, mask)])
        else if (typeof item === 'number' && Number.isFinite(item) || typeof item === 'boolean' || item === null) pairs.push([text(key, mask, 500), item])
    }
    return JSON.stringify(Object.fromEntries(pairs))
}

/** Restore a structured check or environment previously read from session metadata. */
function structure(value: string): unknown {
    if (!value.startsWith('{')) return value
    try { return record(json(value)) ?? value }
    catch { return value }
}

/** Write the versioned LibreCode archive, with an explicit draft manifest if requested. */
export function packageSession(session: Session, clips: AudioResource[], draft = false): Uint8Array {
    const issues = packageIssues(session, clips)
    requireThat(draft || !issues.length, issues.join('. '), 409)
    const audio: Record<string, Uint8Array> = Object.create(null)
    const audio_manifest: {file: string; transcript: string; speaker?: string; role?: AudioResource['role']; sourceId?: string}[] = []
    const audio_ids = new Set<string>()
    for (const clip of clips) {
        const ext = extension(clip.mime)
        const mime = clip.mime.split(';', 1)[0].trim().toLowerCase()
        requireThat(ext && SAFE_ID.test(clip.id) && !audio_ids.has(clip.id.toLowerCase()) && audio_header(clip.data, mime),
            'The package contains invalid interview audio', 409)
        requireThat(clip.caption.length <= MAX_TRANSCRIPT, 'An interview transcript exceeds export limits', 409)
        audio_ids.add(clip.id.toLowerCase())
        const file = 'interviews/' + clip.id + '.' + ext
        const transcript = 'interviews/' + clip.id + '.txt'
        audio[file] = clip.data
        audio[transcript] = strToU8(clip.caption)
        audio_manifest.push({ file, transcript, speaker: clip.speaker?.trim() || undefined, role: clip.role, sourceId: clip.sourceId })
    }
    const metadata = {
        version: '2.0', status: draft ? 'draft' : 'complete', issues: draft && issues.length ? issues : undefined,
        title: session.title, project: session.project, mission: session.mission, plan: session.plan,
        tests: session.checks.map(structure), system: structure(session.environment), tags: session.tags,
        audio: audio_manifest.length ? audio_manifest : undefined,
        provenance: session.provenance ?? { id: session.id, source: session.source, consent: session.consent, license: session.license },
    }
    const yaml = Object.entries(metadata).filter(([, value]) => value !== undefined).map(([key, value]) => key + ': ' + yaml_value(value)).join('\n') + '\n'
    const review = JSON.stringify({ version: 1, layers: session.layers, notes: session.notes, steps: session.steps, history: session.history, questions: session.questions })
    requireThat(Buffer.byteLength(yaml) <= MAX_YAML && Buffer.byteLength(review) <= MAX_REVIEW, 'Session metadata exceeds export limits', 409)
    const files: Record<string, Uint8Array> = {
        'session.yaml': strToU8(yaml), 'recording.asciinema': strToU8(writeCast(session.recording, session.title, session.notes, session.layers)),
        'review.json': strToU8(review), 'events.jsonl': strToU8(write_events(session)), ...audio,
    }
    const values = Object.values(files)
    requireThat(values.length <= MAX_FILES && values.reduce((total, file) => total + file.length, 0) <= MAX_BYTES,
        'The package exceeds archive export limits', 409)
    return zipSync(files, { level: 1 })
}
