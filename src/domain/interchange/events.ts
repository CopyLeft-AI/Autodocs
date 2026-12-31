// Ours
import type { Frame, Layer, Note, Revision, Session, Step } from '../../../shared-types/records'
import { dimensions, extract, sanitize, type Imported } from '../cast'
import { Problem, requireThat, uuid } from '../errors'
import { hiddenKind, type Scrubber } from '../privacy'
import { annotation, index_ids, layer, link_notes, read_note, secret_indicators } from './annotations'
import { read_event_history } from './event-history'
import { color, identifier, json, MAX_ROWS, number, outcome, record, source_id, strings, terminal_text, text, time } from './fields'
import { legacy_xml, type LegacyXml } from './legacy-xml'

/** Read one Fall event or its older transport envelope. */
function event_row(entry: unknown): Record<string, unknown> | undefined {
    if (typeof entry === 'string') {
        if (entry.trimStart().startsWith('<')) return { content: entry }
        try { entry = json(entry) } catch { return }
    }
    const row = record(entry)
    if (!row) return
    if (row.type === 'event' || row.type === undefined) {
        const body = record(row.event ?? row.data ?? row.payload ?? row.record)
        if (body) return { ...row, ...body, type: body.type ?? row.event_type ?? row.kind ?? 'event' }
        if (row.event_type) return { ...row, type: row.event_type }
    }
    return row
}

/** Normalize source provenance without exposing account or permission fields. */
export function provenance(row: Record<string, unknown>, mask: Scrubber): NonNullable<Session['provenance']> {
    const claim = record(row.provenance) ?? row
    return {
        id: source_id(claim.id ?? row.id, mask) || undefined,
        origin: text(claim.origin ?? row.origin, mask, 500) || undefined,
        started: text(claim.started ?? row.started, mask, 500) || undefined,
        shell: text(claim.shell ?? row.shell, mask, 500) || undefined,
        source: text(claim.source, mask, 500) || undefined,
        consent: text(claim.consent, mask, 500) || undefined,
        license: text(claim.license, mask, 500) || undefined,
    }
}

/** Read a command, file edit or structured step after checking its source range. */
export function read_step(row: Record<string, unknown>, mask: Scrubber, fallback?: number): Step | undefined {
    const raw_start = row.t ?? row.start ?? row.beginning ?? (row.type ? undefined : fallback)
    const start = time(raw_start)
    if (start === undefined) return
    const increment = number(row.duration)
    const raw_end = row.t_end ?? row.end ?? (increment === undefined ? start : start + increment)
    const end = time(raw_end)
    if (end === undefined || end < start) return
    const exit = row.exit_code ?? row.exit
    return {
        id: uuid(), start, end,
        sourceId: source_id(row.sourceId ?? row.id, mask) || undefined,
        command: text(row.command ?? row.input ?? row.user_input, mask),
        output: terminal_text(row.output ?? row.content ?? row.system_output, mask),
        exit: typeof exit === 'number' && Number.isSafeInteger(exit) ? exit : null,
        cwd: text(row.cwd, mask) || undefined, path: text(row.path, mask) || undefined,
        diff: terminal_text(row.diff, mask) || undefined,
        inside: source_id(row.command_id ?? row.inside, mask) || undefined,
        state: text(row.state ?? row.change, mask, 100) || (row.interrupted === true ? 'interrupted' : row.t_end === null ? 'end-unobserved' : undefined),
    }
}

