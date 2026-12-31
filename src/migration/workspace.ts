// External
import { Database } from 'bun:sqlite'
import { lstatSync } from 'node:fs'
// Ours
import type { Session, Summary } from '../../shared-types/records'
import { Problem, requireThat, uuid } from '../domain/errors'
import { hiddenKind } from '../domain/privacy'
import { visible_session } from '../domain/visibility'
import { catalog_session } from '../knowledge/catalog'
import { digest, stable_digest, type MigrationPlan, type PlanRecording, type PlannedGrant } from './plan'

interface StoredRecording { id: string; owner: string; sha: string; revision: number; summary: string; data: string; original: string | Uint8Array | null }
interface MigrationRun { id: string; source: string; digest: string; source_hash: string; created_at: string; undone_at: string | null }
interface MigrationRecord {
    run: string; source: string; legacy_id: string; session_id: string; legacy_owner: string; owner: string; source_hash: string;
    input_hash: string; row_hash: string; share_hash: string; fingerprint: string; grants: string; active: number
}
interface TargetGrant { person: string; role: string; until: number }
export interface ReverseSelection { legacy: string; legacyOwner: string; session: Session; grants: PlannedGrant[] }
export interface ApplyResult { run?: string; inserted: string[]; unchanged: {legacy: string; run: string}[] }

export const migration_journal_schema = `
    CREATE TABLE IF NOT EXISTS migration_runs (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, digest TEXT NOT NULL, source_hash TEXT NOT NULL,
        created_at TEXT NOT NULL, undone_at TEXT
    );
    CREATE TABLE IF NOT EXISTS migration_records (
        run TEXT NOT NULL REFERENCES migration_runs(id), source TEXT NOT NULL, legacy_id TEXT NOT NULL, session_id TEXT NOT NULL,
        legacy_owner TEXT NOT NULL, owner TEXT NOT NULL, source_hash TEXT NOT NULL, input_hash TEXT NOT NULL, row_hash TEXT NOT NULL,
        share_hash TEXT NOT NULL, fingerprint TEXT NOT NULL, grants TEXT NOT NULL, active INTEGER NOT NULL CHECK(active IN (0,1)),
        PRIMARY KEY(run,legacy_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS migration_active_legacy ON migration_records(source,legacy_id) WHERE active=1;
    CREATE UNIQUE INDEX IF NOT EXISTS migration_active_session ON migration_records(session_id) WHERE active=1;
    CREATE TABLE IF NOT EXISTS automatic_migration (id INTEGER PRIMARY KEY CHECK(id=1));
`

/** Refuse to create an empty database or to initialize the workspace as a side effect. */
export function open_workspace(path: string, write: boolean): Database {
    try { requireThat(lstatSync(path).isFile(), 'Target workspace database must be an existing regular file') }
    catch (error) {
        if (error instanceof Problem) throw error
        throw new Problem(400, 'No initialized target workspace database. Create the workspace and map existing accounts first')
    }
    const db = new Database(path, write ? { readwrite: true, create: false, strict: true } : { readonly: true, strict: true })
    try {
        db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000')
        const tables = new Set(db.query<{name: string}, []>("SELECT name FROM sqlite_schema WHERE type IN ('table','trigger')").all().map(row => row.name))
        for (const name of ['accounts', 'sessions', 'shares', 'documents', 'guides', 'passages', 'catalog', 'fingerprints', 'discard_record']) {
            requireThat(tables.has(name), 'Target database does not have the initialized AutoDocs workspace schema')
        }
        return db
    } catch (error) { db.close(); throw error }
}

/** Build the same summary fields used by the workspace without opening its global store. */
function summary(session: Session): Summary {
    const { id, title, owner, createdAt, duration, access, source, consent, license, project, live, revision, kept, masked } = session
    const visible = visible_session(session)
    return { id, title, owner, createdAt, duration, access, source, consent, license, project, live, revision, kept, masked,
        count: session.notes.length, pending: session.pending, steps: session.steps.length,
        unanswered: visible.questions.filter(question => !question.answer).length, labels: session.tags,
        system: session.environment.slice(0, 200), goal: session.mission.slice(0, 300),
        privateCount: session.notes.filter(note => hiddenKind(note.kind) && note.status !== 'rejected').length }
}

