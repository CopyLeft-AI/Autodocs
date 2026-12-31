// Ours
import type { Session } from '../../shared-types/records'
import { readCast, type Imported } from './cast'
import { Problem, requireThat } from './errors'
import { newSession } from './review'
import type { Scrubber } from './privacy'
import { read_audio, type AudioResource } from './interchange/audio'
import { from_events, provenance } from './interchange/events'
import { bounded, json, MAX_ROWS, record, strings, text } from './interchange/fields'
import { legacy_xml } from './interchange/legacy-xml'
import { read_review, restore_cast_protections } from './interchange/review'
import { MAX_REVIEW, metadata_text, packageIssues, read_yaml } from './interchange/session-package'
import { archive, utf8 } from './interchange/zip'

export { archive, packageIssues }
export { packageSession } from './interchange/session-package'
export type { AudioResource }
export { from_events as fromEvents } from './interchange/events'

/** Read the older database's alternating label and depth lines. */
function legacy_labels(raw: string): Record<string, unknown>[] {
    const rows: Record<string, unknown>[] = []
    const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    if (lines.length < 2 || lines.length % 2 !== 0 || lines.length / 2 > MAX_ROWS) return rows
    for (let index = 0; index < lines.length; index += 2) {
        const depth = /^-?\d{1,4}$/.test(lines[index + 1]) ? Number(lines[index + 1]) : undefined
        if (depth === undefined) return []
        rows.push({ label: lines[index], depth })
    }
    return rows
}

/** Detect source formats by their parsed header, then use the corresponding reader. */
export function decode(source: string, mask: Scrubber): Imported {
    const raw = source.replace(/^\uFEFF/, '').trim()
    bounded(raw)
    if (raw.startsWith('<')) {
        const legacy = legacy_xml(raw)
        return from_events(legacy.rows, mask, legacy)
    }
    if (raw.startsWith('[')) {
        const rows = json(raw)
        requireThat(Array.isArray(rows), 'Expected a terminal event list')
        return from_events(rows, mask)
    }
    const lines = raw.split(/\r?\n/)
    requireThat(lines.length <= MAX_ROWS + 100, 'Recording contains too many lines')
    const first = lines[0].trim()
    let header: Record<string, unknown> | undefined
    if (first.startsWith('{')) {
        try { header = record(json(first)) }
        catch (error) { if (!(error instanceof Problem)) throw error }
        if (header?.version === 2 || header?.version === 3) {
            if (!header.type && !Array.isArray(header.content) && !Array.isArray(header.events)) return readCast(raw, mask)
        }
        if (!header || lines.length === 1) {
            try { header = record(json(raw)) ?? header }
            catch (error) { if (!(error instanceof Problem)) throw error }
        }
        if (Array.isArray(header?.content) || Array.isArray(header?.events)) {
            const events = Array.isArray(header.events) ? header.events : header.content as unknown[]
            const result = from_events(events, mask)
            result.title = text(header.title ?? header.name, mask, 500) || result.title
            return result
        }
        if (header?.version !== undefined && !header.type) return readCast(raw, mask)
    }
    if (header?.type || lines.slice(0, 100).some(line => {
        if (!line.trimStart().startsWith('{')) return false
        try { const row = record(json(line)); return typeof (row?.type ?? row?.event_type) === 'string' }
        catch (error) { if (!(error instanceof Problem)) throw error; return false }
    })) {
        return from_events(lines.filter(line => line.trim()), mask)
    }
    const legacy = legacy_labels(raw)
    if (legacy.length) return from_events(legacy, mask)
    return readCast(raw, mask)
}

/** Prepare an imported session, preserving source claims without granting account permissions. */
export function imported(user: string, input: Record<string, unknown>, mask: Scrubber): {
    s: Session; raw: string; files?: Record<string, Uint8Array>; clips: AudioResource[]
} {
    requireThat(typeof input.cast === 'string', 'Choose a terminal recording')
    const files = input.archive === true ? archive(input.cast) : undefined
    const raw = files ? utf8(files['recording.asciinema']) : input.cast
    const data = files ? readCast(raw, mask) : decode(raw, mask)
    const settings = { retainOriginal: input.retainOriginal === true, title: text(input.title, mask, 220),
        source: text(input.source, mask, 500), project: text(input.project, mask, 500), license: text(input.license, mask, 500),
        consent: text(input.consent, mask, 500) }
    const s = newSession(user, data, settings)
    s.history = data.history ?? []
    s.provenance = data.provenance
    s.importWarnings = data.warnings?.length ? data.warnings : undefined
    if (!files) {
        s.masked = s.recording.masked = mask.count
        return { s, raw, clips: [] }
    }
    const metadata = read_yaml(utf8(files['session.yaml']))
    s.source = settings.source || 'LibreCode archive'
    s.provenance = provenance(metadata, mask)
    s.title = settings.title || text(metadata.title, mask, 220) || s.title
    s.project = settings.project || text(metadata.project, mask, 500)
    s.mission = text(metadata.mission, mask)
    s.plan = text(metadata.plan, mask)
    s.environment = metadata_text(metadata.system ?? metadata.environment, mask)
    s.checks = Array.isArray(metadata.tests) ? metadata.tests.slice(0, 200).map(value => metadata_text(value, mask)).filter(Boolean) : []
    s.tags = strings(metadata.tags, mask)
    const { clips, links, incomplete } = read_audio(files, metadata.audio, mask)
    const review = files['review.json']
    const legacy_events = (): Imported => {
        if (!files['events.jsonl']) return data
        try { return decode(utf8(files['events.jsonl']), mask) }
        catch (error) {
            if (!(error instanceof Problem)) throw error
            s.importWarnings = [...(s.importWarnings ?? []), 'The event stream could not be restored. The cast is still available']
            return data
        }
    }
    if (review) {
        requireThat(review.length <= MAX_REVIEW, 'Session review exceeds import limits')
        const restored = read_review(utf8(review), s.recording.duration, legacy_events, links, mask)
        s.layers = restored.layers
        s.steps = restored.steps
        s.notes = restore_cast_protections(data, restored)
        s.history = restored.history
        s.questions = restored.questions
        if (restored.missing_clips) incomplete.push('The package lacks audio linked from a follow-up question')
    } else s.steps = legacy_events().steps
    if (!data.annotated) incomplete.push('The cast does not contain annotations')
    const issues = [...new Set([...packageIssues(s, clips), ...incomplete])]
    requireThat(metadata.status !== 'complete' || !issues.length, 'Archive claims completion but lacks required recording, annotation, or interview evidence')
    if (metadata.status === 'draft' || issues.length) {
        s.importWarnings = [...(s.importWarnings ?? []), 'Imported as an incomplete session archive', ...issues]
    }
    s.masked = s.recording.masked = mask.count
    s.count = s.notes.length
    s.pending = s.notes.filter(note => note.status === 'pending').length
    return { s, raw, files, clips }
}