/** Read captured steps, labels and nested corrections without relying on physical file order. */
export function from_events(rows: unknown[], mask: Scrubber, legacy?: LegacyXml): Imported {
    requireThat(rows.length <= MAX_ROWS, 'Recording contains too many events')
    const steps: Step[] = [], notes: Note[] = [], history: Revision[] = []
    const frames: Frame[] = [...(legacy?.frames ?? [])]
    const timed_xml_output = Boolean(legacy?.frames.some(item => item[1] === 'o'))
    const layers = [layer('My notes', '#ffc777'), layer('Imported events')]
    const track = layers[1].id
    const track_pairs: [string, Layer][] = []
    const step_pairs: [string, Step][] = [], note_pairs: [string, string][] = []
    const annotations: Record<string, unknown>[] = [], corrections: Record<string, unknown>[] = []
    const legacy_depths = new Set<string>()
    const identical = new Set<string>()
    const ignored = { malformed: 0, broken: 0 }
    let title = text(legacy?.title, mask, 500), duration = 0
    let declared_duration: number | undefined
    let invalid_duration = false
    let { width, height } = dimensions(legacy?.width ?? 96, legacy?.height ?? 28)
    let source: Session['provenance']
    let history_rows: unknown[] = []
    for (const entry of rows) {
        let row = event_row(entry)
        if (!row) { ignored.malformed++; continue }
        if (identifier(row.id)) {
            let signature: string
            try {
                const candidate = row
                signature = JSON.stringify(Object.fromEntries(Object.keys(candidate).sort().map(key => [key, candidate[key]])))
            } catch { ignored.malformed++; continue }
            // Top-level key order can vary between otherwise identical flat records.
            if (identical.has(signature)) continue
            identical.add(signature)
        }
        if (row.type === 'session') {
            if (source) { ignored.malformed++; continue }
            source = provenance(row, mask)
            title = text(row.title, mask, 500) || source.id || ''
            if (row.duration !== undefined) {
                declared_duration = time(row.duration)
                invalid_duration = declared_duration === undefined
            }
            if (Array.isArray(row.review_history)) {
                requireThat(row.review_history.length <= 100_000, 'Recording contains too many review history entries')
                history_rows = row.review_history
            } else if (row.review_history !== undefined) ignored.malformed++
            const term = record(row.term)
            if (term) {
                try { ({ width, height } = dimensions(term.cols, term.rows)) }
                catch (error) { if (!(error instanceof Problem)) throw error; ignored.malformed++ }
            }
            if (Array.isArray(row.layers)) for (const [index, item] of row.layers.slice(0, 1000).entries()) {
                const original = record(item)
                if (!original) continue
                const id = source_id(original.id, mask)
                const name = text(original.name, mask, 500) || 'Timeline Level ' + index
                const next = index === 0 && name === layers[0].name ? layers[0] : layer(name, color(original.color))
                next.color = color(original.color) ?? next.color
                next.sourceId = source_id(original.sourceId ?? original.id, mask) || undefined
                if (next !== layers[0]) layers.push(next)
                track_pairs.push([id, next])
            }
            continue
        }
        if (row.type === 'annotation' || row.type === 'explanation') { annotations.push(row); continue }
        if (row.type === 'correction') { corrections.push(row); continue }
        if (row.type === 'resize') {
            const at = time(row.t)
            if (at === undefined) { ignored.malformed++; continue }
            try {
                const size = dimensions(row.cols, row.rows)
                frames.push([at, 'r', size.width + 'x' + size.height])
                duration = Math.max(duration, at)
            } catch (error) { if (!(error instanceof Problem)) throw error; ignored.malformed++ }
            continue
        }
        if (row.type && row.type !== 'command' && row.type !== 'file_edit' && row.type !== 'event') continue
        const content = row.content
        let captured_timing = false
        if (typeof content === 'string' && content.trimStart().startsWith('<')) {
            let inner: LegacyXml
            try { inner = legacy_xml(content) }
            catch (error) { if (!(error instanceof Problem)) throw error; ignored.malformed++; continue }
            captured_timing = inner.frames.some(item => item[1] === 'o')
            const first = inner.rows[0] ?? {}
            const start = inner.frames[0]?.[0]
            const end = inner.frames.at(-1)?.[0]
            row = { ...row, content: '', ...first, label: row.label ?? first.summary, id: row.id ?? first.id,
                depth: row.depth ?? first.depth, start: row.start ?? first.start ?? start, end: row.end ?? first.end ?? end }
            requireThat(frames.length + inner.frames.length <= MAX_ROWS, 'Recording contains too many terminal events')
            for (const item of inner.frames) frames.push(item)
        }
        const label = row.summary ?? row.annotation ?? row.label
        const step = read_step(row, mask, duration)
        if (!step || (!step.command && !step.output && !step.path && !step.diff && !label)) { ignored.malformed++; continue }
        const terminal = Boolean(step.command || step.output || step.path || step.diff)
        if (terminal) {
            steps.push(step)
            step_pairs.push([source_id(row.id, mask), step])
            if (!timed_xml_output && !captured_timing) {
                if (step.command) frames.push([step.start, 'o', '$ ' + step.command + '\r\n'])
                const captured = step.output || step.diff || ''
                if (captured) frames.push([step.end, 'o', captured.replace(/\r?\n/g, '\r\n') + '\r\n'])
            }
        }
        if (label) {
            const note = read_note({ ...row, kind: row.kind ?? 'step', text: label }, { layer: track, start: step.start, end: step.end }, mask)
            if (terminal) note.evidence = [step.id]
            note.sourceDepth = number(row.sourceDepth ?? row.depth)
            if (note.sourceDepth !== undefined) legacy_depths.add(note.id)
            notes.push(note)
            note_pairs.push([source_id(row.id, mask), note.id])
        }
        duration = Math.max(duration, step.end)
    }
    const ids = index_ids(step_pairs)
    for (const step of steps) if (step.inside) {
        const local = ids.get(step.inside)
        if (local && local !== step) step.inside = local.id
        else ignored.broken++
    }
    const tracks = index_ids(track_pairs)
    for (const row of annotations) {
        const target = source_id(row.target ?? row.event_id, mask)
        const step = ids.get(target)
        const standalone_start = time(row.start ?? row.at)
        const start = standalone_start ?? step?.start
        const end = time(row.end ?? step?.end ?? start)
        if (start === undefined || end === undefined || end < start) { ignored.broken++; continue }
        const explanation = row.type === 'explanation'
        const kind = row.kind ?? (explanation ? 'discovery' : row.mistake && row.mistake !== 'none' ? 'mistake' : 'step')
        const note = read_note({ ...row, kind, reason: explanation ? row.question : row.reason, text: row.text ?? row.summary ?? row.answer ?? row.goal },
            { layer: tracks.get(source_id(row.layer, mask))?.id ?? track, start, end }, mask)
        if (step) note.evidence = [...note.evidence, step.id]
        else if (target) { note.evidence.push(target); ignored.broken++ }
        if (row.schema_version || !row.origin) {
            note.sourceDepth = number(row.sourceDepth ?? row.depth)
            legacy_depths.add(note.id)
        }
        notes.push(note)
        note_pairs.push([source_id(row.id, mask), note.id])
        duration = Math.max(duration, end)
    }
    const note_ids = index_ids(note_pairs)
    ignored.broken += apply_corrections(notes, note_ids, corrections, history, mask)
    normalize_depth(notes, legacy_depths)
    link_notes(notes, note_ids, ids)
    const locals = new Map(notes.map(note => [note.id, note]))
    for (const entry of history) {
        for (const snapshot of [entry.before, entry.after]) {
            if (!snapshot) continue
            const local = locals.get(snapshot.id)
            snapshot.parent = note_ids.get(snapshot.parent) ?? (snapshot.parent || local?.parent || '')
            snapshot.evidence = snapshot.evidence.map(id => ids.get(id)?.id ?? id)
        }
    }
    const ordered = sanitize(frames.sort((a, b) => a[0] - b[0]), mask)
    duration = Math.max(duration, declared_duration ?? 0, ordered.at(-1)?.[0] ?? 0)
    const restored_history = read_event_history(history_rows, { notes: note_ids, layers: tracks, steps: ids, defaultLayer: track, duration }, mask)
    const timestamp = source?.started ? Date.parse(source.started) / 1000 : legacy?.timestamp ?? NaN
    const recording = { version: 2, width, height, duration, frames: ordered,
        masked: mask.count, reconstructed: true, timestamp: Number.isFinite(timestamp) ? timestamp : undefined }
    requireThat(steps.length || notes.length || ordered.some(frame => frame[1] === 'o'), 'No terminal events. Original content unavailable.')
    const warnings = [
        ignored.malformed ? `Skipped ${ignored.malformed} malformed event rows` : '',
        ignored.broken ? `Could not resolve ${ignored.broken} event references or corrections` : '',
        invalid_duration ? 'Ignored an invalid session duration' : '',
        restored_history.length < history_rows.length ? 'Skipped malformed review history entries' : '',
    ].filter(Boolean)
    return { title, steps: steps.length ? steps.sort((a, b) => a.start - b.start) : extract(recording), layers, notes,
        history: [...restored_history, ...history], recording, provenance: source, warnings, stepRefs: ids }
}