/** Compute the normal ingest fingerprint without invoking ingest or starting analysis. */
function fingerprint(session: Session, duration = session.recording.duration): string {
    const { width, height, frames } = session.recording
    return digest(JSON.stringify([width, height, duration, frames]))
}

/** Read the persisted record with its exact current data and optional retained original. */
function load(db: Database, id: string): StoredRecording | null {
    return db.query<StoredRecording, [string]>('SELECT id,owner,sha,revision,summary,data,original FROM sessions WHERE id=?').get(id)
}

/** Fingerprint all user-controlled fields that make replacement or undo unsafe. */
export function workspace_row_hash(row: StoredRecording): string {
    return stable_digest({ id: row.id, owner: row.owner, sha: row.sha, revision: row.revision, summary: row.summary, data: row.data,
        original: row.original === null ? null : digest(row.original) })
}

/** Read direct grants in stable order for the unchanged-import check. */
function shares(db: Database, id: string): TargetGrant[] {
    return db.query<TargetGrant, [string]>('SELECT person,role,until FROM shares WHERE session=? ORDER BY person').all(id)
}

/** Assert that the migration's existing workspace recording is still exactly as imported. */
function verify_record(db: Database, record: MigrationRecord): void {
    const row = load(db, record.session_id)
    const media = db.query<{owner: string; fingerprint: string}, [string]>('SELECT owner,fingerprint FROM fingerprints WHERE session=?').get(record.session_id)
    requireThat(row && workspace_row_hash(row) === record.row_hash && media?.owner === record.owner && media.fingerprint === record.fingerprint,
        'Imported recording changed or is missing: ' + record.legacy_id, 409)
    requireThat(stable_digest(shares(db, record.session_id)) === record.share_hash, 'Imported recording shares changed: ' + record.legacy_id, 409)
}

/** Resolve a legacy ID to the most recent active or undone instance for the specified source. */
function previous_record(db: Database, source: string, legacy: string): MigrationRecord | null {
    return db.query<MigrationRecord, [string, string]>(`SELECT m.* FROM migration_records m JOIN migration_runs r ON r.id=m.run
        WHERE m.source=? AND m.legacy_id=? ORDER BY m.active DESC,r.created_at DESC,r.id DESC LIMIT 1`).get(source, legacy)
}

/** Confirm a destination account and all explicit share targets already exist. */
function verify_accounts(db: Database, recording: PlanRecording): void {
    const query = db.query<{id: string}, [string]>('SELECT id FROM accounts WHERE id=?')
    for (const id of [recording.session.owner, ...recording.grants.map(grant => grant.person)]) {
        requireThat(query.get(id), 'Mapped current account does not exist: ' + id, 409)
    }
}

/** Find conflicting manually uploaded items without collapsing distinct historical records. */
function verify_duplicates(db: Database, recording: PlanRecording): void {
    const session = recording.session
    const media = recording.replay === 'unavailable' ? null : fingerprint(session)
    const original = media && recording.sourceReplayDuration !== session.recording.duration ? fingerprint(session, recording.sourceReplayDuration) : media
    const duplicate = db.query<{id: string}, [string, string, string | null, string | null]>(`SELECT s.id FROM sessions s
        LEFT JOIN migration_records m ON m.session_id=s.id AND m.active=1
        LEFT JOIN fingerprints f ON f.session=s.id AND f.owner=s.owner
        WHERE s.owner=? AND (s.sha=? OR f.fingerprint IN (?,?)) AND m.session_id IS NULL LIMIT 1`)
        .get(session.owner, recording.sha, media, original)
    requireThat(!duplicate, 'A manually uploaded recording already has the same source or replay: ' + recording.legacy, 409)
}

