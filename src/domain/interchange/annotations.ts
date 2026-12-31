// Ours
import type { Layer, Note, Step } from '../../../shared-types/records'
import { requireThat, uuid } from '../errors'
import { hiddenKind, type Scrubber } from '../privacy'
import { color, identifier, json, MAX_ROWS, number, outcome, record, source_id, strings, text, time } from './fields'

/** Start a private track with a local identity. */
export const layer = (name: string, tint = '#83c8ff'): Layer => ({ id: uuid(), name, color: tint })

/** Create a note ready for local review. */
export const annotation = (id: string, start: number, end: number, text: string): Note => ({
    id: uuid(), layer: id, start, end, text, kind: 'step', result: 'unknown', depth: 0,
    tool: '', reason: '', effect: '', fix: '', parent: '', evidence: [], status: 'pending',
    origin: 'import', author: 'Imported', editor: '',
})

/** Preserve only categorical secret indicators defined by the recording workflows. */
export function secret_indicators(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) return
    const categories = new Set(['password_prompt', 'credential_in_output', 'password', 'passwordAgain', 'secret'])
    return [...new Set(value.filter((item): item is string => typeof item === 'string' && categories.has(item)))]
}

/** Construct a note from known fields only. File authors and models are claims. */
export function read_note(row: Record<string, unknown>, range: {start: number; end: number; layer: string}, mask: Scrubber): Note {
    const kind = text(row.kind ?? row.tag ?? row.type, mask, 100) || 'step'
    const provenance = record(row.provenance)
    const note = annotation(range.layer, range.start, range.end, text(row.text ?? row.summary ?? row.answer, mask))
    return {
        ...note, kind, result: outcome(row.result ?? (kind === 'successResult' ? 'success' : kind === 'successFailure' ? 'failure' : undefined)),
        parent: source_id(row.parent ?? row.parentId ?? row.parent_id ?? row.parent_group, mask),
        evidence: strings(row.evidence, mask, 1000),
        depth: Math.trunc(number(row.depth) ?? 0),
        tool: text(row.tool, mask), reason: text(row.reason ?? row.mistake_note, mask),
        effect: text(row.effect ?? row.consequence, mask), fix: text(row.fix, mask),
        author: text(row.author ?? provenance?.author, mask, 500) || 'Imported',
        editor: text(row.editor ?? row.editedBy ?? provenance?.editedBy, mask, 500),
        origin: read_origin(row.origin ?? provenance?.origin),
        model: text(row.model ?? provenance?.model, mask, 500) || undefined,
        boundaryModel: text(row.boundaryModel ?? provenance?.boundaryModel, mask, 500) || undefined,
        job: source_id(row.job ?? provenance?.job, mask) || undefined,
        sourceId: source_id(row.sourceId ?? row.source_id ?? row.id ?? row.group, mask) || undefined,
        sourceDepth: number(row.sourceDepth), goal: text(row.goal, mask) || undefined,
        subtools: Array.isArray(row.subtools) ? strings(row.subtools, mask) : undefined,
        secrets: secret_indicators(row.secrets), mistake: text(row.mistake, mask, 100) || undefined,
        ...(hiddenKind(kind) ? { text: '[PRIVATE]', tool: '', reason: '', effect: '', fix: '', goal: undefined, subtools: undefined } : {}),
    }
}

/** Retain the claimed author category as provenance. Imported status remains pending. */
function read_origin(value: unknown): Note['origin'] {
    return value === 'human' || value === 'model' || value === 'rules' ? value : 'import'
}

/** Map a foreign reference only if its ID identifies exactly one record. */
export function index_ids<T>(pairs: Iterable<readonly [string, T]>): Map<string, T | undefined> {
    const ids = new Map<string, T | undefined>()
    for (const [id, value] of pairs) {
        if (id) ids.set(id, ids.has(id) && ids.get(id) !== value ? undefined : value)
    }
    return ids
}

/** Resolve parent and evidence links. Leave unresolved links visible as foreign references. */
export function link_notes(notes: Note[], note_ids: Map<string, string | undefined>, steps: Map<string, Step | undefined>): void {
    const parents = new Map(notes.map(note => [note.id, note]))
    for (const note of notes) {
        note.parent = note_ids.get(note.parent) ?? note.parent
        note.evidence = [...new Set(note.evidence.map(id => steps.get(id)?.id ?? id))]
        if (note.parent === note.id) note.parent = ''
    }
    // Break loops in the local graph while leaving missing foreign links visible.
    const processed = new Set<string>()
    for (const first of notes) {
        const chain = new Set<string>()
        let note: Note | undefined = first
        while (note && !processed.has(note.id)) {
            chain.add(note.id)
            if (chain.has(note.parent)) {
                note.parent = ''
                break
            }
            note = parents.get(note.parent)
        }
        for (const id of chain) processed.add(id)
    }
}

