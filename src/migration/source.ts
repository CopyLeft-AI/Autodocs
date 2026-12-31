// External
import { readFileSync, statSync } from 'node:fs'
import { SQL } from 'bun'
// Ours
import { Problem, requireThat } from '../domain/errors'
import { identifier, json, record, time } from '../domain/interchange/fields'

export const MAX_SOURCE_BYTES = 256 * 1024 * 1024
const MAX_TABLE_ROWS = 100_000
const source_fields = {
    users: ['id', 'name', 'email'],
    terminal_sessions: ['id', 'title', 'duration_seconds', 'content', 'created_at', 'recording', 'legacy_imported'],
    terminal_session_access: ['user_id', 'terminal_session_id', 'owner', 'can_annotate', 'shared_at', 'shared_by_user_id', 'created_at'],
    annotation_layers: ['id', 'terminal_session_id', 'title', 'position', 'color', 'created_at'],
    annotations: ['id', 'terminal_session_id', 'layer_id', 'start_ms', 'end_ms', 'text', 'depth', 'origin', 'author_user_id', 'author_name',
        'ai_backend', 'ai_model', 'boundary_backend', 'boundary_model', 'edited_by_user_id', 'edited_by_name', 'edited_at', 'version', 'created_at',
        'kind', 'result', 'parent_id', 'evidence', 'source_depth', 'source_id'],
    annotation_revisions: ['id', 'terminal_session_id', 'annotation_id', 'action', 'user_id', 'actor_name', 'summary', 'before', 'after', 'created_at', 'source_revision_id'],
} as const
export type SourceTable = keyof typeof source_fields
export type LegacyRow = Record<string, unknown>
export interface SourceIssue { table: SourceTable; row: number; issue: string; legacyId?: string }
export interface LegacySource { tables: Record<SourceTable, LegacyRow[]>; inputCounts: Record<SourceTable, number>; unresolved: SourceIssue[] }
export interface MigrationPolicy { allowOriginal: boolean; terms: string[] }
export interface LegacyAccount {
    id: string; name: string; email: string; password_hash: string | null
    role: 'user' | 'admin' | null; can_edit_settings: boolean | null; rights_mode: 'own' | 'groups' | null
}
export interface LegacyGroup { id: string; name: string; is_admin: boolean; can_edit_settings: boolean }
export interface LegacyMembership { group_id: string; user_id: string }
export interface FirstRunSource { source: LegacySource; accounts: LegacyAccount[]; groups: LegacyGroup[]; memberships: LegacyMembership[] }

/** Read historical UUIDs and current account IDs in their canonical representation. */
export function account_id(value: unknown): string {
    return typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value) ? value.toLowerCase() : ''
}

/** Read positive historical revision IDs without rounding PostgreSQL bigint values. */
export function revision_id(value: unknown): string {
    const id = typeof value === 'bigint' ? String(value) : identifier(value)
    return /^[1-9]\d{0,18}$/.test(id) ? id : ''
}

/** Select supported note snapshot fields without retaining arbitrary source properties. */
function note_fields(row: LegacyRow): LegacyRow {
    const selected = project(row, source_fields.annotations)
    for (const [camel, sql] of Object.entries({layerId: 'layer_id', startMs: 'start_ms', endMs: 'end_ms', authorUserId: 'author_user_id',
        authorName: 'author_name', aiBackend: 'ai_backend', aiModel: 'ai_model', boundaryBackend: 'boundary_backend', boundaryModel: 'boundary_model',
        editedByUserId: 'edited_by_user_id', editedByName: 'edited_by_name', editedAt: 'edited_at', createdAt: 'created_at', parentId: 'parent_id',
        sourceDepth: 'source_depth', sourceId: 'source_id', text: 'text'})) {
        if (selected[sql] === undefined && row[camel] !== undefined) selected[sql] = scalar(row[camel])
    }
    return selected
}