/** Recordings and documents share catalog and passage identifiers. */
function verify_index_available(db: Database, id: string): void {
    const conflict = db.query<{found: number}, [string, string, string]>(`SELECT 1 AS found WHERE
        EXISTS(SELECT 1 FROM documents WHERE id=?) OR EXISTS(SELECT 1 FROM catalog WHERE source_id=?)
        OR EXISTS(SELECT 1 FROM passages WHERE source_id=?)`).get(id, id, id)
    requireThat(!conflict, 'Recording UUID already belongs to a document or search index: ' + id, 409)
}

/** Apply the exact reviewed plan in one transaction. Repeating unchanged records writes nothing. */
export function apply_migration(db: Database, plan: MigrationPlan, guard: string): ApplyResult {
    requireThat(guard === plan.digest, 'The migration input or policy changed. Review a new plan', 409)
    requireThat(!plan.retentionBlocked, 'The workspace forbids retaining original recordings', 403)
    if (!plan.recordings.length) return { inserted: [], unchanged: [] }
    return db.transaction((): ApplyResult => {
        db.exec(migration_journal_schema)
        const inserted: string[] = [], unchanged: ApplyResult['unchanged'] = []
        const pending: PlanRecording[] = []
        for (const recording of plan.recordings) {
            const previous = previous_record(db, plan.source, recording.legacy)
            if (previous) {
                requireThat(previous.input_hash === recording.inputHash, 'Historical source or import policy changed: ' + recording.legacy, 409)
                if (previous.active) {
                    verify_record(db, previous)
                    unchanged.push({ legacy: recording.legacy, run: previous.run })
                    continue
                }
            }
            verify_accounts(db, recording)
            requireThat(!load(db, recording.session.id), 'Recording UUID already belongs to an existing workspace record: ' + recording.legacy, 409)
            verify_index_available(db, recording.session.id)
            verify_duplicates(db, recording)
            pending.push(recording)
        }
        if (!pending.length) return { inserted, unchanged }
        const run = uuid()
        db.run('INSERT INTO migration_runs VALUES (?,?,?,?,?,NULL)', [run, plan.source, plan.digest, plan.sourceHash, new Date().toISOString()])
        for (const recording of pending) {
            const s = recording.session
            const row = { id: s.id, owner: s.owner, sha: recording.sha, revision: s.revision, summary: JSON.stringify(summary(s)),
                data: JSON.stringify(s), original: recording.original }
            db.run('INSERT INTO sessions(id,owner,sha,revision,summary,data,original) VALUES(?,?,?,?,?,?,?)',
                [row.id, row.owner, row.sha, row.revision, row.summary, row.data, row.original])
            const media = fingerprint(s)
            db.run('INSERT INTO fingerprints(session,owner,fingerprint) VALUES(?,?,?)', [s.id, s.owner, media])
            catalog_session(db, s)
            for (const grant of recording.grants) db.run('INSERT INTO shares(session,person,role,until) VALUES (?,?,?,0)', [s.id, grant.person, grant.role ?? 'viewer'])
            db.run(`INSERT INTO migration_records(run,source,legacy_id,session_id,legacy_owner,owner,source_hash,input_hash,row_hash,share_hash,fingerprint,grants,active)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1)`, [run, plan.source, recording.legacy, s.id, recording.originalOwner, s.owner,
                recording.sourceHash, recording.inputHash, workspace_row_hash(row), stable_digest(shares(db, s.id)), media, JSON.stringify(recording.grants)])
            inserted.push(recording.legacy)
        }
        return { run, inserted, unchanged }
    }).immediate()
}

/** Resolve and validate the run without creating any migration tables. */
function load_run(db: Database, id: string): MigrationRun {
    const exists = db.query<{name: string}, []>("SELECT name FROM sqlite_schema WHERE type='table' AND name='migration_runs'").get()
    requireThat(exists, 'No applied migrations exist in this workspace', 404)
    const run = db.query<MigrationRun, [string]>('SELECT * FROM migration_runs WHERE id=?').get(id)
    requireThat(run, 'No such workspace migration run', 404)
    return run
}

/** Quote an identifier discovered from SQLite schema metadata. */
function quote(identifier: string): string {
    return '"' + identifier.replaceAll('"', '""') + '"'
}

