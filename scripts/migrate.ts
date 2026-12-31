// External
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
// Ours
import { Problem, requireThat } from '../src/domain/errors'
import { plan_migration, public_plan } from '../src/migration/plan'
import { reverse_snapshot } from '../src/migration/reverse'
import { account_id, account_map, MAX_SOURCE_BYTES, migration_policy, read_json_file, read_postgres, source_tables } from '../src/migration/source'
import { apply_migration, open_workspace, reverse_selection, undo_migration } from '../src/migration/workspace'

type Command = 'plan' | 'apply' | 'reverse' | 'undo'
interface Arguments { command: Command; values: Map<string, string>; flags: Set<string>; sessions: string[] }
const options: Record<Command, {values: string[]; flags: string[]}> = {
    plan: { values: ['--snapshot', '--map', '--source', '--home'], flags: ['--postgres', '--include-shares', '--retain-originals'] },
    apply: { values: ['--snapshot', '--map', '--source', '--home', '--digest'], flags: ['--postgres', '--include-shares', '--retain-originals'] },
    reverse: { values: ['--home', '--run', '--owner', '--session'], flags: ['--include-shares'] },
    undo: { values: ['--home', '--run', '--digest'], flags: [] },
}
const usage = [
    'bun scripts/migrate.ts [plan] --snapshot FILE --source NAME [--map FILE] [--home PATH] [--include-shares] [--retain-originals]',
    'bun scripts/migrate.ts [plan] --postgres --source NAME [--map FILE] [--home PATH] [--include-shares] [--retain-originals]',
    'bun scripts/migrate.ts apply (--snapshot FILE | --postgres) --source NAME --map FILE --home PATH --digest SHA256 [--include-shares] [--retain-originals]',
    'bun scripts/migrate.ts reverse --home PATH --run UUID --owner UUID --session LEGACY_UUID [--session LEGACY_UUID] [--include-shares]',
    'bun scripts/migrate.ts undo --home PATH --run UUID --digest SHA256',
]

/** Write one structured operator result or progress record. */
function emit(type: string, value: Record<string, unknown>): void {
    process.stdout.write(JSON.stringify({ type, ...value }) + '\n')
}

/** Parse command-specific arguments and refuse unexpected or repeated switches. */
function arguments_for(input: string[]): Arguments {
    const leading = input[0]?.startsWith('--') ? undefined : input[0]
    const command = leading ?? 'plan'
    requireThat(command === 'plan' || command === 'apply' || command === 'reverse' || command === 'undo', 'Unknown migration command. Use --help')
    const args = leading === undefined ? input : input.slice(1)
    const allowed = options[command]
    const values = new Map<string, string>(), flags = new Set<string>(), sessions: string[] = []
    for (let index = 0; index < args.length; index++) {
        const name = args[index]
        if (allowed.flags.includes(name)) {
            requireThat(!flags.has(name), 'Duplicate migration option')
            flags.add(name)
            continue
        }
        requireThat(allowed.values.includes(name) && !values.has(name), 'Unknown or duplicate migration option')
        const value = args[++index]
        requireThat(value && !value.startsWith('--'), 'A migration option is missing its value')
        if (name === '--session') {
            const id = account_id(value)
            requireThat(id && !sessions.includes(id), 'Select distinct valid historical session UUIDs')
            sessions.push(id)
        } else values.set(name, value)
    }
    return { command, values, flags, sessions }
}

/** Resolve a real workspace directory when present without creating it in plan mode. */
function destination(home: string): {directory: string; database: string; exists: boolean} {
    const path = resolve(home)
    const directory = existsSync(path) ? realpathSync(path) : path
    const database = join(directory, 'workspace.sqlite')
    return { directory, database, exists: existsSync(database) && lstatSync(database).isFile() }
}

/** Require an explicit digest for a write operation before a destination can be opened. */
function guard(value: string | undefined): string {
    requireThat(value && /^[\da-f]{64}$/.test(value), 'Supply the SHA-256 digest from the reviewed migration plan')
    return value
}

