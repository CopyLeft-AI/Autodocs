#!/usr/bin/env bash
set -Eeuo pipefail

source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
[[ "${AUTODOCS_DEPLOY_LOCK_HELD:-}" == "1" ]] ||
    die "Migrationen duerfen nur innerhalb des gesperrten Deployments laufen."

load_config

migration_dir="$REPO_ROOT/autodocs-app/db/init"
baseline="$DEPLOY_DIR/baseline.sha256"

[[ -d "$migration_dir" ]] ||
    die "Migrationsverzeichnis fehlt: $migration_dir"

[[ -f "$baseline" ]] ||
    die "Baseline-Manifest fehlt: $baseline"

require_command sha256sum
require_command sort
require_command find

info "Pruefe bestehende Baseline-Pruefsummen."

(
    cd "$migration_dir"
    sha256sum --check "$baseline"
) || die "Baseline-Pruefsummen stimmen nicht ueberein."

# Der Runner und die SQL-Dateien muessen aus demselben Release stammen.
[[ "$PROD_RELEASE_DIR" =~ ^/[a-zA-Z0-9._/-]+$ ]] ||
    die "Ungueltiger Release-Pfad."

[[ "$PROD_DATABASE" =~ ^[a-zA-Z_][a-zA-Z0-9_]*$ ]] ||
    die "Ungueltiger Datenbankname."

archive="$AUTODOCS_STATE_DIR/source.tar.gz"
[[ -f "$archive" && ! -L "$archive" ]] ||
    die "Release-Archiv fehlt oder ist ein Symlink."

archive_hash="$(sha256sum "$archive")"
archive_hash="${archive_hash%% *}"

short="${AUTODOCS_RELEASE:0:7}"
release_dir="$PROD_RELEASE_DIR/$short"

remote_script=$(cat <<REMOTE
set -Eeuo pipefail
umask 077

release_dir='$release_dir'
database='$PROD_DATABASE'
expected_hash='$archive_hash'

[[ -d "\$release_dir" && ! -L "\$release_dir" ]] || {
    echo "FEHLER: Bereitgestelltes Release fehlt." >&2
    exit 1
}

marker="\$release_dir/.autodocs-source.sha256"
[[ -f "\$marker" && ! -L "\$marker" ]] || {
    echo "FEHLER: Release-Pruefsummennachweis fehlt." >&2
    exit 1
}

[[ "\$(cat -- "\$marker")" == "\$expected_hash" ]] || {
    echo "FEHLER: Release-Pruefsumme stimmt nicht." >&2
    exit 1
}

runner="\$release_dir/deployment/scripts/apply-migrations.sh"
migrations="\$release_dir/autodocs-app/db/init"
baseline="\$release_dir/deployment/baseline.sha256"

[[ -f "\$runner" && ! -L "\$runner" ]] || exit 1
[[ -d "\$migrations" && ! -L "\$migrations" ]] || exit 1
[[ -f "\$baseline" && ! -L "\$baseline" ]] || exit 1

bash "\$runner" "\$database" "\$migrations" "\$baseline"
REMOTE
)

info "Starte Migrations-Runner aus bereitgestelltem Release $short."
ssh_prod "sudo bash -c $(printf '%q' "$remote_script")"
info "Migrations-Runner erfolgreich abgeschlossen."
