// External
import { describe, expect, it } from 'bun:test'
import { strToU8, zipSync } from 'fflate'
// Ours
import { annotation, writeCast } from '../domain/cast'
import { archive, decode, imported, packageIssues, packageSession, type AudioResource } from '../domain/interchange'
import { write_events } from '../domain/interchange/events'
import { Scrubber } from '../domain/privacy'
import { edit } from '../domain/review'
import { visible_session } from '../domain/visibility'

const cast = '{"version":2,"width":80,"height":24,"title":"Install package"}\n[0.5,"o","$ setup\\r\\n"]\n[1.5,"o","Installed\\r\\n"]\n'

/** A synthetic 16-bit, single-sample, mono PCM WAV for archive verification. */
function audio(id: string, speaker?: string): AudioResource {
    const data = Buffer.alloc(46)
    data.write('RIFF', 0)
    data.writeUInt32LE(38, 4)
    data.write('WAVEfmt ', 8)
    data.writeUInt32LE(16, 16)
    data.writeUInt16LE(1, 20)
    data.writeUInt16LE(1, 22)
    data.writeUInt32LE(8000, 24)
    data.writeUInt32LE(16000, 28)
    data.writeUInt16LE(2, 32)
    data.writeUInt16LE(16, 34)
    data.write('data', 36)
    data.writeUInt32LE(2, 40)
    return { id, data, mime: 'audio/wav', caption: '00:00:00.000 --> 00:00:00.125\nAn interview excerpt.',
        speaker, role: speaker ? 'interview' : undefined }
}

/** Encode archive bytes as submitted by the upload endpoint. */
function upload(bytes: Uint8Array): {archive: true; cast: string} {
    return { archive: true, cast: Buffer.from(bytes).toString('base64') }
}

