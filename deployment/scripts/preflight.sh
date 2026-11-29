#!/usr/bin/env bash
set -Eeuo pipefail

source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
load_config

for program in git ssh scp tar sha256sum curl; do
    require_command "$program"
done

[[ "$(git -C "$REPO_ROOT" rev-parse HEAD)" == "$AUTODOCS_RELEASE" ]] ||
    die "Release-Commit stimmt nicht mit HEAD ueberein."

# Ziel, IP und Branch wurden in load_config privat validiert.
[[ "$(git -C "$REPO_ROOT" branch --show-current)" == "$AUTODOCS_ALLOWED_BRANCH" ]] ||
    die "Git-Branch nicht freigegeben."

[[ "$PROD_SSH" == "demo@$AUTODOCS_IP" ]] ||
    die "SSH-Ziel weicht von der gewaehlten IP ab."

[[ -z "$(git -C "$REPO_ROOT" status --porcelain --untracked-files=all)" ]] ||
    die "Git-Arbeitsverzeichnis ist nicht sauber."

[[ "$PROD_SSH" =~ ^[a-zA-Z0-9_.@-]+$ ]] ||
    die "Ungueltiges PROD_SSH."

[[ "$PROD_WEB_URL" =~ ^https?://[^[:space:]]+$ ]] ||
    die "PROD_WEB_URL muss eine HTTP- oder HTTPS-URL sein."

[[ "$PROD_RELEASE_DIR" == /* && "$PROD_RELEASE_DIR" != "/" ]] ||
    die "Ungueltiges PROD_RELEASE_DIR."

for service in "$PROD_WEB_SERVICE" "$PROD_ML_SERVICE"; do
    [[ "$service" =~ ^[a-zA-Z0-9_.@-]+\.service$ ]] ||
        die "Ungueltiger systemd-Dienstname: $service"
done

[[ -f "$REPO_ROOT/autodocs-app/package.json" ]] ||
    die "Next.js-Projekt fehlt."

[[ -f "$REPO_ROOT/ml-service/app.py" ]] ||
    die "ML-Service fehlt."

info "Pruefe SSH-Verbindung und Werkzeuge auf PROD."

ssh_prod_read '
    set -eu
    for program in tar sha256sum pg_dump psql systemctl npm python3.13; do
        command -v "$program" >/dev/null 2>&1 || {
            echo "Fehlendes PROD-Werkzeug: $program" >&2
            exit 1
        }
    done
'

info "Pruefe laufende produktive Dienste."

ssh_prod \
    "sudo systemctl is-active --quiet $PROD_WEB_SERVICE && sudo systemctl is-active --quiet $PROD_ML_SERVICE" ||
    die "Mindestens ein produktiver Dienst ist nicht aktiv."

info "Preflight erfolgreich fuer Commit $AUTODOCS_RELEASE."
