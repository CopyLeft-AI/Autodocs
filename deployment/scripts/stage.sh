#!/usr/bin/env bash
set -Eeuo pipefail

source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
load_config

require_command scp
require_command sha256sum
require_command tar

archive="$AUTODOCS_STATE_DIR/source.tar.gz"
short="${AUTODOCS_RELEASE:0:7}"

[[ -f "$archive" ]] ||
    die "Release-Archiv fehlt: $archive"

tar -tzf "$archive" >/dev/null ||
    die "Release-Archiv ist nicht lesbar."

[[ "$PROD_RELEASE_DIR" =~ ^/[a-zA-Z0-9._/-]+$ ]] ||
    die "Ungueltiger Release-Pfad."

local_hash="$(sha256sum "$archive" | awk '{print $1}')"

remote_home="$(ssh_prod_read 'printf "%s" "$HOME"')"

[[ "$remote_home" =~ ^/[a-zA-Z0-9._/-]+$ ]] ||
    die "Ungueltiges Remote-Home-Verzeichnis."

transfer_dir="$remote_home/.autodocs-deployment-transfer/$short"
remote_archive="$transfer_dir/source.tar.gz"
destination="$PROD_RELEASE_DIR/$short"

info "Bereite geschuetztes Transferverzeichnis vor."

ssh_prod_read "install -d -m 0700 '$transfer_dir'"

info "Uebertrage Release-Archiv."

scp -q -o StrictHostKeyChecking=yes -o ConnectTimeout=10 \
    "$archive" "$PROD_SSH:$remote_archive"

remote_hash="$(
    ssh_prod_read "sha256sum '$remote_archive'" |
        awk '{print $1}'
)"

[[ "$local_hash" == "$remote_hash" ]] ||
    die "SHA-256-Pruefsummen stimmen nicht ueberein."

info "Archiv-Pruefsumme erfolgreich verglichen."

remote_script=$(cat <<REMOTE
set -Eeuo pipefail
umask 077

destination='$destination'
expected_hash='$local_hash'
archive='$remote_archive'

if [[ -e "\$destination" ]]; then
    [[ -d "\$destination" ]] ||
        { echo "Release-Pfad ist kein Verzeichnis." >&2; exit 1; }

    [[ -f "\$destination/.autodocs-source.sha256" ]] ||
        { echo "Release existiert ohne Pruefsummen-Nachweis." >&2; exit 1; }

    [[ "\$(cat "\$destination/.autodocs-source.sha256")" == "\$expected_hash" ]] ||
        { echo "Vorhandenes Release hat andere Pruefsumme." >&2; exit 1; }

    echo "Release bereits mit passender Pruefsumme bereitgestellt."
    exit 0
fi

install -d -m 0755 '$PROD_RELEASE_DIR'

tmp=\$(mktemp -d '$PROD_RELEASE_DIR/.stage-$short.XXXXXXXX')
trap 'rm -rf -- "\$tmp"' EXIT

tar -xzf "\$archive" -C "\$tmp" --no-same-owner

[[ -f "\$tmp/autodocs-app/package.json" ]] ||
    { echo "Next.js-Projekt fehlt im Archiv." >&2; exit 1; }

[[ -f "\$tmp/ml-service/app.py" ]] ||
    { echo "ML-Service fehlt im Archiv." >&2; exit 1; }

printf '%s\n' "\$expected_hash" > "\$tmp/.autodocs-source.sha256"
chmod 0755 "\$tmp"

mv -- "\$tmp" "\$destination"
trap - EXIT

echo "Release erfolgreich bereitgestellt."
REMOTE
)

info "Entpacke Release in separates PROD-Verzeichnis."

ssh_prod "sudo bash -c $(printf '%q' "$remote_script")"

ssh_prod_read "rm -f -- '$remote_archive'"

info "Staging erfolgreich: $destination"