describe('Fall structured event imports', () => {
    it('reconstructs wrapped and out-of-order events, corrections and source provenance', () => {
        // Synthetic fixture expressed in the published Fall events-v1 fields.
        const rows = [
            { type: 'session', schema: 'events-v1', id: 'foreign-session', origin: 'live', started: '2026-11-11T09:00:00Z',
                term: { cols: 120, rows: 32 }, provenance: { source: 'terminal', consent: 'consented', license: 'CC0-1.0' } },
            { type: 'correction', id: 'fix-2', target: 'fix-1', field: 'result', old: 'unknown', new: 'success', author: 'Reviewer', t_created: '2026-11-11T10:00:00Z' },
            { type: 'annotation', id: 'label-1', target: 'cmd-1', goal: 'Create a config', tool: 'setup', result: 'unknown', mistake: 'none',
                summary: 'Initial model output', depth: -1, schema_version: '1.0', secrets: ['password_prompt', 'unexpected value'] },
            { type: 'event', event: { type: 'command', id: 'cmd-1', t: 1, t_end: 6, duration: 5, command: 'setup', cwd: '/task', exit_code: 0, output: 'Created' } },
            { type: 'file_edit', id: 'edit-1', t: 2, t_end: 6, path: '/task/app.conf', tool: 'setup', command: 'setup', command_id: 'cmd-1', change: 'created', diff: '+enabled=yes' },
            { type: 'explanation', id: 'reason-1', target: 'edit-1', question: 'Why edit the file?', answer: 'To enable it.', source: 'typed', author: 'Recorder', depth: 1 },
            { type: 'correction', id: 'fix-1', target: 'label-1', field: 'summary', old: 'Initial model output', new: 'Created the configuration.', author: 'Reviewer', t_created: '2026-11-11T09:59:00Z' },
        ]
        const input = [JSON.stringify(rows[0]), '{malformed', ...rows.slice(1).map(row => JSON.stringify(row)), JSON.stringify(rows[3])].join('\n')
        const { s } = imported('current-owner', { cast: input }, new Scrubber())
        expect(s.owner).toBe('current-owner')
        expect(s.consent).toBe('Private')
        expect(s.license).toBe('Unspecified')
        expect(s.provenance).toMatchObject({ id: 'foreign-session', consent: 'consented', license: 'CC0-1.0' })
        expect(s.recording).toMatchObject({ width: 120, height: 32, duration: 6, reconstructed: true })
        expect(s.steps.map(step => step.sourceId)).toEqual(['cmd-1', 'edit-1'])
        expect(s.steps[1]).toMatchObject({ inside: s.steps[0].id, diff: '+enabled=yes', state: 'created' })
        expect(s.notes[0]).toMatchObject({ sourceId: 'label-1', status: 'pending', result: 'success', text: 'Created the configuration.',
            evidence: [s.steps[0].id], sourceDepth: -1, secrets: ['password_prompt'] })
        expect(s.notes[1]).toMatchObject({ sourceId: 'reason-1', author: 'Recorder', text: 'To enable it.', parent: s.notes[0].id })
        expect(s.history.map(entry => entry.sourceId)).toEqual(['fix-1', 'fix-2'])
        expect(s.history[0].before?.text).toBe('Initial model output')
        expect(s.history[1].before?.result).toBe('unknown')
        expect(s.importWarnings).toContain('Skipped 1 malformed event rows')

        const restored = imported('current-owner', { cast: write_events(s) }, new Scrubber()).s
        expect(restored.history.map(entry => entry.sourceId)).toEqual(['fix-1', 'fix-2'])
        expect(restored.history[0].before).toMatchObject({ id: restored.notes[0].id, text: 'Initial model output', evidence: [restored.steps[0].id] })
        expect(restored.history[1].after?.result).toBe('success')
        expect(restored.notes[0]).toMatchObject({ status: 'pending', result: 'success', text: 'Created the configuration.' })
    })

    it('does not silently attach an annotation to one of two conflicting source IDs', () => {
        const result = decode(JSON.stringify([
            { type: 'command', id: 'duplicate', t: 0, command: 'a', output: 'A' },
            { type: 'command', id: 'duplicate', t: 1, command: 'b', output: 'B' },
            { type: 'annotation', id: 'unattached', target: 'duplicate', text: 'Keeps an unresolved reference', start: 0, end: 1 },
        ]), new Scrubber())
        expect(result.steps.map(step => step.sourceId)).toEqual(['duplicate', 'duplicate'])
        expect(result.notes[0].evidence).toEqual(['duplicate'])
        expect(result.warnings?.[0]).toContain('Could not resolve 1')
    })

    it('keeps bounded JSONL snapshots and reimports the resulting draft archive', () => {
        const row = { ...annotation('foreign-track', 3, 6, 'Reviewed step'), id: 'foreign-note' }
        const history = [
            { operation: 'Correction at the final frame', sourceId: 'within-recording', after: row },
            { operation: 'Correction past the final frame', sourceId: 'outside-recording', after: { ...row, start: 5, end: 60 } },
        ]
        const source = [
            { type: 'session', id: 'foreign-session', review_history: history },
            { type: 'command', id: 'command', t: 1, t_end: 6, command: 'configure', output: 'Ready' },
        ].map(value => JSON.stringify(value)).join('\n')
        const session = imported('first-owner', { cast: source }, new Scrubber()).s
        expect(session.duration).toBe(6)
        expect(session.history.map(entry => entry.sourceId)).toEqual(['within-recording'])
        expect(session.importWarnings).toContain('Skipped malformed review history entries')

        const reimported = imported('second-owner', upload(packageSession(session, [], true)), new Scrubber()).s
        expect(reimported.duration).toBe(6)
        expect(reimported.history).toHaveLength(1)
        expect(reimported.history[0].after).toMatchObject({ start: 3, end: 6, text: 'Reviewed step' })
    })

    it('preserves history in a quiet recording tail across JSONL export and import', () => {
        const recording = [
            { version: 3, term: { cols: 80, rows: 24 }, duration: 60 },
            [1, 'o', '$ configure\r\n'], [4, 'o', 'Ready\r\n'], [1, 'x', '0'],
        ].map(value => JSON.stringify(value)).join('\n')
        const original = imported('first-owner', { cast: recording }, new Scrubber()).s
        expect(original.duration).toBe(60)
        expect(original.steps[0].end).toBe(6)
        const deleted = annotation(original.layers[0].id, 60, 60, 'Deleted after the last terminal event')
        original.history.push({ at: '2026-11-11T09:00:00Z', who: 'Reviewer', operation: 'Delete', sourceId: 'delete-in-tail', before: deleted })

        const exported = write_events(original)
        const restored = imported('second-owner', { cast: exported }, new Scrubber()).s
        expect(restored.duration).toBe(60)
        expect(restored.steps[0].end).toBe(6)
        expect(restored.history[0]).toMatchObject({ sourceId: 'delete-in-tail', before: { start: 60, end: 60, text: deleted.text } })
        expect(restored.importWarnings).toBeUndefined()

        const oversized = exported.replace('"duration":60', '"duration":31536000')
        const unbounded = imported('second-owner', { cast: oversized }, new Scrubber()).s
        expect(unbounded.duration).toBe(6)
        expect(unbounded.history).toEqual([])
        expect(unbounded.importWarnings).toContain('Ignored an invalid session duration')
        expect(unbounded.importWarnings).toContain('Skipped malformed review history entries')
    })
})

