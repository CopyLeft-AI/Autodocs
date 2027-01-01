#!/usr/bin/env bash
# Gemeinsame lokale und produktive Sperren fuer einen spaeteren Rollback.
# Dieses Skript definiert nur eine Funktion und startet keinen Rollback.

source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
source "$(dirname -- "${BASH_SOURCE[0]}")/prod-lock.sh"
source "$(dirname -- "${BASH_SOURCE[0]}")/local-lock.sh"

rollback_under_local_lock() (
    [[ "$#" -ge 1 ]] ||
        die "Kein Rollback-Arbeitsschritt uebergeben."

    local owner="$$-$AUTODOCS_RELEASE"

    prod_lock_acquire "$owner"
    trap 'prod_lock_release "$owner"' EXIT

    "$@"
)

rollback_with_locks() {
    [[ "$#" -ge 1 ]] ||
        die "Kein Rollback-Arbeitsschritt uebergeben."

    local_lock_run rollback_under_local_lock "$@"
}
