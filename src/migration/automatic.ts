import type { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Problem, requireThat } from '../domain/errors'
import { record } from '../domain/interchange/fields'
import { plan_migration } from './plan'
import { account_id, migration_policy, read_first_run_postgres, read_json_file, type LegacyAccount, type MigrationPolicy } from './source'
import { apply_migration } from './workspace'

const legacy_admins = new Set(['wolf.arthur@gmail.com', 'julia.longtin@gmail.com'])
const bcrypt_hash = /^\$2[aby]\$(?:0[4-9]|[12]\d|3[01])\$[./A-Za-z0-9]{53}$/

function empty_destination(db: Database): boolean {
    return !db.query(`SELECT 1 WHERE EXISTS(SELECT 1 FROM automatic_migration)
        OR EXISTS(SELECT 1 FROM accounts) OR EXISTS(SELECT 1 FROM sessions) OR EXISTS(SELECT 1 FROM teams)
        OR EXISTS(SELECT 1 FROM documents) OR EXISTS(SELECT 1 FROM guides) OR EXISTS(SELECT 1 FROM migration_runs)`).get()
}

function retention_policy(): MigrationPolicy {
    const config_path = resolve(process.env.AUTODOCS_CONFIG_FILE || join(process.env.AUTODOCS_HOME || '.autodocs', 'config.json'))
    const config = existsSync(config_path) ? read_json_file(config_path, 1024 * 1024, 'Could not read the AutoDocs migration policy') : undefined
    const strict = process.env.AUTODOCS_STRICT === '1'
    const policy = migration_policy(config, strict)
    const values = record(config)
    // Older configuration files used the application default and omitted the modern retention setting.
    if (!strict && values && !values.boundaries && !values.annotate && values.allowOriginal === undefined) policy.allowOriginal = true
    return policy
}

function insert_account(db: Database, account: LegacyAccount): void {
    const id = account_id(account.id)
    const name = typeof account.name === 'string' ? account.name : ''
    const email = typeof account.email === 'string' ? account.email.trim().toLowerCase() : ''
    requireThat(id && name.trim() && email, 'A historical account has an invalid identity')
    requireThat(account.password_hash === null || typeof account.password_hash === 'string' && bcrypt_hash.test(account.password_hash),
        'A historical account has an unsupported password hash: ' + id)
    const role = account.role ?? 'user', mode = account.rights_mode ?? 'own'
    requireThat((role === 'admin' || role === 'user') && (mode === 'own' || mode === 'groups') &&
        (account.can_edit_settings === null || typeof account.can_edit_settings === 'boolean'), 'A historical account has invalid rights: ' + id)
    const fixed_admin = legacy_admins.has(email)
    db.run('INSERT INTO accounts(id,name,email,hash,admin,configure,rights_mode) VALUES (?,?,?,?,?,?,?)',
        [id, name, email, account.password_hash, Number(fixed_admin || role === 'admin'), Number(account.can_edit_settings === true), fixed_admin ? 'union' : mode])
}

/** Adopt the legacy workspace once, before serving, through one destination transaction. */
export async function import_legacy(db: Database, url: string): Promise<void> {
    if (!empty_destination(db)) return
    const input = await read_first_run_postgres(url)
    if (!input) return
    const policy = retention_policy()
    const mapping = new Map(input.source.tables.users.map(({ id }) => [account_id(id), account_id(id)] as const))
    const plan = plan_migration(input.source, mapping, {
        source: 'automatic-legacy-postgres', target: 'first-run workspace', includeShares: true,
        preserveShareRoles: true, retainOriginal: policy.allowOriginal, policy,
    })
    const issue = plan.unresolved[0]
    if (issue) throw new Problem(409, `Legacy migration stopped at ${issue.table}: ${issue.issue}`)
    const incomplete = plan.recordings.find(item => !item.complete)
    requireThat(!incomplete, 'A historical recording could not be fully decoded: ' + (incomplete?.legacy ?? ''), 409)
    const groups = new Map(input.groups.map(group => [account_id(group.id), group.name] as const))
    try {
        db.transaction(() => {
            if (!empty_destination(db)) return
            for (const account of input.accounts) insert_account(db, account)
            for (const group of input.groups) {
                requireThat(account_id(group.id) && typeof group.name === 'string' && group.name.trim() &&
                    typeof group.is_admin === 'boolean' && typeof group.can_edit_settings === 'boolean', 'A historical group has invalid settings')
                db.run('INSERT INTO teams(name,admin,configure,remote) VALUES (?,?,?,?)', [group.name, Number(group.is_admin), Number(group.can_edit_settings), ''])
            }
            for (const member of input.memberships) {
                const team = groups.get(account_id(member.group_id)), person = mapping.get(account_id(member.user_id))
                requireThat(team && person, 'A historical group membership refers to a missing account or group')
                db.run('INSERT INTO members(team,person) VALUES (?,?)', [team, person])
            }
            const result = apply_migration(db, plan, plan.digest)
            requireThat(result.inserted.length === plan.recordings.length, 'Legacy migration did not import every recording', 409)
            db.run('INSERT INTO automatic_migration(id) VALUES (1)')
        }).immediate()
    } catch (error) {
        if (error instanceof Problem) throw error
        throw new Problem(409, 'Could not persist the complete legacy AutoDocs workspace')
    }
}