describe('LibreCode session archives', () => {
    it('round-trips replay, notes, historical status, references and separately labeled speakers', () => {
        const original = imported('first-owner', { cast }, new Scrubber()).s
        const first = { ...annotation(original.layers[0].id, 0.5, 1.5, 'Configure package'), status: 'accepted' as const,
            evidence: [original.steps[0].id], sourceId: 'author-original', kind: 'goal' }
        const child = { ...annotation(original.layers[0].id, 1.5, 1.5, 'Validate setup'), parent: first.id }
        original.notes.push(first, child)
        original.history.push({ at: '2026-11-11T09:00:00Z', who: 'Author', operation: 'Create', after: first })
        original.mission = 'Install and verify a package\nVerify the service again.'
        original.plan = 'Configure first'
        original.checks = ['{"command":"setup --version","timeout":30}']
        original.environment = '{"uname -s":"Linux"}'
        original.training = true
        original.allowCloud = true
        original.consent = 'consented'
        original.license = 'CC0-1.0'
        const clips = [audio('operator', 'Operator'), audio('reviewer', 'Reviewer')]
        clips[0].sourceId = 'fall-operator'
        original.questions[0].sourceId = 'fall-question'
        const former_question = original.questions[1].id
        expect(packageIssues(original, clips)).toEqual([])

        const payload = upload(packageSession(original, clips))
        const result = imported('second-owner', payload, new Scrubber())
        expect(result.files && Object.keys(result.files)).toContain('events.jsonl')
        expect(result.s.owner).toBe('second-owner')
        expect(result.s.training).toBe(false)
        expect(result.s.allowCloud).toBe(false)
        expect(result.s.consent).toBe('Private')
        expect(result.s.provenance?.consent).toBe('consented')
        expect(result.s.mission).toBe(original.mission)
        expect(result.s.checks).toEqual(original.checks)
        expect(result.s.environment).toBe(original.environment)
        expect(result.s.recording.frames).toEqual(original.recording.frames)
        expect(result.s.notes[0]).toMatchObject({ status: 'pending', evidence: [result.s.steps[0].id], sourceId: 'author-original' })
        expect(result.s.notes[1].parent).toBe(result.s.notes[0].id)
        expect(result.s.history[0].after?.id).toBe(result.s.notes[0].id)
        expect(result.s.history.at(-1)?.before?.status).toBe('accepted')
        expect(result.clips).toHaveLength(2)
        expect(result.clips[0].id).not.toBe(clips[0].id)
        expect(result.clips[0]).toMatchObject({ speaker: 'Operator', role: 'interview', caption: clips[0].caption, sourceId: 'fall-operator' })
        expect(result.clips[1].sourceId).toBe('reviewer')
        expect([...result.clips[0].data]).toEqual([...clips[0].data])
        expect(result.s.questions[0].sourceId).toBe('fall-question')
        expect(result.s.questions[1]).toMatchObject({ sourceId: former_question })
        expect(result.s.questions[1].id).not.toBe(former_question)

        const repeated = imported('third-owner', upload(packageSession(result.s, result.clips)), new Scrubber())
        expect(repeated.clips.map(clip => clip.sourceId)).toEqual(['fall-operator', 'reviewer'])
        expect(repeated.s.questions.map(question => question.sourceId)).toEqual(result.s.questions.map(question => question.sourceId))
    })

    it('preserves a private interval declared in the cast when the review omits it', () => {
        const source = imported('first-owner', { cast }, new Scrubber()).s
        const protection = { ...annotation(source.layers[0].id, 1.5, 1.5, 'Private section'), kind: 'secret' }
        const files = zipSync({
            'recording.asciinema': strToU8(writeCast(source.recording, source.title, [protection], source.layers)),
            'session.yaml': strToU8('version: 2.0\nstatus: draft\n'),
            'review.json': strToU8(JSON.stringify({ version: 1, layers: source.layers, notes: [] })),
        })
        const restored = imported('second-owner', upload(files), new Scrubber()).s
        expect(restored.notes).toHaveLength(1)
        expect(restored.notes[0]).toMatchObject({ kind: 'secret', start: 1.5, end: 1.5, status: 'pending' })
        expect(visible_session(restored).recording.frames.some(frame => frame[2].includes('Installed'))).toBe(false)
    })

    it('relinks recovered private notes to surviving parents and evidence and clears missing links', () => {
        const source = imported('first-owner', { cast }, new Scrubber()).s
        const track = source.layers[0]
        const omitted = annotation(track.id, 0, 1.5, 'Missing parent')
        const parent = { ...annotation(track.id, 0, 1.5, 'Keep this parent'), sourceId: 'stable-goal', parent: omitted.id }
        const linked = { ...annotation(track.id, 1.5, 1.5, 'Private section'), kind: 'secret', sourceId: 'protected-section',
            parent: parent.id, evidence: ['stable-step', 'missing-evidence'] }
        const dangling = { ...annotation(track.id, 1.5, 1.5, 'Other private section'), kind: 'secret', sourceId: 'other-section',
            parent: omitted.id, evidence: ['missing-evidence'] }
        const nested = { ...annotation(track.id, 1.5, 1.5, 'Nested private section'), kind: 'secret', sourceId: 'nested-section', parent: linked.id }
        const files = zipSync({
            'recording.asciinema': strToU8(writeCast(source.recording, source.title, [parent, omitted, linked, dangling, nested], [track])),
            'session.yaml': strToU8('version: 2.0\nstatus: draft\n'),
            'review.json': strToU8(JSON.stringify({ version: 1, layers: [track], notes: [{ ...parent, id: 'rekeyed-note' }],
                steps: [{ ...source.steps[0], id: 'rekeyed-step', sourceId: 'stable-step' }] })),
        })
        const restored = imported('second-owner', upload(files), new Scrubber()).s
        const [local_parent, first, second, child] = restored.notes
        expect(local_parent).toMatchObject({ sourceId: 'stable-goal', parent: '' })
        expect(first).toMatchObject({ sourceId: 'protected-section', parent: local_parent.id, evidence: [restored.steps[0].id] })
        expect(second).toMatchObject({ sourceId: 'other-section', parent: '', evidence: [] })
        expect(child).toMatchObject({ sourceId: 'nested-section', parent: first.id })
        const actor = { id: 'second-owner', name: 'Owner', email: '', admin: false, configure: false }
        for (const note of [first, second, child]) {
            expect(edit(restored, actor, { reason: 'Reviewed later' }, new Scrubber(), note).id).toBe(note.id)
        }
    })

    it('does not use a review note to resolve a duplicated parent ID in the cast', () => {
        const source = imported('first-owner', { cast }, new Scrubber()).s
        const track = source.layers[0]
        const first = { ...annotation(track.id, 0, 1, 'First parent candidate'), id: 'duplicate' }
        const second = { ...annotation(track.id, 1, 1.5, 'Second parent candidate'), id: 'duplicate' }
        const protection = { ...annotation(track.id, 1.5, 1.5, 'Private section'), kind: 'secret', parent: 'duplicate' }
        const files = zipSync({
            'recording.asciinema': strToU8(writeCast(source.recording, source.title, [first, second, protection], [track])),
            'session.yaml': strToU8('version: 2.0\nstatus: draft\n'),
            'review.json': strToU8(JSON.stringify({ version: 1, layers: [track], notes: [first] })),
        })
        const restored = imported('second-owner', upload(files), new Scrubber()).s
        expect(restored.notes[0].sourceId).toBe('duplicate')
        expect(restored.notes[1]).toMatchObject({ kind: 'secret', parent: '' })
        expect(restored.importWarnings).toContain('Some annotation or track IDs are ambiguous')
        expect(visible_session(restored).recording.frames.some(frame => frame[2].includes('Installed'))).toBe(false)
    })

    it('leaves a usable annotation track when importing an empty review', () => {
        const files = zipSync({ 'recording.asciinema': strToU8(cast), 'session.yaml': strToU8('version: 2.0\nstatus: draft\n'),
            'review.json': strToU8('{"version":1,"layers":[],"notes":[]}') })
        const restored = imported('owner', upload(files), new Scrubber()).s
        const note = edit(restored, { id: 'owner', name: 'Owner', email: '', admin: false, configure: false }, { text: 'First note' }, new Scrubber())
        expect(restored.layers[0].name).toBe('My notes')
        expect(note.layer).toBe(restored.layers[0].id)
    })

    it('rejects a transcript shared by an explicit and an inferred audio pairing', () => {
        const operator = audio('operator'), reviewer = audio('reviewer')
        const labels = [{ file: 'interviews/reviewer.wav', transcript: 'interviews/operator.txt', speaker: 'Reviewer', role: 'interview' }]
        const files = zipSync({ 'recording.asciinema': strToU8(cast),
            'session.yaml': strToU8('version: 2.0\nstatus: draft\naudio: ' + JSON.stringify(labels) + '\n'),
            'interviews/operator.wav': operator.data, 'interviews/reviewer.wav': reviewer.data, 'interviews/operator.txt': strToU8(operator.caption) })
        expect(() => imported('owner', upload(files), new Scrubber())).toThrow('cannot be shared')
    })

    it('labels incomplete exports as drafts and rejects an archive that falsely claims completion', () => {
        const session = imported('owner', { cast }, new Scrubber()).s
        const clip = audio('one', 'Operator')
        expect(packageIssues(session, [clip])).toContain('Record each of the two interview speakers separately and label their audio')
        expect(() => packageSession(session, [clip])).toThrow('The terminal recording needs annotations')
        const partial = imported('owner', upload(packageSession(session, [clip], true)), new Scrubber())
        expect(partial.s.importWarnings).toContain('Imported as an incomplete session archive')
        expect(partial.clips).toHaveLength(1)

        const forged = zipSync({ 'recording.asciinema': strToU8(cast), 'session.yaml': strToU8('version: 2.0\nstatus: complete\n') })
        expect(() => imported('owner', upload(forged), new Scrubber())).toThrow('claims completion')
    })

    it('preserves a missing follow-up recording as an unresolved draft requirement', () => {
        const session = imported('owner', { cast }, new Scrubber()).s
        session.notes.push(annotation(session.layers[0].id, 0.5, 1.5, 'Setup completed'))
        session.questions[0].clip = 'missing-followup'
        const clips = [audio('operator', 'Operator'), audio('reviewer', 'Reviewer')]
        const result = imported('owner', upload(packageSession(session, clips, true)), new Scrubber())
        expect(result.s.questions[0].clip).toBeDefined()
        expect(packageIssues(result.s, result.clips)).toContain('The package lacks audio linked from a follow-up question')
        expect(() => packageSession(result.s, result.clips)).toThrow('lacks audio linked')
    })

    it('rejects invalid archive paths, checksums and YAML metadata without exposing member text', () => {
        const inputs = { 'recording.asciinema': strToU8(cast), 'session.yaml': strToU8('version: "2.0"\n') }
        const unsafe_path = zipSync({ ...inputs, '../outside.txt': strToU8('synthetic file') })
        expect(() => archive(upload(unsafe_path).cast)).toThrow('Invalid or duplicate filename')
        const damaged = zipSync(inputs, { level: 0 })
        const view = new DataView(damaged.buffer, damaged.byteOffset, damaged.byteLength)
        const local_data = 30 + view.getUint16(26, true) + view.getUint16(28, true)
        damaged[local_data] ^= 1
        expect(() => archive(upload(damaged).cast)).toThrow('integrity check')
        const aliases = zipSync({ ...inputs, 'session.yaml': strToU8('version: "2.0"\nmission: &ref test\nplan: *ref\n') })
        expect(() => imported('owner', upload(aliases), new Scrubber())).toThrow('cannot use aliases')
    })
})