/** Recover old editor snapshots for single notes, deleted timelines, and model runs. */
function annotation_snapshot(value: unknown): LegacyRow | undefined {
    let row = record(value)
    if (!row && typeof value === 'string') {
        try { row = record(json(value)) } catch { return }
    }
    if (!row) return
    const snapshot = note_fields(row)
    const historical_layer = record(row.layer) ?? (typeof row.title === 'string' ? row : undefined)
    if (historical_layer) snapshot.layer = project(historical_layer, source_fields.annotation_layers)
    if (Array.isArray(row.annotations)) {
        requireThat(row.annotations.length <= MAX_TABLE_ROWS, 'A historical timeline snapshot exceeds the migration row limit')
        snapshot.annotations = row.annotations.map((item: unknown) => note_fields(record(item) ?? {}))
    }
    for (const stage of ['boundaries', 'annotate']) {
        const model = record(row[stage])
        if (model) snapshot[stage] = project(model, ['backend', 'model'])
    }
    return snapshot
}

/** Keep only values defined by the historical table contract. */
function scalar(value: unknown): unknown {
    if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
    if (typeof value === 'bigint') return value.toString()
    if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString()
}

/** Select trusted column names and strip credentials or unrelated extensions. */
function project(row: LegacyRow, fields: readonly string[]): LegacyRow {
    const selected: LegacyRow = {}
    for (const name of fields) {
        if (name === 'before' || name === 'after') selected[name] = annotation_snapshot(row[name])
        else if (name === 'evidence' && Array.isArray(row[name])) selected[name] = row[name].slice(0, 1000).filter((id: unknown) => typeof id === 'string')
        else {
            const value = scalar(row[name])
            if (value !== undefined) selected[name] = value
        }
    }
    return selected
}

/** Normalize tables from either source and record rows that cannot safely be addressed. */
export function source_tables(value: unknown): LegacySource {
    const root = record(value)
    requireThat(root && Array.isArray(root.users) && Array.isArray(root.terminal_sessions) && Array.isArray(root.terminal_session_access),
        'Snapshot requires users, terminal_sessions, and terminal_session_access arrays')
    const tables: LegacySource['tables'] = { users: [], terminal_sessions: [], terminal_session_access: [], annotation_layers: [], annotations: [], annotation_revisions: [] }
    const inputCounts: LegacySource['inputCounts'] = { users: 0, terminal_sessions: 0, terminal_session_access: 0, annotation_layers: 0, annotations: 0, annotation_revisions: 0 }
    const unresolved: SourceIssue[] = []
    for (const table of Object.keys(source_fields) as SourceTable[]) {
        const values = root[table] ?? []
        requireThat(Array.isArray(values) && values.length <= MAX_TABLE_ROWS, 'A historical table exceeds the migration row limit')
        inputCounts[table] = values.length
        const rows = new Map<string, LegacyRow>()
        const taken = new Set<string>()
        for (const [index, raw] of values.entries()) {
            const original = record(raw)
            if (!original) { unresolved.push({ table, row: index + 1, issue: 'Expected a legacy row object' }); continue }
            const row = project(original, source_fields[table])
            const primary = table === 'annotation_revisions' ? revision_id(row.id) : account_id(row.id)
            const session = account_id(row.terminal_session_id)
            const user = account_id(row.user_id)
            const related = table !== 'users' && table !== 'terminal_sessions'
            const key = table === 'terminal_session_access' ? user && session && `${session}/${user}` : primary
            if (!key || (related && !session)) {
                unresolved.push({ table, row: index + 1, issue: 'Missing or invalid historical identity', legacyId: primary || session || undefined })
                continue
            }
            if (taken.has(key)) {
                unresolved.push({ table, row: index + 1, issue: 'Duplicate identity. All rows with this identity are excluded', legacyId: key })
                rows.delete(key)
                continue
            }
            taken.add(key)
            if (primary) row.id = primary
            if (related) row.terminal_session_id = session
            if (user) row.user_id = user
            rows.set(key, row)
        }
        tables[table] = [...rows.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, row]) => row)
    }
    return { tables, inputCounts, unresolved }
}

/** Read one explicitly supplied regular JSON file under the byte limit. */
export function read_json_file(path: string, limit: number, public_error: string): unknown {
    let raw: string
    try {
        const stat = statSync(path)
        requireThat(stat.isFile() && stat.size <= limit, public_error)
        raw = readFileSync(path, 'utf8')
    } catch (error) {
        if (error instanceof Problem) throw error
        throw new Problem(400, public_error)
    }
    requireThat(Buffer.byteLength(raw) <= limit, public_error)
    try { return json(raw) }
    catch { throw new Problem(400, public_error) }
}

