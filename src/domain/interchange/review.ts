// Ours
import type { Layer, Note, Question, Revision, Step } from '../../../shared-types/records'
import type { Imported } from '../cast'
import { requireThat, uuid } from '../errors'
import { hiddenKind, type Scrubber } from '../privacy'
import { index_ids, layer, link_notes, read_note } from './annotations'
import { read_step } from './events'
import { color, identifier, json, record, review_range, source_id, strings, text, time } from './fields'

interface ArchiveReview {
    layers: Layer[]; steps: Step[]; notes: Note[]; history: Revision[]; questions: Question[]; missing_clips: boolean
    noteRefs: Map<string, string | undefined>; stepRefs: Map<string, string | undefined>
}
interface NoteRefs { layers: Map<string, Layer>; steps: Map<string, Step | undefined>; notes: Map<string, string>; duration: number }
const MAX_REVIEW_ITEMS = 100_000

/** Require distinct foreign IDs within each kind of review record. */
function index<T>(values: unknown[], make: (row: Record<string, unknown>, id: string) => T): Map<string, T> {
    const result = new Map<string, T>()
    for (const value of values) {
        const row = record(value)
        const id = identifier(row?.id)
        requireThat(row && id && !result.has(id), 'Review contains an invalid or duplicate ID')
        result.set(id, make(row, id))
    }
    return result
}

/** Read an optional review collection with an explicit size limit. */
function collection(value: unknown): unknown[] {
    if (value === undefined) return []
    requireThat(Array.isArray(value) && value.length <= MAX_REVIEW_ITEMS, 'Invalid review collection')
    return value
}

/** Translate a serialized note into locally linked content and preserve its claimed review status. */
function archived_note(row: Record<string, unknown>, refs: NoteRefs, mask: Scrubber): Note {
    const track = refs.layers.get(identifier(row.layer))
    const range = review_range(row, refs.duration)
    requireThat(track && range && typeof row.text === 'string', 'Invalid review annotation')
    const note = read_note(row, { ...range, layer: track.id }, mask)
    const local = refs.notes.get(identifier(row.id))
    requireThat(local, 'Invalid review annotation ID')
    note.id = local
    note.parent = refs.notes.get(identifier(row.parent)) ?? note.parent
    if (Array.isArray(row.evidence)) note.evidence = row.evidence.map(id => refs.steps.get(identifier(id))?.id ?? source_id(id, mask)).filter(Boolean)
    if (row.status === 'accepted' || row.status === 'rejected' || row.status === 'deferred') note.status = row.status
    return note
}

