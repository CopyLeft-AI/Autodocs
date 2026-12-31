// External
import { describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
// Ours
import { annotation, readCast, writeCast } from '../domain/cast'
import { visible_session } from '../domain/visibility'
import { catalog_document, install_catalog } from '../knowledge/catalog'
import { digest, plan_migration, public_plan, type MigrationOptions } from '../migration/plan'
import { reverse_snapshot } from '../migration/reverse'
import { account_map, migration_policy, source_tables } from '../migration/source'
import { apply_migration, reverse_selection, undo_migration } from '../migration/workspace'

const owner = '00000000-0000-4000-8000-000000000001'
const reader = '00000000-0000-4000-8000-000000000002'
const current_owner = '00000000-0000-4000-8000-000000000003'
const current_reader = '00000000-0000-4000-8000-000000000004'
const recording_id = '00000000-0000-4000-8000-000000000005'
const timeline_id = '00000000-0000-4000-8000-000000000006'
const annotation_id = '00000000-0000-4000-8000-000000000007'
const recorded_at = '2024-01-02T03:04:05.000Z'
const cast = '{"version":2,"width":80,"height":24,"duration":3}\n[1,"o","$ setup\\r\\n"]\n[2,"o","private-output\\r\\n"]\n[3,"o","setup complete\\r\\n"]\n'

/** Synthetic rows in the supported historical schema. */
function fixture() {
    return {
        users: [{ id: owner, name: 'Owner', email: 'owner@example.test', password_hash: 'old-password-hash', role: 'admin' },
            { id: reader, name: 'Reader', email: 'reader@example.test', password_hash: 'other-old-password-hash', role: 'admin' }],
        terminal_sessions: [{ id: recording_id, title: 'Install package', duration_seconds: 3, created_at: recorded_at, recording: cast,
            content: '{"version":2,"events":[]}', legacy_imported: true }],
        terminal_session_access: [{ user_id: owner, terminal_session_id: recording_id, owner: true, can_annotate: false },
            { user_id: reader, terminal_session_id: recording_id, owner: false, can_annotate: true }],
        annotation_layers: [{ id: timeline_id, terminal_session_id: recording_id, title: 'Legacy review', position: 0 }],
        annotations: [{ id: annotation_id, terminal_session_id: recording_id, layer_id: timeline_id, start_ms: 1000, end_ms: 1500,
            text: 'Install package', depth: -1, origin: 'ai', ai_model: 'Historical annotator', author_name: 'Local model' }],
        annotation_revisions: [{ id: '18', terminal_session_id: recording_id, annotation_id, action: 'Update', actor_name: 'Reviewer',
            before: { id: annotation_id, layerId: timeline_id, startMs: 1000, endMs: 1500, text: 'Prepare package', origin: 'ai' },
            after: { id: annotation_id, layerId: timeline_id, startMs: 1000, endMs: 1500, text: 'Install package', origin: 'ai' }, created_at: recorded_at }],
    }
}

const mapping = account_map({ [owner]: current_owner, [reader]: current_reader })
const options: MigrationOptions = { source: 'fixture', target: '/synthetic/workspace.sqlite', includeShares: false, retainOriginal: false,
    policy: migration_policy(undefined) }

/** Set up an isolated in-memory workspace with the application's catalog hooks. */
function workspace(): Database {
    const db = new Database(':memory:')
    db.exec(`PRAGMA foreign_keys=ON;
        CREATE TABLE accounts(id TEXT PRIMARY KEY,admin INTEGER);
        CREATE TABLE sessions(id TEXT PRIMARY KEY,owner TEXT REFERENCES accounts(id),sha TEXT,revision INTEGER,summary TEXT,data TEXT,original BLOB);
        CREATE TABLE shares(session TEXT REFERENCES sessions(id) ON DELETE CASCADE,person TEXT REFERENCES accounts(id),role TEXT,until INTEGER,PRIMARY KEY(session,person));
        CREATE TABLE fingerprints(session TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,owner TEXT,fingerprint TEXT);
        CREATE TABLE documents(id TEXT PRIMARY KEY,owner TEXT,path TEXT,body TEXT,created TEXT);
        CREATE TABLE guides(id TEXT PRIMARY KEY,owner TEXT,data TEXT);
        CREATE TABLE jobs(id TEXT PRIMARY KEY,session TEXT REFERENCES sessions(id) ON DELETE CASCADE);
        CREATE TABLE excerpts(id TEXT PRIMARY KEY,source TEXT REFERENCES sessions(id) ON DELETE CASCADE,hash TEXT UNIQUE,start REAL,end REAL,
            purpose TEXT,revision INTEGER,until INTEGER,request TEXT);`)
    install_catalog(db)
    db.run('INSERT INTO accounts VALUES (?,0),(?,0)', [current_owner, current_reader])
    return db
}

describe('migration planning and decoding', () => {
    it('requires explicit owner mapping and keeps sharing opt-in', () => {
        const source = source_tables(fixture())
        const no_map = plan_migration(source, account_map({ [reader]: current_reader }), options)
        expect(no_map.counts).toMatchObject({ users: 2, mapped: 1, ready: 0, blocked: 1, grants: 0 })
        expect(no_map.unresolved).toContainEqual({ table: 'terminal_sessions', legacyId: recording_id, issue: 'Owner has no explicit current account mapping' })
        const preview = plan_migration(source, mapping, options)
        expect(preview.recordings[0].grants).toEqual([])
        const shared = plan_migration(source, mapping, { ...options, includeShares: true })
        expect(shared.recordings[0].grants).toEqual([{ legacy: reader, person: current_reader }])
        expect(shared.accounts.find(account => account.legacy === reader)?.received).toBe(1)
        expect(() => account_map({ [owner]: current_owner, [reader]: current_owner })).toThrow('distinct')
    })

    it('preserves historical IDs, dates, and revision snapshots, and retains originals only by request', () => {
        const source = source_tables(fixture())
        const plan = plan_migration(source, mapping, options)
        const item = plan.recordings[0]
        expect(item.session).toMatchObject({ id: recording_id, owner: current_owner, createdAt: recorded_at, kept: false,
            training: false, allowCloud: false, consent: 'Private' })
        expect(item.session.layers.find(track => track.sourceId === timeline_id)?.name).toBe('Legacy review')
        const note = item.session.notes.find(current => current.sourceId === annotation_id)
        expect(note).toMatchObject({ text: 'Install package', model: 'Historical annotator', sourceDepth: -1, status: 'pending' })
        expect(item.session.history[0]).toMatchObject({ sourceId: '18', at: recorded_at, before: { id: note?.id, text: 'Prepare package' }, after: { id: note?.id, text: 'Install package' } })
        expect(item.originalAvailable).toBe(true)
        expect(item.original).toBeNull()
        const retained = plan_migration(source, mapping, { ...options, retainOriginal: true }).recordings[0]
        expect(retained.original).toBe(cast)
        const blocked = plan_migration(source, mapping, { ...options, retainOriginal: true, policy: { allowOriginal: false, terms: [] } })
        expect(blocked.retentionBlocked).toBe(true)
        expect(blocked.counts.retained).toBe(0)
        expect(blocked.warnings[2]).toContain('forbids retaining')
    })

    it('applies strict retention policy to preview and refuses even a guarded write', () => {
        const db = workspace()
        try {
            const source = source_tables(fixture())
            const enabled = { allowOriginal: true, terms: ['synthetic redaction'] }
            const requested = { ...options, retainOriginal: true }
            const permissive = plan_migration(source, mapping, { ...requested, policy: migration_policy(enabled) })
            expect(permissive.recordings[0].original).toBe(cast)
            expect(migration_policy(undefined, true).allowOriginal).toBe(false)
            const policy = migration_policy(enabled, true)
            expect(policy).toEqual({ allowOriginal: false, terms: enabled.terms })
            const strict = plan_migration(source, mapping, { ...requested, policy })
            expect(strict.digest).not.toBe(permissive.digest)
            expect(public_plan(strict, true)).toMatchObject({ retentionBlocked: true, counts: { retained: 0 } })
            expect(strict.recordings[0].original).toBeNull()
            expect(() => apply_migration(db, strict, permissive.digest)).toThrow('migration input or policy changed')
            expect(() => apply_migration(db, strict, strict.digest)).toThrow('forbids retaining')
            expect(db.query('SELECT id FROM sessions').get()).toBeNull()
        } finally { db.close() }
    })

    it('excludes credentials and privileges from the digest and from plan output', () => {
        const first = fixture(), second = fixture()
        second.users[0].password_hash = 'different-password-hash'
        second.users[0].role = 'user'
        second.terminal_session_access.reverse()
        const preview = plan_migration(source_tables(first), mapping, options)
        const same = plan_migration(source_tables(second), mapping, options)
        expect(preview.digest).toBe(same.digest)
        expect(preview.sourceHash).toBe(same.sourceHash)
        const outward = JSON.stringify(public_plan(preview, false))
        expect(outward).not.toContain('password_hash')
        expect(outward).not.toContain('private-output')
        expect(outward).not.toContain('owner@example.test')
        expect(outward).toContain(`/api/terminal-sessions/${recording_id}`)
        second.terminal_sessions[0].title = 'Changed recording title'
        expect(plan_migration(source_tables(second), mapping, options).digest).not.toBe(preview.digest)
    })

    it('reports ambiguous ownership and retains a readable session when replay is absent', () => {
        const fixture_only = fixture()
        fixture_only.terminal_sessions[0] = { ...fixture_only.terminal_sessions[0], recording: '', content: 'Earlier attempt\n-1\nFinal check\n1' }
        const decoded = plan_migration(source_tables(fixture_only), mapping, options).recordings[0]
        expect(decoded.replay).toBe('unavailable')
        expect(decoded.session.recording.frames).toEqual([])
        expect(decoded.session.notes.length).toBeGreaterThan(0)
        expect(decoded.originalAvailable).toBe(false)
        fixture_only.terminal_session_access[1].owner = true
        const rejected = plan_migration(source_tables(fixture_only), mapping, options)
        expect(rejected.recordings).toEqual([])
        expect(rejected.unresolved[0].issue).toContain('ambiguous')
    })

    it('recovers deleted timeline snapshots and historical analysis metadata', () => {
        const base = fixture(), older = base.annotation_revisions[0]
        const source = source_tables({ ...base, annotation_revisions: [
            { ...older, id: '18', action: 'layer-delete', summary: 'Raw old note excerpt',
                before: { layer: { id: timeline_id, title: 'Archived timeline', position: 0 }, annotations: [older.before] }, after: null },
            { ...older, id: '19', action: 'ai-analysis', before: null, after: { annotate: { backend: 'local', model: 'Legacy model', apiKey: 'ignored' } } },
        ] })
        const session = plan_migration(source, mapping, options).recordings[0].session
        const history = session.history
        expect(history[0]).toMatchObject({ sourceId: '18', operation: 'layer-delete (Archived timeline)', before: { text: 'Prepare package' } })
        expect(history[1]).toMatchObject({ sourceId: '19', operation: 'ai-analysis (Annotation model Legacy model (local))' })
        expect(JSON.stringify(history)).not.toContain('Raw old note excerpt')
        expect(JSON.stringify(history)).not.toContain('apiKey')
        const reversed = reverse_snapshot([{ legacy: recording_id, legacyOwner: owner, session, grants: [] }])
        expect(reversed.annotation_revisions[0]).toMatchObject({ action: 'layer-delete', before: { layer: { title: 'Archived timeline' } } })
        expect(reversed.annotation_revisions[1]).toMatchObject({ action: 'ai-analysis', after: { annotate: { backend: 'local', model: 'Legacy model' } } })
        const reopened = plan_migration(source_tables(reversed), mapping, options).recordings[0].session.history
        expect(reopened.map(entry => ({ action: entry.operation, id: entry.sourceId }))).toEqual([
            { action: 'layer-delete (Archived timeline)', id: '18' }, { action: 'ai-analysis (Annotation model Legacy model (local))', id: '19' },
        ])
        expect(reopened[0].before?.text).toBe('Prepare package')
    })

    it('keeps free-form context for a private historical note out of import and reverse export', () => {
        const base = fixture(), older = base.annotation_revisions[0]
        const excerpt = 'Synthetic detail from a private note'
        const note = { ...base.annotations[0], kind: 'secret', start_ms: 2000, end_ms: 2000, text: excerpt }
        const before = { ...older.before, startMs: 2000, endMs: 2000, text: excerpt }
        const input = { ...base, annotations: [note], annotation_revisions: [{ ...older, action_context: excerpt, before, after: null }] }
        const source = source_tables(input)
        expect(source.tables.annotation_revisions[0]).not.toHaveProperty('action_context')
        const session = plan_migration(source, mapping, options).recordings[0].session
        const visible = visible_session(session)
        expect(visible.history[0]).toMatchObject({ operation: 'Update', before: { text: '[PRIVATE]' } })
        expect(JSON.stringify(visible)).not.toContain(excerpt)

        session.history[0].operation = `Update (${excerpt})`
        const reversed = reverse_snapshot([{ legacy: recording_id, legacyOwner: owner, session, grants: [] }])
        expect(reversed.annotation_revisions[0].action).toBe('Update')
        expect(reversed.annotation_revisions[0]).not.toHaveProperty('action_context')
        expect(JSON.stringify(reversed)).not.toContain(excerpt)
    })

    it('keeps cast privacy when a relational note shares its ID and protects both source intervals', () => {
        const db = workspace()
        try {
            const original = readCast(cast)
            const track = original.layers[0]
            const protection = { ...annotation(track.id, 2, 2, 'Cast privacy marker'), sourceId: annotation_id, kind: 'secret' }
            const input = fixture()
            input.terminal_sessions[0].recording = writeCast(original.recording, 'Synthetic replay', [protection], original.layers)
            const ordinary = plan_migration(source_tables(input), mapping, options).recordings[0].session
            expect(ordinary.notes).toContainEqual(expect.objectContaining({ sourceId: annotation_id, start: 2, end: 2, kind: 'secret' }))
            expect(ordinary.notes).toContainEqual(expect.objectContaining({ sourceId: annotation_id, text: 'Install package', kind: 'step' }))
            expect(JSON.stringify(visible_session(ordinary))).not.toContain('private-output')
            const additional = { ...input.annotations[0], kind: 'secret', start_ms: 3000, end_ms: 3000 }
            input.annotations = [additional]
            const plan = plan_migration(source_tables(input), mapping, options)
            const run = apply_migration(db, plan, plan.digest).run!
            const selected = reverse_selection(db, run, current_owner, [recording_id], false)
            const outward = JSON.stringify(reverse_snapshot(selected))
            expect(outward).not.toContain('private-output')
            expect(outward).not.toContain('setup complete')
            const indexed = db.query('SELECT excerpt FROM passages WHERE source_id=?').all(recording_id)
            expect(JSON.stringify(indexed)).not.toContain('private-output')
            expect(JSON.stringify(indexed)).not.toContain('setup complete')
        } finally { db.close() }
    })
})

describe('reversible workspace writes', () => {
    it('refuses a session ID shared by an existing document and preserves its search results', () => {
        const db = workspace()
        try {
            const planned = plan_migration(source_tables(fixture()), mapping, options)
            const path = 'synthetic-instructions.md', body = 'Searchable instructions for existing work.'
            db.run('INSERT INTO documents VALUES (?,?,?,?,?)', [recording_id, current_reader, path, body, recorded_at])
            catalog_document(db, { id: recording_id, path, body, created: recorded_at, revision: 7 })
            expect(() => apply_migration(db, planned, planned.digest)).toThrow('document or search index')
            expect(db.query('SELECT rev FROM catalog WHERE source_id=?').get(recording_id)).toMatchObject({ rev: 7 })
            expect(db.query('SELECT excerpt,kind FROM passages WHERE source_id=?').all(recording_id)).toEqual([{ excerpt: body, kind: 'document' }])
            expect(db.query('SELECT id FROM sessions').get()).toBeNull()
            expect(db.query("SELECT 1 FROM sqlite_schema WHERE name='migration_runs'").get()).toBeNull()
        } finally { db.close() }
    })

    it('refuses duplicate manually uploaded replay under the mapped owner even with a different cast header', () => {
        const db = workspace()
        try {
            const manual_id = '00000000-0000-4000-8000-000000000008'
            const uploaded = cast.replace('"version":2', '"version":2,"title":"Manual upload"')
            const media = readCast(uploaded).recording
            const fingerprint = digest(JSON.stringify([media.width, media.height, media.duration, media.frames]))
            const input = fixture()
            input.terminal_sessions[0].duration_seconds = 4
            const planned = plan_migration(source_tables(input), mapping, options)
            expect(planned.recordings[0].sha).not.toBe(digest(uploaded))
            db.run('INSERT INTO sessions VALUES (?,?,?,?,?,?,?)', [manual_id, current_owner, digest(uploaded), 1, '{}', '{}', null])
            db.run('INSERT INTO fingerprints VALUES (?,?,?)', [manual_id, current_owner, fingerprint])
            expect(() => apply_migration(db, planned, planned.digest)).toThrow('same source or replay')
            expect(db.query<{id: string}, []>('SELECT id FROM sessions').all()).toEqual([{ id: manual_id }])
            db.run('UPDATE sessions SET owner=? WHERE id=?', [current_reader, manual_id])
            db.run('UPDATE fingerprints SET owner=? WHERE session=?', [current_reader, manual_id])
            expect(apply_migration(db, planned, planned.digest).inserted).toEqual([recording_id])
        } finally { db.close() }
    })

    it('checks the digest, accounts, and current rows, then refuses changed reimports or undo', () => {
        const db = workspace()
        try {
            const planned = plan_migration(source_tables(fixture()), mapping, { ...options, includeShares: true })
            expect(() => apply_migration(db, planned, 'wrong')).toThrow('migration input or policy changed')
            const blocked = plan_migration(source_tables(fixture()), mapping, { ...options, retainOriginal: true, policy: { allowOriginal: false, terms: [] } })
            expect(() => apply_migration(db, blocked, blocked.digest)).toThrow('forbids retaining')
            expect(db.query("SELECT 1 FROM sqlite_schema WHERE name='migration_runs'").get()).toBeNull()
            const result = apply_migration(db, planned, planned.digest)
            expect(result.inserted).toEqual([recording_id])
            const run = result.run!
            expect(db.query('SELECT role,until FROM shares').get()).toMatchObject({ role: 'viewer', until: 0 })
            expect(db.query('SELECT admin FROM accounts WHERE id=?').get(current_owner)).toMatchObject({ admin: 0 })
            expect(db.query('SELECT rev FROM catalog WHERE source_id=?').get(recording_id)).toMatchObject({ rev: 1 })
            expect(apply_migration(db, planned, planned.digest)).toEqual({ inserted: [], unchanged: [{ legacy: recording_id, run }] })
            const newer = fixture()
            newer.terminal_sessions[0].title = 'Revised legacy title'
            const changed = plan_migration(source_tables(newer), mapping, { ...options, includeShares: true })
            expect(() => apply_migration(db, changed, changed.digest)).toThrow('Historical source or import policy changed')
            db.run("UPDATE shares SET role='editor' WHERE session=? AND person=?", [recording_id, current_reader])
            expect(() => undo_migration(db, run, planned.digest)).toThrow('shares changed')
            db.run("UPDATE shares SET role='viewer' WHERE session=? AND person=?", [recording_id, current_reader])
            db.run('UPDATE sessions SET revision=2 WHERE id=?', [recording_id])
            expect(() => apply_migration(db, planned, planned.digest)).toThrow('recording changed')
            expect(() => undo_migration(db, run, planned.digest)).toThrow('recording changed')
            expect(db.query('SELECT revision FROM sessions WHERE id=?').get(recording_id)).toMatchObject({ revision: 2 })
        } finally { db.close() }
    })

    it('exports selected controlled data and removes only an untouched dependency-free run', () => {
        const db = workspace()
        try {
            const input = fixture()
            const annotated = { ...input.annotations[0], kind: 'secret', start_ms: 2000, end_ms: 2000, text: 'Password handling' }
            input.annotations = [annotated]
            input.annotation_revisions = []
            const planned = plan_migration(source_tables(input), mapping, { ...options, retainOriginal: true })
            const run = apply_migration(db, planned, planned.digest).run!
            expect(() => reverse_selection(db, run, current_reader, [recording_id], false)).toThrow('outside this migration run or owner')
            const snapshot = reverse_snapshot(reverse_selection(db, run, current_owner, [recording_id], false))
            expect(JSON.stringify(snapshot)).not.toContain('private-output')
            expect(snapshot.terminal_sessions[0]).toMatchObject({ id: recording_id, created_at: recorded_at })
            expect(snapshot.terminal_session_access).toHaveLength(1)
            db.run('INSERT INTO jobs VALUES (?,?)', ['synthetic-job', recording_id])
            expect(() => undo_migration(db, run, planned.digest)).toThrow('depends on')
            db.run('DELETE FROM jobs WHERE id=?', ['synthetic-job'])
            db.run('INSERT INTO excerpts(id,source,hash) VALUES (?,?,?)', ['synthetic-excerpt', recording_id, 'synthetic-hash'])
            expect(() => undo_migration(db, run, planned.digest)).toThrow('depends on')
            expect(db.query('SELECT source FROM excerpts WHERE id=?').get('synthetic-excerpt')).toMatchObject({ source: recording_id })
            db.run('DELETE FROM excerpts WHERE id=?', ['synthetic-excerpt'])
            db.run('INSERT INTO documents VALUES (?,?,?,?,?)', [recording_id, current_owner, 'new.md', 'New document', recorded_at])
            expect(() => undo_migration(db, run, planned.digest)).toThrow('shares the imported recording search identifier')
            db.run('DELETE FROM documents WHERE id=?', [recording_id])
            expect(undo_migration(db, run, planned.digest)).toEqual({ alreadyUndone: false, removed: [recording_id] })
            expect(db.query('SELECT id FROM sessions WHERE id=?').get(recording_id)).toBeNull()
            expect(db.query('SELECT source_id FROM catalog WHERE source_id=?').get(recording_id)).toBeNull()
            expect(undo_migration(db, run, planned.digest)).toEqual({ alreadyUndone: true, removed: [] })
        } finally { db.close() }
    })
})
