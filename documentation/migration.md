# Historical AutoDocs sessions

## PostgreSQL

Leave PostgreSQL running while you change branches. Start AutoDocs from the repository root and sign in with your existing email and password.

The first run imports accounts, recordings and annotations into a new schema within the old database. The import reads the old tables without writing to them. After the import, each version keeps its own changes.

| [Server settings](operations.md) | Value |
| --- | --- |
| Connection | `AUTODOCS_DATABASE_URL` or `DATABASE_URL` |
| Previous checkout | `autodocs-app/.env.local` or `autodocs-app/.env` |
| Database privileges | Read legacy tables, create schema and tables, read and write `autodocs_studio` |
| Password sign-in | Existing email and password |
| Single sign-on | An administrator must configure the provider and enable account linking for users who signed in only through that provider. |
| Missing recordings | If the original app saved only a summary, you can read it but cannot replay the terminal. |

## Manual import into SQLite

**Inputs** · Existing workspace with current accounts, stable source name, legacy JSON snapshot and an explicit account map

| File | Contents |
| --- | --- |
| history.json | Arrays named users, terminal_sessions, terminal_session_access and optional annotation_layers, annotations, annotation_revisions |
| accounts.json | JSON object mapping historical user identifiers to existing AutoDocs account identifiers |
| Alternative source | `--postgres` instead of `--snapshot history.json`, with AUTODOCS_LEGACY_DATABASE_URL set for a read-only connection |

## Preview

```sh
bun scripts/migrate.ts plan --source winter --snapshot history.json --map accounts.json --home .autodocs
```

**Before writing** · Check unresolved records, owner mappings and destination · Shares and original retention excluded by default

## Apply the reviewed plan

`DIGEST` = digest from preview

```sh
bun scripts/migrate.ts apply --source winter --snapshot history.json --map accounts.json --home .autodocs --digest "$DIGEST"
```

## Reverse export and undo

`RUN` = migration run identifier · `OWNER` = current account identifier · `LEGACY` = original session identifier

```sh
bun scripts/migrate.ts reverse --home .autodocs --run "$RUN" --owner "$OWNER" --session "$LEGACY"
```

**Removal of the entire untouched run** · Blocked by subsequent changes or dependent records

```sh
bun scripts/migrate.ts undo --home .autodocs --run "$RUN" --digest "$DIGEST"
```