/** Apply recognized corrections in source timestamp order and retain the prior values. */
function apply_corrections(notes: Note[], links: Map<string, string | undefined>, rows: Record<string, unknown>[], history: Revision[], mask: Scrubber): number {
    const ids = new Map(notes.map((note, i) => [note.id, i]))
    const dependencies = index_ids(rows.map(row => [source_id(row.id, mask), source_id(row.target, mask)] as const))
    const timestamp = (row: Record<string, unknown>): number => {
        const at = typeof row.t_created === 'string' ? Date.parse(row.t_created) : NaN
        return Number.isFinite(at) ? at : -Infinity
    }
    let skipped = 0
    for (const row of rows.sort((a, b) => timestamp(a) - timestamp(b))) {
        let target = source_id(row.target, mask)
        const visited = new Set<string>()
        while (!links.has(target) && dependencies.has(target) && !visited.has(target) && visited.size < 1000) {
            visited.add(target)
            target = dependencies.get(target) ?? ''
        }
        const index = ids.get(links.get(target) ?? '')
        if (index === undefined) { skipped++; continue }
        const before = notes[index]
        const editor = text(row.author, mask, 500) || 'Imported reviewer'
        const after: Note = { ...before, editor }
        if (!correct(after, row.field, row.new, mask)) { skipped++; continue }
        if (hiddenKind(after.kind)) Object.assign(after, { text: '[PRIVATE]', tool: '', reason: '', effect: '', fix: '', goal: undefined, subtools: undefined })
        const at = timestamp(row)
        history.push({ at: Number.isFinite(at) ? new Date(at).toISOString() : '', who: editor,
            operation: row.field === 'reviewed' ? row.new === true ? 'Imported review accepted' : 'Imported review withdrawn' : 'Imported correction',
            sourceId: source_id(row.id, mask) || undefined, before: { ...before }, after: { ...after } })
        notes[index] = after
    }
    return skipped
}

