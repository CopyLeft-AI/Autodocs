#!/usr/bin/env bash
# Gemeinsame PROD-Sperre fuer Deployment und Rollback.
# Wird nach common.sh und load_config eingebunden.

prod_lock_validate_owner() {
    [[ "$1" =~ ^[0-9]+-[0-9a-f]{40}$ ]] ||
        die "Ungueltige Kennung fuer die PROD-Sperre."
}

prod_lock_acquire() {
    local owner="$1"
    local remote_script

    prod_lock_validate_owner "$owner"

    # Release-Pfad vor dem Remote-Aufruf auf sichere Zeichen begrenzen.
    [[ "$PROD_RELEASE_DIR" =~ ^/[A-Za-z0-9._/-]+$ &&
       "$PROD_RELEASE_DIR" != "/" &&
       "$PROD_RELEASE_DIR" != */ ]] ||
        die "Ungueltiges PROD-Release-Verzeichnis."

    local release_root_quoted
    printf -v release_root_quoted '%q' "$PROD_RELEASE_DIR"

    remote_script=$(cat <<REMOTE
set -Eeuo pipefail
lock="\$HOME/.autodocs-deployment.lock"
release_root=$release_root_quoted

# Fehlende, umgeleitete oder nicht kanonische Verzeichnisse ablehnen.
if [[ ! -d "\$release_root" ||
      -L "\$release_root" ||
      "\$(realpath -e -- "\$release_root")" != "\$release_root" ]]; then
    echo "Abbruch: PROD-Release-Verzeichnis ungueltig." >&2
    exit 1
fi

# Eigentum und Berechtigungen der gemeinsamen Release-Wurzel
# pruefen, bevor eine Deployment- oder Rollback-Sperre entsteht.
release_owner="\$(stat -c %u -- "\$release_root")" || exit 1
release_mode="\$(stat -c %a -- "\$release_root")" || exit 1

if [[ "\$release_owner" != "0" ||
      ! "\$release_mode" =~ ^[0-7]{3,4}$ ]]; then
    echo "Abbruch: Eigentuemer oder Rechte der Release-Wurzel ungueltig." >&2
    exit 1
fi

if (( (8#\$release_mode & 8#022) != 0 )); then
    echo "Abbruch: Release-Wurzel ist fuer Dritte beschreibbar." >&2
    exit 1
fi

if ! mkdir -m 0700 -- "\$lock"; then
    echo "Abbruch: Auf PROD besteht bereits eine Deployment- oder Rollback-Sperre." >&2
    exit 1
fi

# Eigentuemermarkierung zuerst geschuetzt vorbereiten und
# anschliessend atomar veroeffentlichen.
owner_tmp="\$lock/.owner.pending"

if ! (
    umask 077
    printf '%s\n' '$owner' > "\$owner_tmp"
) || ! mv -T -- "\$owner_tmp" "\$lock/owner"; then

    echo "KRITISCH: Eigentuemermarkierung der PROD-Sperre fehlgeschlagen." >&2

    # Nur Dateien innerhalb der gerade neu angelegten Sperre entfernen.
    if ! rm -f -- "\$owner_tmp" "\$lock/owner"; then
        echo "KRITISCH: Sperrdateien konnten nicht bereinigt werden." >&2
        echo "KRITISCH: Manuelle Pruefung erforderlich." >&2
        exit 1
    fi

    if ! rmdir -- "\$lock"; then
        echo "KRITISCH: PROD-Sperrverzeichnis konnte nicht entfernt werden." >&2
        echo "KRITISCH: Manuelle Pruefung erforderlich." >&2
    fi

    exit 1
fi

# Root-geschuetzten Notfallzustand unter der gemeinsamen
# Deployment-/Rollback-Sperre pruefen.
state_dir="/var/lib/autodocs-deployment"
emergency="\$state_dir/rollback-emergency-stop"
guard_error=""

if [[ ! -d "\$state_dir" || -L "\$state_dir" ]] ||
   [[ "\$(realpath -e -- "\$state_dir" 2>/dev/null)" != "\$state_dir" ]] ||
   [[ "\$(stat -c %u -- "\$state_dir" 2>/dev/null)" != "0" ]] ||
   [[ "\$(stat -c %a -- "\$state_dir" 2>/dev/null)" != "755" ]]; then
    guard_error="Abbruch: Root-geschuetztes Notfallverzeichnis fehlt oder ist unsicher."
elif [[ -e "\$emergency" || -L "\$emergency" ]]; then
    guard_error="KRITISCH: Rollback-Notfallsperre aktiv."
fi

if [[ -n "\$guard_error" ]]; then
    echo "\$guard_error" >&2
    echo "Abbruch: Keine weiteren Deployment- oder Rollback-Schritte." >&2

    if ! rm -- "\$lock/owner"; then
        echo "KRITISCH: Eigene Sperrdatei konnte nicht entfernt werden." >&2
        exit 1
    fi

    if ! rmdir -- "\$lock"; then
        echo "KRITISCH: Eigene Sperre konnte nicht freigegeben werden." >&2
        exit 1
    fi

    exit 1
fi
REMOTE
)

    ssh_prod_read "bash -c $(printf '%q' "$remote_script")" ||
        die "PROD-Sperre konnte nicht reserviert werden."
}

prod_lock_release() {
    local owner="$1"
    local remote_script

    prod_lock_validate_owner "$owner"

    remote_script=$(cat <<REMOTE
set -Eeuo pipefail
lock="\$HOME/.autodocs-deployment.lock"

# Nur ein echtes, eigenes und geschuetztes Sperrverzeichnis
# darf freigegeben werden. Symlinks sind niemals erlaubt.
if [[ ! -d "\$lock" || -L "\$lock" ]]; then
    echo "Abbruch: PROD-Sperrverzeichnis fehlt oder ist ein Symlink." >&2
    exit 1
fi

lock_owner="\$(stat -c %u -- "\$lock")" || exit 1
lock_mode="\$(stat -c %a -- "\$lock")" || exit 1

if [[ "\$lock_owner" != "\$(id -u)" ||
      "\$lock_mode" != "700" ]]; then
    echo "Abbruch: PROD-Sperrverzeichnis hat unsichere Metadaten." >&2
    exit 1
fi

owner_file="\$lock/owner"

if [[ ! -f "\$owner_file" || -L "\$owner_file" ]]; then
    echo "Abbruch: Eigentuemermarkierung fehlt oder ist ein Symlink." >&2
    exit 1
fi

file_owner="\$(stat -c %u -- "\$owner_file")" || exit 1
file_mode="\$(stat -c %a -- "\$owner_file")" || exit 1
file_links="\$(stat -c %h -- "\$owner_file")" || exit 1

if [[ "\$file_owner" != "\$(id -u)" ||
      "\$file_mode" != "600" ||
      "\$file_links" != "1" ]]; then
    echo "Abbruch: Eigentuemermarkierung hat unsichere Metadaten." >&2
    exit 1
fi

if [[ "\$(cat -- "\$owner_file")" != '$owner' ]]; then
    echo "Abbruch: Sperre gehoert einem anderen Vorgang." >&2
    exit 1
fi

rm -- "\$owner_file"
rmdir -- "\$lock"
REMOTE
)

    if ! ssh_prod_read "bash -c $(printf '%q' "$remote_script")"; then
        info "WARNUNG: PROD-Sperre konnte nicht automatisch freigegeben werden."
        return 1
    fi
}
