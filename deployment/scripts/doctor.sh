#!/usr/bin/env bash
set -Eeuo pipefail

source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
load_config read-only

echo "=== Host-Voraussetzungen: $AUTODOCS_TARGET ==="

ssh_prod_read '
set -eu

echo "Node.js: $(node --version)"
case "$(node --version)" in
    v22.*) ;;
    *) echo "FEHLER: Node.js 22 erforderlich." >&2; exit 1 ;;
esac

echo "npm: $(npm --version)"
echo "Python: $(python3.13 --version)"

python3.13 -c "
import fastapi, uvicorn, httpx, lxml, pydantic, psutil
print(\"Python-Abhängigkeiten: OK\")
"

for program in dpkg apt-get pg_dump psql curl tar; do
    command -v "$program" >/dev/null || {
        echo "FEHLER: Fehlendes Werkzeug: $program" >&2
        exit 1
    }
done

dpkg --audit

echo "=== Speicherplatz ==="
df -h / /home

root_free=$(df -Pm / | awk "NR == 2 {print \$4}")
home_free=$(df -Pm /home | awk "NR == 2 {print \$4}")

if [ "$root_free" -lt 300 ]; then
    echo "WARNUNG: Weniger als 300 MB frei auf /." >&2
    echo "Vor Installationen oder Deployments Speicherplatz schaffen." >&2
fi

if [ "$home_free" -lt 2000 ]; then
    echo "WARNUNG: Weniger als 2 GB frei auf /home." >&2
    echo "Vor einem neuen Release-Build Speicherbedarf prüfen." >&2
fi

echo "Host-Voraussetzungen geprüft."
'