/** Apply only valid corrections to fields represented by a note. */
function correct(note: Note, field: unknown, value: unknown, mask: Scrubber): boolean {
    switch (field) {
        case 'reviewed': return typeof value === 'boolean'
        case 'summary': case 'text': case 'goal': case 'tool': case 'mistake': case 'mistake_note': case 'reason': case 'effect': case 'fix':
            if (value !== null && typeof value !== 'string') return false
            if (field === 'mistake') {
                note.mistake = text(value, mask, 100)
                note.kind = !note.mistake || note.mistake === 'none' ? 'step' : 'mistake'
            } else note[field === 'summary' ? 'text' : field === 'mistake_note' ? 'reason' : field] = text(value, mask)
            return true
        case 'result':
            if (value !== 'unknown' && outcome(value) === 'unknown') return false
            note.result = outcome(value)
            return true
        case 'depth':
            if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < -2 || value > 1000) return false
            note.sourceDepth = value
            return true
        case 'subtools':
            if (value !== null && (!Array.isArray(value) || value.some(item => typeof item !== 'string'))) return false
            note.subtools = strings(value, mask)
            return true
        case 'secrets':
            if (value !== null && !Array.isArray(value)) return false
            note.secrets = secret_indicators(value)
            return true
        default: return false
    }
}

/** Translate the legacy enter/continue/exit depth tokens into parent links. */
function normalize_depth(notes: Note[], legacy: Set<string>): void {
    const context: Note[] = []
    for (const note of [...notes].sort((a, b) => a.start - b.start || a.end - b.end)) {
        const transition = note.sourceDepth
        if (transition === undefined || !legacy.has(note.id)) continue
        note.depth = context.length
        if (!note.parent) note.parent = context.at(-1)?.id ?? ''
        if (transition === -1) context.push(note)
        else if (transition > 0) context.length = Math.max(0, context.length - transition)
    }
}

/** Write interoperable structured events alongside the full archive review. */
export function write_events(session: Session): string {
    const rows: unknown[] = [{ type: 'session', schema: 'events-v1', id: session.id, title: session.title,
        origin: 'import', started: session.createdAt, term: { cols: session.recording.width, rows: session.recording.height },
        duration: time(session.recording.duration),
        provenance: session.provenance ?? { source: session.source, consent: session.consent, license: session.license },
        layers: session.layers, review_history: session.history.length ? session.history : undefined }]
    const ids = new Set(session.steps.map(step => step.id))
    for (const step of session.steps) rows.push({ ...step, type: step.path ? 'file_edit' : 'command', t: step.start, t_end: step.end,
        duration: step.end - step.start, exit_code: step.exit, command_id: step.inside })
    for (const note of session.notes) rows.push({ ...note, type: 'annotation', target: note.evidence.find(id => ids.has(id)), summary: note.text })
    return rows.map(row => JSON.stringify(row)).join('\n') + '\n'
}
