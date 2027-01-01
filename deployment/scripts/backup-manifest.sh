#!/usr/bin/env bash
set -Eeuo pipefail

source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

# Schreibender Deployment-Schritt:
# voller Branch-Schutz bleibt erforderlich.
[[ "${AUTODOCS_DEPLOY_LOCK_HELD:-}" == 1 ]] ||
    die "Backup-Manifest nur innerhalb des gesperrten Deployments erlaubt."

load_config

target="${1:?Manifest-Ziel fehlt}"
backup_dir="$AUTODOCS_STATE_DIR/backups"
expected="$backup_dir/SHA256SUMS"

[[ "$target" == "$expected" ]] ||
    die "Unerwartetes Backup-Manifest-Ziel."

[[ -d "$backup_dir" && ! -L "$backup_dir" ]] ||
    die "Ungueltiges Backup-Verzeichnis."

[[ ! -e "$target" && ! -L "$target" ]] ||
    die "Backup-Manifest existiert bereits."

require_command sha256sum
require_command pg_restore
require_command tar
require_command python3

for filename in \
    autodocs.dump \
    autodocs-data.tar.gz \
    systemd-overrides.tar.gz
do
    file="$backup_dir/$filename"

    [[ -s "$file" && -f "$file" && ! -L "$file" ]] ||
        die "Backup fehlt oder ist ungueltig: $file"

    [[ "$(stat -c %u "$file")" == "$(id -u)" ]] ||
        die "Unerwarteter Backup-Eigentuemer: $file"
done

echo "=== Backup-Dateien strukturell prüfen ==="

pg_restore --list "$backup_dir/autodocs.dump" >/dev/null
tar -tzf "$backup_dir/autodocs-data.tar.gz" >/dev/null

python3 "$DEPLOY_DIR/scripts/validate-systemd-backup.py" \
    "$backup_dir/systemd-overrides.tar.gz" \
    "$PROD_WEB_SERVICE" \
    "$PROD_ML_SERVICE"

echo "=== SHA-256-Manifest erzeugen ==="

tmp="$(mktemp "$backup_dir/.SHA256SUMS.partial.XXXXXXXX")"
trap 'rm -f -- "$tmp"' EXIT

(
    cd "$backup_dir"

    sha256sum \
        autodocs.dump \
        autodocs-data.tar.gz \
        systemd-overrides.tar.gz > "$tmp"

    sha256sum --check --strict "$tmp"
)

chmod 0600 "$tmp"

# Atomare Anlage ohne Überschreiben eines vorhandenen Manifests.
ln -T -- "$tmp" "$target"
rm -f -- "$tmp"

echo "OK: Backup-Manifest automatisch erstellt."
