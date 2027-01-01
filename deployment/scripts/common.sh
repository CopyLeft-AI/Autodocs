#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
DEPLOY_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"
REPO_ROOT="$(cd -- "$DEPLOY_DIR/.." && pwd -P)"

die() {
    printf 'FEHLER: %s\n' "$*" >&2
    exit 1
}

info() {
    printf '[AutoDocs] %s\n' "$*"
}

require_command() {
    command -v "$1" >/dev/null 2>&1 ||
        die "Benoetigter Befehl fehlt: $1"
}

load_config() {
    local config="${AUTODOCS_CONFIG:-$DEPLOY_DIR/config.env}"

    [[ -f "$config" ]] ||
        die "Konfiguration fehlt: $config"

    # Lokale, vom Administrator verwaltete Konfigurationsdatei.
    # shellcheck source=/dev/null
    source "$config"

    : "${PROD_SSH:?PROD_SSH fehlt in der Konfiguration}"
    : "${PROD_WEB_URL:?PROD_WEB_URL fehlt in der Konfiguration}"

    # Sicherheitsgrenze fuer diese DEV-Testversion.
    [[ "$PROD_SSH" == "demo@172.16.0.9" &&
       "$(git -C "$REPO_ROOT" branch --show-current)" == "release/dev-pr13" ]] ||
        die "ABBRUCH: Dieses Make-Deployment darf ausschliesslich DEV (172.16.0.9) ansprechen."

    PROD_RELEASE_DIR="${PROD_RELEASE_DIR:-/home/autodocs-releases}"
    PROD_DATABASE="${PROD_DATABASE:-autodocs}"
    PROD_DATA_DIR="${PROD_DATA_DIR:-/var/lib/autodocs}"
    PROD_WEB_SERVICE="${PROD_WEB_SERVICE:-autodocs-web.service}"
    PROD_ML_SERVICE="${PROD_ML_SERVICE:-autodocs-ml.service}"
    PROD_ML_HEALTH_URL="${PROD_ML_HEALTH_URL:-http://127.0.0.1:8500/health}"

    AUTODOCS_RELEASE="${AUTODOCS_RELEASE:-$(git -C "$REPO_ROOT" rev-parse HEAD)}"
    AUTODOCS_STATE_DIR="${AUTODOCS_STATE_DIR:-/home/demo/.local/state/autodocs-deployment/production/$AUTODOCS_RELEASE}"

    [[ "$AUTODOCS_RELEASE" =~ ^[0-9a-f]{40}$ ]] ||
        die "Ungueltiger Release-Commit: $AUTODOCS_RELEASE"

    export PROD_SSH PROD_WEB_URL PROD_RELEASE_DIR PROD_DATABASE
    export PROD_DATA_DIR PROD_WEB_SERVICE PROD_ML_SERVICE
    export PROD_ML_HEALTH_URL AUTODOCS_RELEASE AUTODOCS_STATE_DIR
}

ssh_prod() {
    ssh -tt -o StrictHostKeyChecking=yes -o ConnectTimeout=10 \
        "$PROD_SSH" "$@"
}

ssh_prod_read() {
    ssh -o StrictHostKeyChecking=yes -o ConnectTimeout=10 \
        "$PROD_SSH" "$@"
}