/** Refuse to cascade new user artifacts or invalidate a guide reference. */
function verify_dependents(db: Database, id: string): void {
    const document = db.query<{found: number}, [string, string]>(`SELECT 1 AS found WHERE
        EXISTS(SELECT 1 FROM documents WHERE id=?) OR EXISTS(SELECT 1 FROM passages WHERE source_id=? AND kind='document')`).get(id, id)
    requireThat(!document, 'A document shares the imported recording search identifier: ' + id, 409)
    const dependencies = db.query<{table: string; column_name: string}, []>(`SELECT s.name AS "table", fk."from" AS column_name
        FROM sqlite_schema s JOIN pragma_foreign_key_list(s.name) fk
        WHERE s.type='table' AND fk."table"='sessions' AND s.name NOT IN ('shares','fingerprints')`).all()
    for (const row of dependencies) {
        const exists = db.query<{found: number}, [string]>(`SELECT 1 AS found FROM ${quote(row.table)} WHERE ${quote(row.column_name)}=? LIMIT 1`).get(id)
        requireThat(!exists, 'A workspace record depends on the imported recording: ' + id, 409)
    }
    const guide = db.query<{found: number}, [string]>('SELECT 1 AS found FROM guides WHERE instr(data,?)>0 LIMIT 1').get(id)
    const linked = db.query<{found: number}, [string, string]>('SELECT 1 AS found FROM sessions WHERE id<>? AND instr(data,?)>0 LIMIT 1').get(id, id)
    requireThat(!guide && !linked, 'A guide or another recording refers to the imported recording: ' + id, 409)
}

/** Undo a guarded run only after proving that every affected record is untouched and independent. */
export function undo_migration(db: Database, id: string, guard: string): { alreadyUndone: boolean; removed: string[] } {
    return db.transaction(() => {
        const run = load_run(db, id)
        requireThat(guard === run.digest, 'The supplied digest does not match this migration run', 409)
        if (run.undone_at) return { alreadyUndone: true, removed: [] }
        const recordings = db.query<MigrationRecord, [string]>('SELECT * FROM migration_records WHERE run=? AND active=1 ORDER BY legacy_id').all(id)
        for (const record of recordings) {
            verify_record(db, record)
            verify_dependents(db, record.session_id)
        }
        for (const record of recordings) {
            const result = db.query<{id:string},[string,string]>('DELETE FROM sessions WHERE id=? AND owner=? RETURNING id').get(record.session_id, record.owner)
            requireThat(result?.id === record.session_id, 'A migrated record changed during undo', 409)
        }
        db.run('UPDATE migration_records SET active=0 WHERE run=? AND active=1', [id])
        db.run('UPDATE migration_runs SET undone_at=? WHERE id=?', [new Date().toISOString(), id])
        return { alreadyUndone: false, removed: recordings.map(item => item.legacy_id) }
    }).immediate()
}

/** Read explicitly selected active recordings through the current owner and privacy boundary. */
export function reverse_selection(db: Database, runId: string, owner: string, ids: string[], includeShares: boolean): ReverseSelection[] {
    return db.transaction(() => {
        const run = load_run(db, runId)
        requireThat(!run.undone_at, 'This migration run was undone', 409)
        const query = db.query<MigrationRecord, [string, string]>('SELECT * FROM migration_records WHERE run=? AND legacy_id=? AND active=1')
        return ids.map(legacy => {
            const tracked = query.get(runId, legacy)
            requireThat(tracked?.owner === owner, 'Selected recording is outside this migration run or owner: ' + legacy, 404)
            const row = load(db, tracked.session_id)
            requireThat(row?.owner === owner, 'Selected recording is missing or no longer belongs to this owner: ' + legacy, 404)
            const session = JSON.parse(row.data) as Session
            const current = new Map(includeShares ? shares(db, row.id).filter(grant => grant.until === 0).map(grant => [grant.person, grant.role]) : [])
            const original = JSON.parse(tracked.grants) as PlannedGrant[]
            return { legacy, legacyOwner: tracked.legacy_owner, session: visible_session(session), grants: original.filter(grant => current.get(grant.person) === (grant.role ?? 'viewer')) }
        })
    }).deferred()
}