/** Rebuild the review graph with fresh local IDs and require an independent local acceptance. */
export function read_review(raw: string, duration: number, fallback: () => Imported, clips: Map<string, string>, mask: Scrubber): ArchiveReview {
    const data = record(json(raw))
    requireThat(data && (data.version === undefined || data.version === 1), 'Unsupported review version')
    requireThat(Array.isArray(data.layers) && Array.isArray(data.notes), 'Review needs layers and annotations')
    const layers = index(collection(data.layers), row => {
        requireThat(typeof row.name === 'string', 'Invalid review track')
        return { ...layer(text(row.name, mask, 500) || 'Imported', color(row.color)), sourceId: source_id(row.sourceId ?? row.id, mask) || undefined }
    })
    const parents = new Map<string, string>()
    const step_map = index(collection(data.steps), (row, id) => {
        const step = read_step(row, mask)
        requireThat(step && step.end <= duration + 1e-8, 'Invalid review terminal step')
        parents.set(id, identifier(row.inside))
        return step
    })
    const legacy = data.steps === undefined ? fallback() : undefined
    const steps = legacy?.steps ?? [...step_map.values()]
    for (const [id, step] of step_map) {
        const parent = step.inside
        if (!parent) continue
        const local = step_map.get(parents.get(id) ?? '')
        if (local && local !== step) step.inside = local.id
    }
    const rows = collection(data.notes)
    const note_map = index(rows, () => uuid())
    const current_note_ids = [...note_map.entries()]
    const history_values = collection(data.history)
    for (const entry of history_values) {
        const row = record(entry)
        for (const value of [row?.before, row?.after]) {
            if (value === undefined) continue
            const id = identifier(record(value)?.id)
            requireThat(id, 'Invalid review history snapshot ID')
            if (!note_map.has(id)) note_map.set(id, uuid())
        }
    }
    const refs = { layers, steps: legacy?.stepRefs ?? step_map, notes: note_map, duration }
    const imported_status: Note[] = []
    const notes = [...index(rows, row => {
        const note = archived_note(row, refs, mask)
        if (note.status !== 'pending') imported_status.push({ ...note })
        note.status = 'pending'
        return note
    }).values()]
    link_notes(notes, new Map(), new Map())
    const history: Revision[] = []
    for (const value of history_values) {
        const row = record(value)
        requireThat(row && typeof row.operation === 'string', 'Invalid review history entry')
        const before = record(row.before), after = record(row.after)
        requireThat((row.before === undefined || before) && (row.after === undefined || after), 'Invalid review history snapshot')
        history.push({ at: text(row.at, mask, 100), who: text(row.who, mask, 500), operation: text(row.operation, mask, 500),
            sourceId: source_id(row.sourceId, mask) || undefined,
            before: before ? archived_note(before, refs, mask) : undefined, after: after ? archived_note(after, refs, mask) : undefined })
    }
    const local_notes = new Map(notes.map(note => [note.id, note]))
    for (const prior of imported_status) {
        history.push({ at: '', who: prior.editor || prior.author, operation: 'Imported review status', before: prior, after: local_notes.get(prior.id) })
    }
    let missing_clips = false
    const unresolved = new Map<string, string>()
    const questions = [...index(collection(data.questions), (row): Question => {
        const at = time(row.at)
        requireThat(at !== undefined && at <= duration + 1e-8 && typeof row.text === 'string', 'Invalid review question')
        const foreign = identifier(row.clip)
        let clip = clips.get(foreign)
        if (row.clip && !clip) {
            missing_clips = true
            clip = unresolved.get(foreign) ?? uuid()
            unresolved.set(foreign, clip)
        }
        return { id: uuid(), sourceId: source_id(row.sourceId ?? row.id, mask) || undefined, at,
            text: text(row.text, mask), options: strings(row.options, mask), answer: text(row.answer, mask),
            by: text(row.by, mask, 500), deferred: row.deferred === true, clip }
    }).values()]
    const noteRefs = index_ids([
        ...current_note_ids.map(([id, local]) => [source_id(id, mask), local] as const),
        ...notes.map(note => [note.sourceId ?? '', note.id] as const),
    ])
    const stepRefs = index_ids([
        ...Array.from(legacy?.stepRefs ?? step_map, ([id, step]) => [source_id(id, mask), step?.id] as const),
        ...steps.flatMap(step => [[step.sourceId ?? '', step.id] as const, [step.id, step.id] as const]),
    ])
    return { layers: layers.size ? [...layers.values()] : [layer('My notes', '#ffc777')], steps, notes, history, questions, missing_clips, noteRefs, stepRefs }
}

/** Restore cast protections while linking only to notes and evidence that survived review import. */
export function restore_cast_protections(cast: Imported, review: ArchiveReview): Note[] {
    const protections = cast.notes.filter(note => hiddenKind(note.kind))
    if (!protections.length) return review.notes
    const pairs: [string, string | undefined][] = []
    for (const [source, cast_id] of cast.noteRefs ?? []) {
        // Retain ambiguous source IDs so an unresolved reference cannot fall back to the review.
        if (cast_id === undefined) {
            pairs.push([source, undefined])
            continue
        }
        const review_id = review.noteRefs.get(source)
        if (review_id) pairs.push([cast_id, review_id])
    }
    const parents = index_ids(pairs)
    const key = (note: Note): string => JSON.stringify([note.kind, note.start, note.end, note.sourceId])
    const existing = index_ids(review.notes.filter(note => hiddenKind(note.kind)).map(note => [key(note), note.id] as const))
    const recovered: Note[] = []
    for (const note of protections) {
        const identity = key(note)
        const retained = existing.get(identity)
        if (retained) {
            parents.set(note.id, retained)
            continue
        }
        parents.set(note.id, note.id)
        existing.set(identity, note.id)
        recovered.push({ ...note, layer: review.layers[0].id, status: 'pending' })
    }
    for (const note of recovered) {
        const parent = parents.has(note.parent) ? parents.get(note.parent) : review.noteRefs.get(note.parent)
        note.parent = parent && parent !== note.id ? parent : ''
        note.evidence = [...new Set(note.evidence.flatMap(reference => {
            const step = review.stepRefs.get(reference)
            return step ? [step] : []
        }))]
    }
    const notes = [...review.notes, ...recovered]
    const local_notes = new Map(notes.map(note => [note.id, note]))
    const checked = new Set<string>()
    for (const note of recovered) {
        // The editor walks the full parent chain, including any retained review ancestors.
        let current: Note | undefined = note
        while (current && !checked.has(current.id)) {
            checked.add(current.id)
            const parent: Note | undefined = local_notes.get(current.parent)
            if (!parent) current.parent = ''
            current = parent
        }
    }
    link_notes(notes, new Map(), new Map())
    return notes
}