/** Read an explicit, one-to-one mapping between old and current account IDs. */
export function account_map(value: unknown): Map<string, string> {
    const rows = record(value)
    requireThat(rows && Object.keys(rows).length <= MAX_TABLE_ROWS, 'Account map must be an object from old UUIDs to current UUIDs')
    const result = new Map<string, string>(), targets = new Set<string>()
    for (const [source, target] of Object.entries(rows)) {
        const old = account_id(source), local = account_id(target)
        requireThat(old && local && !result.has(old) && !targets.has(local), 'Account map requires distinct old and current account UUIDs')
        result.set(old, local)
        targets.add(local)
    }
    return result
}

/** Read migration-relevant preferences without starting the workspace store. */
export function migration_policy(config: unknown, strict = false): MigrationPolicy {
    if (config === undefined) return { allowOriginal: !strict, terms: [] }
    const values = record(config)
    requireThat(values, 'Workspace configuration must be a JSON object')
    const terms = values.terms ?? []
    requireThat(Array.isArray(terms) && terms.length <= 200 && terms.every(term => typeof term === 'string' && term.length > 0 && term.length <= 256),
        'Workspace redaction terms are invalid')
    requireThat(values.allowOriginal === undefined || typeof values.allowOriginal === 'boolean', 'Workspace original-retention setting is invalid')
    return { allowOriginal: !strict && values.allowOriginal === true, terms }
}

/** Read only the published legacy PostgreSQL tables in a consistent read-only transaction. */
export async function read_postgres(url: string): Promise<LegacySource> {
    const snapshot = await postgres_snapshot(url, false)
    requireThat(snapshot, 'The legacy AutoDocs database schema is incomplete')
    return snapshot.source
}

/** Return no data for unrelated databases. Credentials are only read during first-run adoption. */
export function read_first_run_postgres(url: string): Promise<FirstRunSource | undefined> {
    return postgres_snapshot(url, true)
}

