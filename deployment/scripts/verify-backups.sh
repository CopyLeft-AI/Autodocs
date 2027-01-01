#!/usr/bin/env bash
set -Eeuo pipefail

source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
load_config read-only

# Für ältere Backups kann ein konkreter Release-Commit gewählt werden.
# Standardmäßig wird der Commit des aktuellen Worktrees verwendet.
check_release="${AUTODOCS_CHECK_RELEASE:-$AUTODOCS_RELEASE}"

[[ "$check_release" =~ ^[0-9a-f]{40}$ ]] ||
    die "Ungueltiger Backup-Release-Commit."

backup_dir="/home/demo/.local/state/autodocs-deployment/$AUTODOCS_TARGET/$check_release/backups"
manifest="$backup_dir/SHA256SUMS"

[[ -f "$manifest" && ! -L "$manifest" ]] ||
    die "Vertrauenswürdiges SHA-256-Manifest fehlt: $manifest"

[[ "$(stat -c '%u:%a' "$manifest")" == "$(id -u):600" ]] ||
    die "Unsichere Rechte des Backup-Manifests."

for filename in \
    autodocs.dump \
    autodocs-data.tar.gz \
    systemd-overrides.tar.gz
do
    file="$backup_dir/$filename"

    [[ -s "$file" && -f "$file" && ! -L "$file" ]] ||
        die "Backup fehlt oder ist ungueltig: $file"

    escaped="${filename//./\\.}"

    count=$(grep -Ec "^[0-9a-f]{64}  ${escaped}$" "$manifest" || true)

    [[ "$count" == 1 ]] ||
        die "Backup-Manifest hat keinen eindeutigen Eintrag fuer $filename."
done

[[ "$(wc -l < "$manifest")" -eq 3 ]] ||
    die "Backup-Manifest muss genau drei Eintraege enthalten."

echo "=== SHA-256-Abgleich gegen gespeichertes Manifest ==="
(
    cd "$backup_dir"
    sha256sum --check --strict SHA256SUMS
)

echo "=== PostgreSQL-Backup prüfen ==="
pg_restore --list "$backup_dir/autodocs.dump" >/dev/null

echo "=== Datenarchiv prüfen ==="
tar -tzf "$backup_dir/autodocs-data.tar.gz" >/dev/null

echo "=== Systemd-Backup prüfen ==="
python3 "$DEPLOY_DIR/scripts/validate-systemd-backup.py" \
    "$backup_dir/systemd-overrides.tar.gz" \
    "$PROD_WEB_SERVICE" \
    "$PROD_ML_SERVICE"

echo "OK: Backup-Prüfsummen und Archivstruktur verifiziert."
