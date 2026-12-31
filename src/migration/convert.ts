// Ours
import type { Layer, Note, Revision, Session } from '../../shared-types/records'
import { readCast, type Imported } from '../domain/cast'
import { Problem } from '../domain/errors'
import { decode } from '../domain/interchange'
import { index_ids, layer, link_notes, read_note } from '../domain/interchange/annotations'
import { color, number, record, source_id, text, time } from '../domain/interchange/fields'
import { hiddenKind, Scrubber } from '../domain/privacy'
import { newSession } from '../domain/review'
import { is_private } from '../domain/visibility'
import { account_id, legacy_date, legacy_duration, revision_id, type LegacyRow, type MigrationPolicy } from './source'

export interface SourceRecording {
    row: LegacyRow
    owner: string
    created: string
    layers: LegacyRow[]
    notes: LegacyRow[]
    revisions: LegacyRow[]
    policy: MigrationPolicy
    retainOriginal: boolean
}
export interface ConvertedRecording {
    session: Session
    original: string | null
    sourceMedia: string
    sourceReplayDuration: number
    replay: 'original' | 'reconstructed' | 'unavailable'
    originalAvailable: boolean
    complete: boolean
    warnings: string[]
    unresolved: {table: string; legacyId: string; issue: string}[]
}
interface HistoricalModel { model: string; backend?: string }
interface HistoricalContext { beforeLayer?: string; afterLayer?: string; boundaries?: HistoricalModel; annotate?: HistoricalModel }
export interface HistoricalRevision extends Revision { historicalContext?: HistoricalContext }

