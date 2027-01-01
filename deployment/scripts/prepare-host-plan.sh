#!/usr/bin/env bash
set -Eeuo pipefail

source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
load_config read-only

echo "=== Paketvoraussetzungen für $AUTODOCS_TARGET ==="

ssh_prod_read '
set -Eeuo pipefail

echo "=== Betriebssystem und Paketverwaltung ==="
cat /etc/os-release | grep -E "^(PRETTY_NAME|VERSION_ID)="
command -v apt-get
command -v dpkg
dpkg --audit

echo "=== Node.js und npm ==="
if command -v node >/dev/null 2>&1; then
    node --version
else
    echo "FEHLT: Node.js"
fi

if command -v npm >/dev/null 2>&1; then
    npm --version
else
    echo "FEHLT: npm"
fi

echo "=== Node.js-Paketkandidat ==="
apt-cache policy nodejs | sed -n "1,8p"

echo "=== Python-Voraussetzungen ==="
if command -v python3.13 >/dev/null 2>&1; then
    python3.13 --version

    python3.13 -c "
import importlib.util
for name in (
    \"fastapi\", \"uvicorn\", \"httpx\",
    \"lxml\", \"pydantic\", \"psutil\"
):
    state = \"OK\" if importlib.util.find_spec(name) else \"FEHLT\"
    print(f\"{name}: {state}\")
"
else
    echo "FEHLT: Python 3.13"
fi

echo "=== APT-Installationssimulation für Python ==="
plan=$(apt-get -s install --no-install-recommends \
    python3-fastapi \
    python3-uvicorn \
    python3-httpx \
    python3-lxml \
    python3-pydantic \
    python3-psutil)

printf "%s\n" "$plan" |
    grep -E "^[0-9]+ upgraded,|^Inst python3-" || true

if grep -q "^Remv " <<< "$plan"; then
    echo "WARNUNG: APT-Simulation enthält Paketentfernungen."
fi

echo "=== Signaturwerkzeug ==="
if command -v gpg >/dev/null 2>&1; then
    gpg --version | sed -n "1p"
else
    echo "FEHLT: GPG"
fi

echo "=== Freier Speicher ==="
df -h / /home

root_free=$(df -Pm / | awk "NR == 2 {print \$4}")
home_free=$(df -Pm /home | awk "NR == 2 {print \$4}")

if (( root_free < 400 )); then
    echo "WARNUNG: Unter 400 MB auf / frei."
fi

if (( home_free < 2000 )); then
    echo "WARNUNG: Unter 2 GB auf /home frei."
fi

echo "OK: Paketplanung abgeschlossen; nichts installiert."
'
