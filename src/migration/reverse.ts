// Ours
import type { Note, Session } from '../../shared-types/records'
import { writeCast, xml } from '../domain/cast'
import { visible_session } from '../domain/visibility'
import type { HistoricalRevision } from './convert'
import { account_id, revision_id, type LegacyRow, type SourceTable } from './source'
import type { ReverseSelection } from './workspace'

/** Preserve known old UUIDs when they are unique and reuse current IDs otherwise. */
function identities<T extends {id: string; sourceId?: string}>(rows: T[]): Map<string, string> {
    const result = new Map<string, string>(), counts = new Map<string, number>()
    const current = new Set(rows.map(row => row.id))
    const seen = new Set<string>()
    for (const row of rows) {
        if (seen.has(row.id)) continue
        seen.add(row.id)
        const source = account_id(row.sourceId)
        if (source) counts.set(source, (counts.get(source) ?? 0) + 1)
    }
    for (const row of rows) {
        if (result.has(row.id)) continue
        const source = account_id(row.sourceId)
        result.set(row.id, source && counts.get(source) === 1 && (!current.has(source) || source === row.id) ? source : row.id)
    }
    return result
}

/** Translate review notes to the old millisecond record shape. */
function annotation_row(note: Note, ids: {notes: Map<string, string>; layers: Map<string, string>}, source: ReverseSelection): LegacyRow {
    return { id: ids.notes.get(note.id), terminal_session_id: source.legacy,
        layer_id: ids.layers.get(note.layer) ?? ids.layers.get(source.session.layers[0]?.id ?? ''),
        start_ms: Math.round(note.start * 1000), end_ms: Math.round(note.end * 1000), text: note.text,
        depth: note.sourceDepth ?? note.depth, origin: note.origin === 'model' ? 'ai' : note.origin === 'human' ? 'human' : 'imported',
        author_name: note.author, ai_model: note.model, boundary_model: note.boundaryModel, edited_by_name: note.editor,
        kind: note.kind, result: note.result, parent_id: ids.notes.get(note.parent), source_id: note.sourceId, source_depth: note.sourceDepth }
}

/** Supply an older browser with review labels and whatever controlled event evidence remains. */
function old_content(session: Session): string {
    const steps = new Map(session.steps.map(step => [step.id, step]))
    return JSON.stringify({ version: 2, events: session.notes.map(note => ({ label: note.text, depth: note.sourceDepth ?? note.depth,
        content: note.evidence.flatMap(id => {
            const step = steps.get(id)
            if (!step || (!step.command && !step.output)) return []
            return [`<event start="${step.start}" end="${step.end}"><user_input>${xml(step.command)}</user_input><system_output>${xml(step.output)}</system_output></event>`]
        }).join('\n') || null })) })
}

/** Recover the action token from a stored display label. */
function revision_action(operation: string): string {
    const match = /^([a-z][a-z-]{0,40})(?: \([\s\S]*\))?$/i.exec(operation)
    return match?.[1] ?? 'Historical review'
}

/** Put historical timeline and model metadata back in the old snapshot fields. */
function revision_fields(entry: HistoricalRevision, before: LegacyRow | null, after: LegacyRow | null): LegacyRow {
    const context = entry.historicalContext
    if (context) {
        const { beforeLayer, afterLayer, boundaries, annotate } = context
        if (beforeLayer) before = { ...before, layer: { title: beforeLayer } }
        if (afterLayer || boundaries || annotate) after = { ...after, layer: afterLayer ? { title: afterLayer } : undefined, boundaries, annotate }
    }
    return { action: revision_action(entry.operation), before, after }
}

/** Serialize only the controlled projection, with no passwords, grants by default, or retained originals. */
export function reverse_snapshot(selections: ReverseSelection[]): Record<SourceTable, LegacyRow[]> & {format: string; recording: string} {
    const result = { format: 'autodocs-legacy-snapshot-v1', recording: 'controlled replay', users: [] as LegacyRow[],
        terminal_sessions: [] as LegacyRow[], terminal_session_access: [] as LegacyRow[], annotation_layers: [] as LegacyRow[],
        annotations: [] as LegacyRow[], annotation_revisions: [] as LegacyRow[] }
    const safe = selections.map(item => ({ ...item, session: visible_session(item.session) }))
    const source_ids = new Set(safe.flatMap(item => item.session.history.map(entry => revision_id(entry.sourceId)).filter(Boolean)))
    const emitted = new Set<string>(), users = new Set<string>()
    let next = 1
    const all_notes = safe.flatMap(item => [...item.session.notes, ...item.session.history.flatMap(entry => [entry.before, entry.after].flatMap(note => note ? [note] : []))])
    const ids = { notes: identities(all_notes), layers: identities(safe.flatMap(item => item.session.layers)) }
    for (const source of safe) {
        const session = source.session
        const cast = session.recording.frames.length ? writeCast({ ...session.recording, reconstructed: true }, session.title, session.notes, session.layers) : null
        result.terminal_sessions.push({ id: source.legacy, title: session.title, duration_seconds: Math.ceil(session.duration), content: old_content(session),
            created_at: session.createdAt, recording: cast, legacy_imported: true })
        users.add(source.legacyOwner)
        result.terminal_session_access.push({ user_id: source.legacyOwner, terminal_session_id: source.legacy, owner: true })
        for (const grant of source.grants) {
            users.add(grant.legacy)
            result.terminal_session_access.push({ user_id: grant.legacy, terminal_session_id: source.legacy, owner: false, can_annotate: grant.role === 'editor',
                shared_by_user_id: source.legacyOwner })
        }
        for (const [position, track] of session.layers.entries()) result.annotation_layers.push({ id: ids.layers.get(track.id), terminal_session_id: source.legacy,
            title: track.name, position, color: track.color })
        for (const note of session.notes) result.annotations.push(annotation_row(note, ids, source))
        for (const entry of session.history) {
            let id = revision_id(entry.sourceId)
            if (!id || emitted.has(id)) {
                while (source_ids.has(String(next)) || emitted.has(String(next))) next++
                id = String(next++)
            }
            emitted.add(id)
            const before = entry.before ? annotation_row(entry.before, ids, source) : null
            const after = entry.after ? annotation_row(entry.after, ids, source) : null
            result.annotation_revisions.push({ id, terminal_session_id: source.legacy, annotation_id: after?.id ?? before?.id,
                ...revision_fields(entry, before, after), actor_name: entry.who, created_at: entry.at, source_revision_id: entry.sourceId })
        }
    }
    result.users = [...users].sort().map(id => ({ id }))
    return result
}