/** Read, plan or apply the historical input. The planning path opens no SQLite connection. */
async function plan_or_apply(args: Arguments): Promise<void> {
    const start = performance.now()
    const { values, flags } = args
    const namespace = values.get('--source')
    const snapshot = values.get('--snapshot')
    const usePostgres = flags.has('--postgres')
    const map_path = values.get('--map')
    const apply = args.command === 'apply'
    const supplied_guard = apply ? guard(values.get('--digest')) : undefined
    requireThat(namespace && /^[a-z\d][a-z\d_.-]{0,127}$/i.test(namespace), 'Choose a stable legacy source name with --source')
    requireThat(Boolean(snapshot) !== usePostgres, 'Choose exactly one historical source with --snapshot or --postgres')
    requireThat(!apply || map_path && values.get('--home'), 'Apply requires an explicit --map file and --home directory')
    const target = destination(values.get('--home') ?? process.env.AUTODOCS_HOME ?? '.autodocs')
    const config = resolve(process.env.AUTODOCS_CONFIG_FILE ?? join(target.directory, 'config.json'))
    const stored = existsSync(config) ? read_json_file(config, 1024 * 1024, 'Could not read the target workspace configuration') : undefined
    const policy = migration_policy(stored, process.env.AUTODOCS_STRICT === '1')
    const mapping = map_path ? account_map(read_json_file(resolve(map_path), 16 * 1024 * 1024, 'Could not read the account map JSON')) : new Map<string, string>()
    emit('progress', { command: args.command, stage: 'source', input: usePostgres ? 'read-only PostgreSQL' : 'provided JSON snapshot' })
    const source = usePostgres ? await read_postgres(process.env.AUTODOCS_LEGACY_DATABASE_URL ?? '') :
        source_tables(read_json_file(resolve(snapshot!), MAX_SOURCE_BYTES, 'Could not read the historical JSON snapshot'))
    const sourceReadMs = Math.round(performance.now() - start)
    const plan = plan_migration(source, mapping, { source: namespace, target: target.database,
        includeShares: flags.has('--include-shares'), retainOriginal: flags.has('--retain-originals'), policy })
    const plannedMs = Math.round(performance.now() - start)
    const preview = public_plan(plan, target.exists)
    if (!apply) {
        emit('result', { command: args.command, ...preview, timingsMs: { source: sourceReadMs, plan: plannedMs - sourceReadMs, total: plannedMs },
            targetStatus: target.exists ? 'Target was not opened. Account and collision checks run during apply' :
                'No initialized target database. Create the workspace and map current accounts before applying' })
        return
    }
    requireThat(supplied_guard === plan.digest, 'The migration input or policy changed. Review a new plan', 409)
    requireThat(!plan.retentionBlocked, 'The workspace forbids retaining original recordings', 403)
    requireThat(target.exists, 'No initialized target workspace database. Create the workspace and map existing accounts first')
    const db = open_workspace(target.database, true)
    try {
        const result = apply_migration(db, plan, supplied_guard)
        emit('result', { command: args.command, source: plan.source, target: target.database, digest: plan.digest, ...result,
            unresolved: plan.unresolved, timingsMs: { source: sourceReadMs, plan: plannedMs - sourceReadMs,
                apply: Math.round(performance.now() - start - plannedMs), total: Math.round(performance.now() - start) } })
    } finally { db.close() }
}

/** Dispatch reversible actions against one explicitly selected workspace and run. */
function apply_to_run(args: Arguments): void {
    const start = performance.now()
    const dir = args.values.get('--home'), run = account_id(args.values.get('--run'))
    requireThat(dir && run, 'Specify an explicit --home and migration --run UUID')
    const target = destination(dir)
    if (args.command === 'reverse') {
        const owner = account_id(args.values.get('--owner'))
        requireThat(owner && args.sessions.length, 'Reverse export requires a current --owner UUID and at least one --session UUID')
        const db = open_workspace(target.database, false)
        try {
            const selection = reverse_selection(db, run, owner, args.sessions, args.flags.has('--include-shares'))
            emit('artifact', { command: 'reverse', run, owner, legacySessions: args.sessions,
                snapshot: reverse_snapshot(selection), elapsedMs: Math.round(performance.now() - start) })
        } finally { db.close() }
        return
    }
    const supplied_guard = guard(args.values.get('--digest'))
    const db = open_workspace(target.database, true)
    try {
        const result = undo_migration(db, run, supplied_guard)
        emit('result', { command: 'undo', run, ...result, elapsedMs: Math.round(performance.now() - start) })
    } finally { db.close() }
}

/** Run the operator command without emitting raw records, connection strings or stack traces on failure. */
async function main(input: string[]): Promise<void> {
    if (input.length === 1 && (input[0] === '--help' || input[0] === 'help')) {
        emit('result', { usage, sourceEnvironment: 'AUTODOCS_LEGACY_DATABASE_URL' })
        return
    }
    const args = arguments_for(input)
    if (args.command === 'plan' || args.command === 'apply') await plan_or_apply(args)
    else apply_to_run(args)
}

try { await main(process.argv.slice(2)) }
catch (error) {
    emit('error', { message: error instanceof Problem ? error.message : 'AutoDocs migration failed during filesystem, database or serialization work' })
    process.exitCode = 1
}