/** Recognize the empty analysis container emitted by the older web app. */
function no_content(source: string): boolean {
    const trimmed = source.trim()
    if (!trimmed || trimmed === '[]') return true
    return /^\{\s*"(?:version|events|content)"/.test(trimmed) && /^\{[\s\S]{1,200}\}$/.test(trimmed) &&
        /"(?:events|content)"\s*:\s*\[\s*\]/.test(trimmed)
}

/** Retain historical identifiers when assigning current workspace identities. */
function old_note(row: LegacyRow, track: Layer, mask: Scrubber): Note | undefined {
    const start_ms = number(row.start_ms), end_ms = number(row.end_ms)
    if (start_ms === undefined || end_ms === undefined) return
    const start = time(start_ms / 1000), end = time(end_ms / 1000)
    if (start === undefined || end === undefined || end < start || typeof row.text !== 'string') return
    const depth = number(row.depth) ?? 0
    return read_note({ ...row, sourceId: row.source_id ?? row.id, depth: Math.max(0, depth), sourceDepth: row.source_depth ?? depth,
        origin: row.origin === 'ai' ? 'model' : row.origin,
        author: row.author_name ?? row.author_user_id, editor: row.edited_by_name ?? row.edited_by_user_id,
        model: row.ai_model, boundaryModel: row.boundary_model }, { layer: track.id, start, end }, mask)
}

/** Historical timeline deletion stores all removed annotations in one revision. */
function snapshot_rows(value: unknown): LegacyRow[] {
    const row = record(value)
    if (!row) return []
    if (Array.isArray(row.annotations)) return row.annotations.map((item: unknown) => record(item) ?? {})
    return row.start_ms !== undefined || row.end_ms !== undefined || row.text !== undefined ? [row] : []
}

/** Recover scrubbed metadata that existed independently of the original note snapshots. */
function history_context(row: LegacyRow, mask: Scrubber): HistoricalContext | undefined {
    const before = record(row.before), after = record(row.after)
    const read_model = (key: string): HistoricalModel | undefined => {
        const model = record(after?.[key])
        const name = text(model?.model, mask, 160)
        if (name) return { model: name, backend: text(model?.backend, mask, 80) || undefined }
    }
    const context: HistoricalContext = {
        beforeLayer: text(record(before?.layer)?.title, mask, 120) || undefined,
        afterLayer: text(record(after?.layer)?.title, mask, 120) || undefined,
        boundaries: read_model('boundaries'), annotate: read_model('annotate'),
    }
    if (Object.values(context).some(Boolean)) return context
}

/** Keep free-form note excerpts out of the audit label. */
function history_operation(row: LegacyRow, context: HistoricalContext | undefined): string {
    const action = typeof row.action === 'string' && /^[a-z][a-z-]{0,40}$/i.test(row.action) ? row.action : 'Historical review'
    const model_label = (label: string, model?: HistoricalModel): string | undefined => model &&
        label + ' ' + model.model + (model.backend ? ' (' + model.backend + ')' : '')
    const details = [context?.beforeLayer, context?.afterLayer, model_label('Boundary model', context?.boundaries), model_label('Annotation model', context?.annotate)]
    const label = [...new Set(details.filter(Boolean))].join(', ')
    return label ? action + ' (' + label + ')' : action
}

/** A matching annotation ID can be replaced only if every prior protection survives. */
function can_replace(previous: Note, next: Note): boolean {
    if (!is_private(previous)) return true
    return is_private(next) && previous.kind === next.kind && previous.start === next.start && previous.end === next.end
}

/** Merge archived tracks and review snapshots with the normalized recording. */
function restore_annotations(session: Session, input: SourceRecording, mask: Scrubber, diagnostics: Pick<ConvertedRecording, 'warnings' | 'unresolved'>): void {
    const fallback = session.layers[0]
    const layer_ids = new Map<string, Layer>()
    const note_ids = new Map<string, string>()
    const step_ids = index_ids(session.steps.flatMap(step => [[step.id, step] as const, [step.sourceId ?? '', step] as const]))
    const inherited = index_ids(session.notes.map((note, position) => [note.sourceId ?? '', position] as const))
    const current: Note[] = []
    const tracks = [...input.layers].sort((a, b) => (number(a.position) ?? 0) - (number(b.position) ?? 0))
    for (const row of tracks) {
        const track = { ...layer(text(row.title, mask, 500) || 'Imported timeline', color(row.color)), sourceId: source_id(row.id, mask) || undefined }
        session.layers.push(track)
        layer_ids.set(account_id(row.id), track)
    }
    let bad_notes = 0
    for (const row of input.notes) {
        const track = layer_ids.get(account_id(row.layer_id)) ?? fallback
        const note = old_note(row, track, mask)
        if (!note) {
            bad_notes++
            diagnostics.unresolved.push({ table: 'annotations', legacyId: account_id(row.id), issue: 'Annotation range or text is invalid' })
            continue
        }
        const prior = inherited.get(note.sourceId ?? '')
        if (prior !== undefined && can_replace(session.notes[prior], note)) {
            note.id = session.notes[prior].id
            session.notes[prior] = note
        } else session.notes.push(note)
        current.push(note)
        note_ids.set(source_id(row.id, mask), note.id)
        session.duration = Math.max(session.duration, note.end)
    }
    if (bad_notes) diagnostics.warnings.push(`Skipped ${bad_notes} historical annotations with invalid ranges or text`)
    const current_steps = new Set(session.steps.map(step => step.id))
    const same_sources = index_ids(session.notes.map(note => [note.sourceId ?? '', note.id] as const))
    for (const [id, local] of same_sources) if (local && !note_ids.has(id)) note_ids.set(id, local)
    link_notes(session.notes, note_ids, step_ids)
    for (const note of current) note.evidence = note.evidence.filter(id => current_steps.has(id))
    const snapshots = new Map(note_ids)
    const history_snapshot = (value: unknown, fallback_id: string): Note | undefined => {
        const row = record(value)
        if (!row) return
        const id = account_id(row.id) || fallback_id
        const note = old_note({ ...row, id }, layer_ids.get(account_id(row.layer_id)) ?? fallback, mask)
        if (!note || note.end > session.duration + 1e-8) return
        const foreign = source_id(id, mask)
        if (foreign) {
            const first = snapshots.get(foreign)
            if (first) note.id = first
            else snapshots.set(foreign, note.id)
        }
        note.parent = note_ids.get(note.parent) ?? ''
        note.evidence = note.evidence.flatMap(id => step_ids.get(id)?.id ?? [])
        return note
    }
    let bad_history = 0
    const versions = [...input.revisions].sort((a, b) => {
        const left = revision_id(a.id), right = revision_id(b.id)
        return left.length - right.length || left.localeCompare(right)
    })
    for (const row of versions) {
        const id = account_id(row.annotation_id)
        const from = snapshot_rows(row.before), to = snapshot_rows(row.after)
        const changes = new Map<string, { before?: Note; after?: Note }>()
        let invalid = false
        for (const [phase, rows] of [['before', from], ['after', to]] as const) for (const snapshot of rows) {
            const note = history_snapshot(snapshot, id)
            if (!note) { invalid = true; continue }
            const change = changes.get(note.id) ?? {}
            change[phase] = note
            changes.set(note.id, change)
        }
        if (invalid) {
            bad_history++
            diagnostics.unresolved.push({ table: 'annotation_revisions', legacyId: revision_id(row.id), issue: 'History snapshot is unreadable or outside the recording' })
        }
        const historicalContext = history_context(row, mask)
        const history: HistoricalRevision = { at: legacy_date(row.created_at) ?? '', who: text(row.actor_name ?? row.user_id, mask, 500), historicalContext,
            operation: history_operation(row, historicalContext), sourceId: revision_id(row.source_revision_id ?? row.id) || undefined }
        if (!changes.size) session.history.push(history)
        else for (const change of changes.values()) session.history.push({ ...history, ...change })
    }
    if (bad_history) diagnostics.warnings.push(`Some snapshots in ${bad_history} historical revisions were unavailable or outside the recording`)
}

/** Decode original capture and analysis independently so a missing recording never invents terminal output. */
export function convert_recording(input: SourceRecording): ConvertedRecording {
    const { row } = input
    const mask = new Scrubber(input.policy.terms)
    const warnings: string[] = []
    const unresolved: ConvertedRecording['unresolved'] = []
    const content = typeof row.content === 'string' ? row.content : ''
    const source_cast = typeof row.recording === 'string' ? row.recording : ''
    let recording: Imported | undefined, analysis: Imported | undefined, original = ''
    if (source_cast) {
        try {
            recording = readCast(source_cast, mask)
            if (!recording.recording.reconstructed) original = source_cast
        } catch (error) {
            if (!(error instanceof Problem)) throw error
            warnings.push('Stored original cast is invalid')
        }
    }
    if (!no_content(content) && content !== source_cast) {
        try {
            analysis = decode(content, mask)
            if (!recording && !analysis.recording.reconstructed) original = content
        } catch (error) {
            if (!(error instanceof Problem)) throw error
            warnings.push('Older analysis content could not be decoded')
        }
    }
    const primary = recording && (recording.recording.frames.length || !analysis?.recording.frames.length) ? recording : analysis
    const secondary = primary === recording ? analysis : recording
    const data: Imported = primary ?? { title: '', recording: { version: 2, width: 96, height: 28, frames: [], duration: 0, masked: 0, reconstructed: true },
        layers: [layer('My notes', '#ffc777')], notes: [], steps: [] }
    const sourceReplayDuration = data.recording.duration
    const relational_review = row.legacy_imported === true && input.notes.some(note => {
        const start = number(note.start_ms), end = number(note.end_ms)
        return start !== undefined && end !== undefined && start >= 0 && end >= start && time(end / 1000) !== undefined && typeof note.text === 'string'
    })
    const keep_note = (note: Note): boolean => !relational_review || hiddenKind(note.kind) || (!note.sourceId && data === recording)
    const session = newSession(input.owner, { ...data, notes: data.notes.filter(keep_note) }, { title: text(row.title, mask, 220), source: 'Historical AutoDocs' })
    session.id = account_id(row.id)
    session.createdAt = input.created
    session.duration = Math.max(session.duration, legacy_duration(row.duration_seconds))
    session.history = [...(data.history ?? [])]
    session.provenance = { ...data.provenance, id: session.id, origin: 'import', started: session.createdAt, source: 'Historical AutoDocs' }
    warnings.push(...(data.warnings ?? []))
    if (secondary) {
        session.duration = Math.max(session.duration, secondary.recording.duration)
        session.layers.push(...secondary.layers)
        session.notes.push(...secondary.notes.filter(note => !relational_review || hiddenKind(note.kind) || (!note.sourceId && secondary === recording)))
        session.history.push(...(secondary.history ?? []))
        session.steps.push(...secondary.steps)
        warnings.push(...(secondary.warnings ?? []))
    }
    restore_annotations(session, input, mask, { warnings, unresolved })
    session.recording.duration = session.duration
    session.recording.masked = session.masked = mask.count
    session.count = session.notes.length
    session.pending = session.notes.filter(note => note.status === 'pending' || note.status === 'deferred').length
    session.kept = !!original && input.retainOriginal && input.policy.allowOriginal
    const replay = !session.recording.frames.some(frame => frame[1] === 'o' && frame[2].length) ? 'unavailable' :
        session.recording.reconstructed ? 'reconstructed' : 'original'
    const complete = warnings.length === 0 && unresolved.length === 0
    if (replay === 'unavailable') warnings.push('No terminal recording is available')
    return { session, original: session.kept ? original : null, sourceMedia: original || content || session.id, sourceReplayDuration, replay, originalAvailable: !!original, complete,
        warnings: [...new Set(warnings)], unresolved }
}