/** Read nested annotator tracks in milliseconds or the earlier flat header in seconds. */
export function read_annotations(header: Record<string, unknown>, mask: Scrubber): {
    layers: Layer[]; notes: Note[]; warnings: string[]; noteRefs: Map<string, string | undefined>
} {
    const raw = header.librecode_annotations ?? header.annotations
    const data = record(typeof raw === 'string' ? json(raw) : raw)
    const layers = [layer('My notes', '#ffc777')]
    const notes: Note[] = []
    const note_pairs: [string, string][] = [], warnings: string[] = []
    if (!data) return { layers, notes, warnings, noteRefs: new Map() }
    const track_ids = new Map<string, Layer | undefined>()
    const default_track = layers[0]
    let used_default = false, malformed = 0, duplicates = 0
    const add_track = (value: Record<string, unknown>, index: number): Layer => {
        const name = text(value.title ?? value.name, mask, 500).trim() || 'Timeline Level ' + index
        const tint = color(value.color ?? value.colour)
        const existing = name === 'My notes' && !used_default ? default_track : undefined
        const track = existing ?? layer(name, tint)
        if (!existing) layers.push(track)
        else {
            used_default = true
            if (tint) track.color = tint
        }
        const id = identifier(value.id ?? value.timeline_id)
        track.sourceId = source_id(value.sourceId ?? id, mask) || undefined
        if (id) {
            if (track_ids.has(id)) duplicates++
            track_ids.set(id, track_ids.has(id) ? undefined : track)
        }
        return track
    }
    const sequence = new Map<string,number>()
    const add_note = (value: unknown, track: Layer, divisor: number): void => {
        const row = record(value)
        if (!row) { malformed++; return }
        const first = number(row.beginning ?? row.startMs ?? row.start ?? row.at)
        const last = number(row.end ?? row.endMs ?? row.beginning ?? row.startMs ?? row.start ?? row.at)
        if (first === undefined || last === undefined) { malformed++; return }
        const start = time(Math.min(first, last) / divisor)
        const end = time(Math.max(first, last) / divisor)
        if (start === undefined || end === undefined) { malformed++; return }
        const note = read_note(row, { layer: track.id, start, end }, mask)
        notes.push(note)
        if (typeof row.sequence === "number" && Number.isSafeInteger(row.sequence)) sequence.set(note.id,row.sequence)
        requireThat(notes.length <= MAX_ROWS, 'Recording contains too many annotations')
        const reference = source_id(row.id ?? row.group, mask)
        if (reference) note_pairs.push([reference, note.id])
        const group = source_id(row.group, mask)
        if (group && group !== reference) note_pairs.push([group, note.id])
    }
    if (Array.isArray(data.layers)) {
        requireThat(data.layers.length <= 1000, 'Recording contains too many annotation tracks')
        for (const [index, item] of data.layers.entries()) {
            const row = record(item)
            if (!row) continue
            const track = add_track(row, index)
            if (Array.isArray(row.annotations)) for (const note of row.annotations) add_note(note, track, 1000)
        }
    } else {
        const tracks = Array.isArray(data.timelines) ? data.timelines : []
        requireThat(tracks.length <= 1000, 'Recording contains too many annotation tracks')
        for (const [index, item] of tracks.entries()) {
            const row = record(item)
            if (row) add_track(row, index)
        }
        const unresolved = new Map<string, Layer>()
        if (Array.isArray(data.annotations)) for (const item of data.annotations) {
            const row = record(item)
            if (!row) { malformed++; continue }
            const id = identifier(row.timeline_id ?? row.timelineId ?? row.layer)
            let track = track_ids.get(id) ?? unresolved.get(id)
            if (!track) {
                requireThat(layers.length <= 1000, 'Recording contains too many annotation tracks')
                track = layer('Imported')
                track.sourceId = source_id(id, mask) || undefined
                layers.push(track)
                unresolved.set(id, track)
            }
            add_note(row, track, 1)
        }
    }
    const links = index_ids(note_pairs)
    if (malformed) warnings.push(`Skipped ${malformed} malformed annotations`)
    if (duplicates || [...links.values()].some(value => value === undefined)) warnings.push('Some annotation or track IDs are ambiguous')
    link_notes(notes, links, new Map())
    const noteRefs = index_ids([...note_pairs, ...notes.map(note => [note.sourceId ?? '', note.id] as const)])
    if(sequence.size===notes.length)notes.sort((a,b)=>sequence.get(a.id)!-sequence.get(b.id)!)
    return { layers, notes, warnings, noteRefs }
}

/** Use the nested millisecond format read by the LibreCode annotator. */
export function write_annotations(notes: Note[], tracks: Layer[]): unknown {
    const groups = new Map<string, Note[]>()
    const position=new Map(notes.map((note,index)=>[note.id,index]))
    for (const note of notes) {
        const list = groups.get(note.layer) ?? []
        list.push(note)
        groups.set(note.layer, list)
    }
    const layers = new Map(tracks.map(track => [track.id, track]))
    for (const id of groups.keys()) {
        if (!layers.has(id)) layers.set(id, { id, name: 'Imported', color: '#83c8ff' })
    }
    return {
        note: 'librecode annotations', version: 1,
        layers: [...layers.values()].map(track => ({
            id: track.id, title: track.name, color: track.color, sourceId: track.sourceId,
            annotations: (groups.get(track.id) ?? []).map(note => ({
                ...note, sequence: position.get(note.id), group: note.id, beginning: note.start * 1000, end: note.end * 1000,
                provenance: { origin: note.origin, author: note.author, model: note.model, editedBy: note.editor },
            })),
        })),
    }
}
