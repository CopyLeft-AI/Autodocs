#!/usr/bin/env bash
set -Eeuo pipefail

source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
source "$(dirname -- "${BASH_SOURCE[0]}")/operation-kernel-lock.sh"

local_lock_run() {
    [[ "$#" -ge 1 ]] ||
        die "Kein Arbeitsschritt fuer die lokale Sperre angegeben."

    require_command flock
    require_command stat

    local state_root="$DEPLOY_DIR/state"
    local lock_dir="$state_root/production"
    local lock_file="$lock_dir/.deployment.lock"
    local directory mode

    for directory in "$state_root" "$lock_dir"; do
        [[ ! -L "$directory" ]] ||
            die "Lokales Sperrverzeichnis ist ein Symlink: $directory"

        mkdir -p -m 0700 -- "$directory"

        [[ -d "$directory" && ! -L "$directory" ]] ||
            die "Ungueltiges Sperrverzeichnis: $directory"

        [[ "$(stat -c '%u' -- "$directory")" == "$(id -u)" ]] ||
            die "Sperrverzeichnis gehoert einem anderen Benutzer."

        mode="$(stat -c '%a' -- "$directory")"

        [[ "$mode" =~ ^[0-7]{3,4}$ ]] ||
            die "Ungueltige Rechte des Sperrverzeichnisses."

        (( (8#$mode & 8#022) == 0 )) ||
            die "Sperrverzeichnis ist fuer andere Benutzer beschreibbar."
    done

    [[ ! -L "$lock_file" ]] ||
        die "Lokale Sperrdatei ist ein Symlink."

    [[ ! -e "$lock_file" || -f "$lock_file" ]] ||
        die "Lokaler Sperrpfad ist keine regulaere Datei."

    if [[ -e "$lock_file" ]]; then
        [[ "$(stat -c '%u' -- "$lock_file")" == "$(id -u)" ]] ||
            die "Lokale Sperrdatei gehoert einem anderen Benutzer."
    fi

    (
        [[ ! -L "$lock_file" ]] ||
            die "Lokale Sperrdatei ist ein Symlink."

        exec 9>>"$lock_file"

        flock -n 9 ||
            die "Deployment oder Rollback auf DEV bereits aktiv."

        autodocs_kernel_lock_run "$@"
    )
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    local_lock_run "$@"
fi
