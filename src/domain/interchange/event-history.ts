// Ours
import type { Layer, Note, Revision, Step } from '../../../shared-types/records'
import { uuid } from '../errors'
import type { Scrubber } from '../privacy'
import { read_note } from './annotations'
import { record, review_range, source_id, text } from './fields'

interface HistoryReferences {
    notes: ReadonlyMap<string, string | undefined>
    layers: ReadonlyMap<string, Layer | undefined>
    steps: ReadonlyMap<string, Step | undefined>
    defaultLayer: string
    duration: number
}

/** Restore the portable snapshots without applying source decisions to current notes. */
export function read_event_history(values: unknown[], refs: HistoryReferences, mask: Scrubber): Revision[] {
    const identities = new Map(refs.notes)
    for (const value of values) {
        const row = record(value)
        for (const snapshot of [record(row?.before), record(row?.after)]) {
            const id = source_id(snapshot?.id, mask)
            if (id && !identities.has(id)) identities.set(id, uuid())
        }
    }
    const snapshot = (value: unknown): Note | undefined => {
        const row = record(value)
        if (!row || typeof row.text !== 'string') return
        const id = identities.get(source_id(row.id, mask))
        const range = review_range(row, refs.duration)
        if (!id || !range) return
        const layer = refs.layers.get(source_id(row.layer, mask))?.id ?? refs.defaultLayer
        const note = read_note(row, { ...range, layer }, mask)
        note.id = id
        note.parent = identities.get(note.parent) ?? note.parent
        note.evidence = note.evidence.map(item => refs.steps.get(item)?.id ?? item)
        if (row.status === 'accepted' || row.status === 'rejected' || row.status === 'deferred') note.status = row.status
        return note
    }
    const history: Revision[] = []
    for (const value of values) {
        const row = record(value)
        if (!row || typeof row.operation !== 'string') continue
        const before = snapshot(row.before), after = snapshot(row.after)
        if ((row.before !== undefined && !before) || (row.after !== undefined && !after)) continue
        history.push({ at: text(row.at, mask, 100), who: text(row.who, mask, 500), operation: text(row.operation, mask, 500),
            sourceId: source_id(row.sourceId, mask) || undefined, before, after })
    }
    return history
}
