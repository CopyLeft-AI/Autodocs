#!/usr/bin/env bash
set -Eeuo pipefail

source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
load_config

short="${AUTODOCS_RELEASE:0:7}"
release="$PROD_RELEASE_DIR/$short"
archive="$AUTODOCS_STATE_DIR/source.tar.gz"
lockfile="$DEPLOY_DIR/requirements-ml.lock"

[[ -f "$archive" ]] || die "Release-Archiv fehlt."
[[ -f "$lockfile" ]] || die "Python-Lockdatei fehlt."

[[ "$PROD_RELEASE_DIR" =~ ^/[a-zA-Z0-9._/-]+$ ]] ||
    die "Ungueltiger Release-Pfad."

info "Pruefe, ob das Release bereits aktiv ist."

ssh_prod \
    "sudo bash -c 'test \"\$(systemctl show -P WorkingDirectory $PROD_WEB_SERVICE)\" != \"$release/autodocs-app\"'" ||
    die "Build auf einem bereits aktiven Web-Release verboten."

ssh_prod \
    "sudo bash -c 'test \"\$(systemctl show -P WorkingDirectory $PROD_ML_SERVICE)\" != \"$release/ml-service\"'" ||
    die "Build auf einem bereits aktiven ML-Release verboten."

info "Uebertrage Python-Lockdatei."

scp -q -o StrictHostKeyChecking=yes \
    "$lockfile" "$PROD_SSH:/tmp/autodocs-ml-$short.lock"

remote_script=$(cat <<REMOTE
set -Eeuo pipefail
umask 022

# DEV: Temporaere Build-Dateien und npm-Cache auf /home ablegen.
install -d -o root -g root -m 0700 \
    '$PROD_RELEASE_DIR/.build-temp-$short' \
    '$PROD_RELEASE_DIR/.npm-cache'

export TMPDIR='$PROD_RELEASE_DIR/.build-temp-$short'
export npm_config_cache='$PROD_RELEASE_DIR/.npm-cache'

release='$release'
web="\$release/autodocs-app"
ml="\$release/ml-service"

[[ -f "\$release/.autodocs-source.sha256" ]] ||
    { echo "Release wurde nicht verifiziert bereitgestellt." >&2; exit 1; }

[[ -f "\$web/package-lock.json" ]] ||
    { echo "package-lock.json fehlt." >&2; exit 1; }

[[ -f "/tmp/autodocs-ml-$short.lock" ]] ||
    { echo "Python-Lockdatei fehlt." >&2; exit 1; }

node_version=\$(node --version)
[[ "\$node_version" == v22.* ]] ||
    { echo "Erwartet wird Node.js 22.x, gefunden: \$node_version" >&2; exit 1; }

[[ -d "\$web" && ! -L "\$web" ]] ||
    { echo "Ungueltiges Web-Release-Verzeichnis." >&2; exit 1; }

[[ ! -L "\$web/.next" && ! -L "\$web/node_modules" ]] ||
    { echo "Symbolische Links in Build-Verzeichnissen sind nicht erlaubt." >&2; exit 1; }

# Unmittelbar vor dem Aufraeumen beide aktiven Release-Pfade erneut pruefen.
current_web=\$(systemctl show -P WorkingDirectory '$PROD_WEB_SERVICE')
current_ml=\$(systemctl show -P WorkingDirectory '$PROD_ML_SERVICE')

[[ "\$current_web" != "\$web" && "\$current_ml" != "\$ml" ]] ||
    { echo "Abbruch: Ziel-Release ist inzwischen aktiv." >&2; exit 1; }

# Nur das Build-Verzeichnis des inaktiven Releases entfernen.
rm -rf -- "\$web/.next"

# npm ci installiert node_modules bei jedem Wiederholungsversuch neu.

active_web=\$(systemctl show -P WorkingDirectory '$PROD_WEB_SERVICE')

[[ "\$active_web" == '/opt/autodocs/autodocs-app' ||
   "\$active_web" == '$PROD_RELEASE_DIR/'*/autodocs-app ]] ||
    { echo "Ungueltiges aktives Web-Verzeichnis." >&2; exit 1; }

[[ -f "\$active_web/.env.local" ]] ||
    { echo "Produktive .env.local fehlt." >&2; exit 1; }

install -o root -g autodocs-web -m 0640 \
    "\$active_web/.env.local" \
    "\$web/.env.local"

npm --prefix "\$web" ci --no-audit --no-fund \
    --fetch-retries=6 \
    --fetch-retry-mintimeout=20000 \
    --fetch-retry-maxtimeout=120000 \
    --fetch-timeout=300000

env NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 \
    npm --prefix "\$web" run build

chown -R autodocs-web:autodocs-web "\$web/.next/cache"

# DEV ohne PyPI-Zugriff: Debian-Pakete in der isolierten Release-Umgebung nutzen.
python3.13 -m venv --system-site-packages "\$ml/.venv"

"\$ml/.venv/bin/python" -c \
    'import fastapi, uvicorn, httpx, lxml, pydantic, psutil'

printf '#!/bin/sh\nexec "%s" -m uvicorn "\$@"\n' \
    "\$ml/.venv/bin/python" > "\$ml/.venv/bin/uvicorn"
chmod 0755 "\$ml/.venv/bin/uvicorn"

[[ -f "\$web/.next/BUILD_ID" ]] ||
    { echo "Next.js BUILD_ID fehlt." >&2; exit 1; }

"\$ml/.venv/bin/uvicorn" --version

rm -f -- "/tmp/autodocs-ml-$short.lock"
REMOTE
)

info "Baue Web-Anwendung und Python-Umgebung auf PROD."

ssh_prod "sudo bash -c $(printf '%q' "$remote_script")"

info "Build erfolgreich."
