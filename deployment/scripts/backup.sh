#!/usr/bin/env bash
set -Eeuo pipefail

source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
load_config

kind="${1:?Backup-Typ fehlt}"
target="${2:?Backup-Ziel fehlt}"
short="${AUTODOCS_RELEASE:0:7}"

for path in "$PROD_RELEASE_DIR" "$PROD_DATA_DIR"; do
    [[ "$path" =~ ^/[a-zA-Z0-9._/-]+$ && "$path" != "/" ]] ||
        die "Ungueltiger PROD-Pfad: $path"
done

[[ "$PROD_DATABASE" =~ ^[a-zA-Z_][a-zA-Z0-9_]*$ ]] ||
    die "Ungueltiger Datenbankname."

for service in "$PROD_WEB_SERVICE" "$PROD_ML_SERVICE"; do
    [[ "$service" =~ ^[a-zA-Z0-9_.@-]+\.service$ ]] ||
        die "Ungueltiger Dienstname."
done

case "$kind" in
    database)
        filename="autodocs.dump"
        producer="runuser -u postgres -- pg_dump -Fc '$PROD_DATABASE' > \"\$tmp\""
        validator='pg_restore --list "$file" >/dev/null'
        ;;
    data)
        filename="autodocs-data.tar.gz"
        producer="tar -C '${PROD_DATA_DIR%/*}' -czf \"\$tmp\" '${PROD_DATA_DIR##*/}'"
        validator='tar -tzf "$file" >/dev/null'
        ;;
    systemd)
        filename="systemd-overrides.tar.gz"
        producer="tar -C /etc/systemd/system -czf \"\$tmp\" '$PROD_WEB_SERVICE' '$PROD_WEB_SERVICE.d' '$PROD_ML_SERVICE' '$PROD_ML_SERVICE.d'"
        validator='tar -tzf "$file" >/dev/null'
        ;;
    *)
        die "Unbekannter Backup-Typ: $kind"
        ;;
esac

expected="$AUTODOCS_STATE_DIR/backups/$filename"
[[ "$target" == "$expected" ]] ||
    die "Unerwartetes Backup-Ziel: $target"

[[ ! -e "$target" && ! -L "$target" ]] ||
    die "Backup-Ziel existiert bereits: $target"

require_command scp
require_command sha256sum
require_command mktemp

remote_home="$(ssh_prod_read 'printf "%s" "$HOME"')"

[[ "$remote_home" =~ ^/[a-zA-Z0-9._/-]+$ ]] ||
    die "Ungueltiges Remote-Home-Verzeichnis."

backup_dir="$PROD_RELEASE_DIR/.rollback-backups/pre-$short"
transfer_dir="$remote_home/.autodocs-deployment-transfer/$short"

remote_script=$(cat <<REMOTE
set -Eeuo pipefail
umask 077

backup_dir="$backup_dir"
file="\$backup_dir/$filename"
transfer_dir="$transfer_dir"

install -d -m 0700 "\$backup_dir"

if [[ ! -e "\$file" ]]; then
    tmp=\$(mktemp "\$file.partial.XXXXXX")
    trap 'rm -f -- "\$tmp"' EXIT

    $producer

    mv -- "\$tmp" "\$file"
fi

$validator

install -d -o "\$SUDO_USER" -g "\$(id -gn "\$SUDO_USER")" \
    -m 0700 "\$transfer_dir"

install -o "\$SUDO_USER" -g "\$(id -gn "\$SUDO_USER")" \
    -m 0600 "\$file" "\$transfer_dir/$filename"
REMOTE
)

info "Erstelle oder pruefe geschuetztes PROD-Backup: $filename"

ssh_prod "sudo bash -c $(printf '%q' "$remote_script")"

mkdir -p -- "$(dirname -- "$target")"
tmp="$(mktemp "${target}.partial.XXXXXX")"
trap 'rm -f -- "$tmp"' EXIT

info "Uebertrage Backup nach DEV."

scp -q -o StrictHostKeyChecking=yes -o ConnectTimeout=10 \
    "$PROD_SSH:$transfer_dir/$filename" "$tmp"

remote_hash="$(ssh_prod_read "sha256sum '$transfer_dir/$filename'" | awk '{print $1}')"
local_hash="$(sha256sum "$tmp" | awk '{print $1}')"

[[ "$remote_hash" == "$local_hash" ]] ||
    die "SHA-256-Pruefsummen stimmen nicht ueberein."

case "$kind" in
    database)
        [[ -s "$tmp" ]] || die "Leeres Datenbank-Backup."
        ;;
    data)
        tar -tzf "$tmp" >/dev/null ||
            die "Uebertragenes TAR-Archiv ist nicht lesbar."
        ;;
    systemd)
        python3 "$DEPLOY_DIR/scripts/validate-systemd-backup.py"             "$tmp" "$PROD_WEB_SERVICE" "$PROD_ML_SERVICE" ||
            die "Systemd-Backup hat die Sicherheitspruefung nicht bestanden."
        ;;
esac

ssh_prod_read "rm -f -- '$transfer_dir/$filename'"

mv -- "$tmp" "$target"

info "Backup erfolgreich erstellt: $target"
info "SHA-256: $local_hash"
