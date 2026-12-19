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
    local access_mode="${1:-deploy}"

    [[ "$#" -le 1 ]] ||
        die "Zu viele Parameter fuer load_config."

    case "$access_mode" in
        deploy|read-only) ;;
        *) die "Unbekannter Konfigurationsmodus." ;;
    esac
    : "${AUTODOCS_TARGET:?TARGET fehlt}"
    : "${AUTODOCS_IP:?IP fehlt}"

    case "$AUTODOCS_TARGET" in
        DEV|PROD) ;;
        *) die "TARGET muss DEV oder PROD sein." ;;
    esac

    # [.] statt maskiertem Punkt: keine Backslash-Probleme.
    [[ "$AUTODOCS_IP" =~ ^[0-9]{1,3}([.][0-9]{1,3}){3}$ ]] ||
        die "Ungueltige IP-Adresse."

    local config_dir="/home/demo/.config/autodocs-deployment"
    local config="$config_dir/$AUTODOCS_TARGET.env"

    [[ -d "$config_dir" && ! -L "$config_dir" ]] ||
        die "Privates Konfigurationsverzeichnis fehlt."

    [[ "$(stat -c '%u:%a' "$config_dir")" == "$(id -u):700" ]] ||
        die "Unsichere Konfigurationsverzeichnis-Rechte."

    [[ -f "$config" && ! -L "$config" ]] ||
        die "Private Zielkonfiguration fehlt."

    [[ "$(stat -c '%u:%a' "$config")" == "$(id -u):600" ]] ||
        die "Unsichere Konfigurationsdatei-Rechte."

    # Private Datei außerhalb des Git-Repositories.
    source "$config"

    [[ "${AUTODOCS_ALLOWED_TARGET:-}" == "$AUTODOCS_TARGET" ]] ||
        die "TARGET stimmt nicht mit der privaten Freigabe ueberein."

    [[ "${AUTODOCS_ALLOWED_IP:-}" == "$AUTODOCS_IP" ]] ||
        die "IP stimmt nicht mit der privaten Freigabe ueberein."

    [[ "${PROD_SSH:-}" == "demo@$AUTODOCS_IP" ]] ||
        die "SSH-Ziel stimmt nicht mit der privaten Freigabe ueberein."

    [[ -n "${PROD_WEB_URL:-}" ]] ||
        die "Web-Health-URL fehlt."

    # Schreibende Operationen behalten die private Branch-Freigabe.
    # Nur die vier expliziten Diagnose-Skripte verwenden read-only.
    if [[ "$access_mode" == "deploy" ]]; then
        [[ -n "${AUTODOCS_ALLOWED_BRANCH:-}" &&
           "$(git -C "$REPO_ROOT" branch --show-current)" == "$AUTODOCS_ALLOWED_BRANCH" ]] ||
            die "Git-Branch fuer dieses Ziel nicht freigegeben."
    fi

    PROD_RELEASE_DIR="${PROD_RELEASE_DIR:-/home/autodocs-releases}"
    PROD_DATABASE="${PROD_DATABASE:-autodocs}"
    PROD_DATA_DIR="${PROD_DATA_DIR:-/var/lib/autodocs}"
    PROD_WEB_SERVICE="${PROD_WEB_SERVICE:-autodocs-web.service}"
    PROD_ML_SERVICE="${PROD_ML_SERVICE:-autodocs-ml.service}"
    PROD_ML_HEALTH_URL="${PROD_ML_HEALTH_URL:-http://127.0.0.1:8500/health}"

    AUTODOCS_RELEASE="${AUTODOCS_RELEASE:-$(git -C "$REPO_ROOT" rev-parse HEAD)}"
    local expected_state="/home/demo/.local/state/autodocs-deployment/$AUTODOCS_TARGET/$AUTODOCS_RELEASE"
    AUTODOCS_STATE_DIR="${AUTODOCS_STATE_DIR:-$expected_state}"

    [[ "$AUTODOCS_STATE_DIR" == "$expected_state" ]] ||
        die "Statusverzeichnis passt nicht zu TARGET und Commit."

    [[ "$AUTODOCS_RELEASE" =~ ^[0-9a-f]{40}$ ]] ||
        die "Ungueltiger Release-Commit: $AUTODOCS_RELEASE"

    export PROD_SSH PROD_WEB_URL PROD_RELEASE_DIR PROD_DATABASE
    export PROD_DATA_DIR PROD_WEB_SERVICE PROD_ML_SERVICE
    export PROD_ML_HEALTH_URL AUTODOCS_RELEASE AUTODOCS_STATE_DIR
    export AUTODOCS_TARGET AUTODOCS_IP AUTODOCS_ALLOWED_BRANCH
}

# Nur fuer DEV auf dem tatsaechlichen Zielhost direkt ausfuehren.
# PROD und nichtlokale Ziele behalten ihren SSH-Transport.
is_local_dev_target() {
    [[ "$AUTODOCS_TARGET" == "DEV" ]] || return 1
    command -v ip >/dev/null 2>&1 || return 1

    ip -o -4 addr show | awk -v target="$AUTODOCS_IP" '
        {
            split($4, address, "/")
            if (address[1] == target) found = 1
        }
        END { exit !found }
    '
}

ssh_prod() {
    if is_local_dev_target; then
        [[ "$#" -eq 1 ]] ||
            die "Lokaler DEV-Transport erwartet genau einen Befehl."
        bash -c "$1"
    else
        ssh -tt -o StrictHostKeyChecking=yes -o ConnectTimeout=10 \
            "$PROD_SSH" "$@"
    fi
}

ssh_prod_read() {
    if is_local_dev_target; then
        [[ "$#" -eq 1 ]] ||
            die "Lokaler DEV-Lesetransport erwartet genau einen Befehl."
        bash -c "$1"
    else
        ssh -o StrictHostKeyChecking=yes -o ConnectTimeout=10 \
            "$PROD_SSH" "$@"
    fi
}