async function postgres_snapshot(url: string, first_run: boolean): Promise<FirstRunSource | undefined> {
    requireThat(/^postgres(?:ql)?:\/\//i.test(url), 'Set AUTODOCS_LEGACY_DATABASE_URL to an explicit PostgreSQL source')
    const sql = new SQL({ url, max: 1, connectionTimeout: 15 })
    try {
        return await sql.begin('ISOLATION LEVEL REPEATABLE READ, READ ONLY', async tx => {
            const [features] = await tx`SELECT to_regclass('public.users') IS NOT NULL AS users,
                to_regclass('public.terminal_sessions') IS NOT NULL AS recordings,
                to_regclass('public.terminal_session_access') IS NOT NULL AS access,
                to_regclass('public.user_groups') IS NOT NULL AS groups,
                to_regclass('public.user_group_members') IS NOT NULL AS members,
                to_regclass('public.annotation_layers') IS NOT NULL AS layers,
                to_regclass('public.annotations') IS NOT NULL AS notes, to_regclass('public.annotation_revisions') IS NOT NULL AS revisions`
            if (first_run && !Object.values(features).some(Boolean)) return undefined
            requireThat(features.users && features.recordings && features.access, 'The legacy AutoDocs database schema is incomplete')
            if (first_run) requireThat(features.groups === features.members, 'The legacy AutoDocs group schema is incomplete')
            const [size] = await tx`SELECT coalesce(sum(octet_length(content)::bigint + coalesce(octet_length(to_jsonb(s)->>'recording'),0)),0)::text AS bytes
                FROM public.terminal_sessions s`
            requireThat(Number(size?.bytes) <= MAX_SOURCE_BYTES, 'Historical recording data exceeds the migration input limit')
            let bytes = Number(size?.bytes)
            if (features.notes) {
                const [note_size] = await tx`SELECT coalesce(sum(octet_length(text)::bigint + pg_column_size(a)),0)::text AS bytes FROM public.annotations a`
                bytes += Number(note_size?.bytes)
            }
            if (features.revisions) {
                const [history_size] = await tx`SELECT coalesce(sum(coalesce(octet_length(before::text)::bigint,0) +
                    coalesce(octet_length(after::text)::bigint,0) + pg_column_size(r)),0)::text AS bytes FROM public.annotation_revisions r`
                bytes += Number(history_size?.bytes)
            }
            requireThat(bytes <= MAX_SOURCE_BYTES, 'Historical annotation and recording data exceed the migration input limit')
            const limit = MAX_TABLE_ROWS + 1
            const accounts: LegacyAccount[] = first_run ? await tx`SELECT id::text, name, email, password_hash,
                to_jsonb(u)->>'role' AS role, to_jsonb(u)->'can_edit_settings' AS can_edit_settings, to_jsonb(u)->>'rights_mode' AS rights_mode
                FROM public.users u ORDER BY id LIMIT ${limit}` : []
            const groups: LegacyGroup[] = first_run && features.groups ? await tx`SELECT id::text, name, is_admin, can_edit_settings
                FROM public.user_groups ORDER BY id LIMIT ${limit}` : []
            const memberships: LegacyMembership[] = first_run && features.members ? await tx`SELECT group_id::text, user_id::text
                FROM public.user_group_members ORDER BY group_id,user_id LIMIT ${limit}` : []
            requireThat(groups.length <= MAX_TABLE_ROWS && memberships.length <= MAX_TABLE_ROWS, 'Historical groups exceed the migration row limit')
            const source = source_tables({
                users: first_run ? accounts : await tx`SELECT id::text, name, email FROM public.users ORDER BY id LIMIT ${limit}`,
                terminal_sessions: await tx`SELECT id::text, title, duration_seconds, content, created_at::text,
                    to_jsonb(s)->>'recording' AS recording, to_jsonb(s)->'legacy_imported' AS legacy_imported
                    FROM public.terminal_sessions s ORDER BY id LIMIT ${limit}`,
                terminal_session_access: await tx`SELECT user_id::text, terminal_session_id::text, owner, shared_at::text,
                    shared_by_user_id::text, created_at::text, to_jsonb(a)->'can_annotate' AS can_annotate
                    FROM public.terminal_session_access a ORDER BY terminal_session_id,user_id LIMIT ${limit}`,
                annotation_layers: features.layers ? (await tx`SELECT id::text, terminal_session_id::text, title, position, created_at::text,
                    to_jsonb(l)->>'color' AS color FROM public.annotation_layers l ORDER BY id LIMIT ${limit}`).map(({ color, ...row }:LegacyRow) =>
                    color == null ? row : { ...row, color }) : [],
                annotations: features.notes ? (await tx`SELECT id::text, terminal_session_id::text, layer_id::text, start_ms, end_ms, text, depth, origin,
                    author_user_id::text, author_name, ai_backend, ai_model, boundary_backend, boundary_model,
                    edited_by_user_id::text, edited_by_name, edited_at::text, version, created_at::text,
                    jsonb_strip_nulls(jsonb_build_object('kind',to_jsonb(a)->'kind','result',to_jsonb(a)->'result',
                        'parent_id',to_jsonb(a)->'parent_id','evidence',to_jsonb(a)->'evidence',
                        'source_depth',to_jsonb(a)->'source_depth','source_id',to_jsonb(a)->'source_id')) AS review_fields
                    FROM public.annotations a ORDER BY id LIMIT ${limit}`).map(({ review_fields, ...row }:LegacyRow) => ({ ...row, ...record(review_fields) })) : [],
                annotation_revisions: features.revisions ? await tx`SELECT id::text, terminal_session_id::text, annotation_id::text, action,
                    user_id::text, actor_name, summary, before, after, created_at::text FROM public.annotation_revisions ORDER BY id LIMIT ${limit}` : [],
            })
            return { source, accounts, groups, memberships }
        })
    } catch (error) {
        if (error instanceof Problem) throw error
        throw new Problem(400, 'Could not read the supported legacy PostgreSQL schema in a read-only transaction')
    } finally { await sql.close({ timeout: 1 }).catch(() => undefined) }
}

/** Parse a date in the old PostgreSQL or JSON snapshot representation. */
export function legacy_date(value: unknown): string | undefined {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:[T ]|$)/.test(value)) return
    const iso = value.includes(' ') ? value.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00') : value
    const parsed = Date.parse(iso)
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
}

/** Normalize old seconds without extending replay to invalid timestamps. */
export function legacy_duration(value: unknown): number {
    return time(value) ?? 0
}
