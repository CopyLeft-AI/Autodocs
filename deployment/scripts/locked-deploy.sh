#!/usr/bin/env bash
set -Eeuo pipefail

source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
source "$(dirname -- "${BASH_SOURCE[0]}")/prod-lock.sh"
load_config

if [[ "$AUTODOCS_TARGET" == "PROD" &&
      "${AUTODOCS_PROD_APPROVED:-}" != "YES" ]]; then
    die "PROD-Deployment erfordert AUTODOCS_PROD_APPROVED=YES."
fi

require_command ssh
require_command make

[[ "$#" -le 1 ]] ||
    die "Zu viele Parameter."

mode="${1:---deploy}"

case "$mode" in
    --deploy)
        target="$AUTODOCS_STATE_DIR/deployed.done"
        ;;
    --build-only)
        target="$AUTODOCS_STATE_DIR/built.done"
        ;;
    *)
        die "Unbekannter Deployment-Modus."
        ;;
esac

owner="$$-$AUTODOCS_RELEASE"

info "Reserviere globale Deployment-Sperre auf PROD."
prod_lock_acquire "$owner"

trap 'prod_lock_release "$owner"' EXIT

info "PROD-Sperre aktiv. Starte Make-Dateiziele."

AUTODOCS_DEPLOY_LOCK_HELD=1 \
    make --no-print-directory -C "$DEPLOY_DIR" \
    "$target"

info "Deployment-Dateiziele erfolgreich abgeschlossen."

if [[ "$mode" == "--build-only" ]]; then
    info "Backups, Staging und Build abgeschlossen."
    info "Keine Migrationen und keine Dienstaktivierung ausgeführt."
    exit 0
fi

info "Pruefe Ziel-Release unter aktiver PROD-Sperre."
"$DEPLOY_DIR/scripts/verify.sh" --expected-release

info "Deployment und Abschlusspruefung erfolgreich."
