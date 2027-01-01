#!/usr/bin/env bash
set -Eeuo pipefail

source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
load_config read-only

remote_script=$(cat <<'REMOTE'
set -Eeuo pipefail

echo "=== Dateisysteme ==="
df -h / /home /tmp

echo "=== Root-Dateisystem: groesste Verzeichnisse ==="
for path in /var /usr /root /opt; do
    if [[ -d "$path" ]]; then
        du -xhd1 "$path" 2>/dev/null || true
    fi
done | sort -h | tail -30

echo "=== APT, PostgreSQL, Logs und Cache ==="
for path in \
    /var/lib/apt/lists \
    /var/cache/apt \
    /var/log \
    /var/lib/postgresql \
    /var/cache \
    /root
do
    if [[ -e "$path" ]]; then
        du -xsh "$path" 2>/dev/null || true
    fi
done

echo "=== Systemd-Journal ==="
journalctl --disk-usage

echo "=== Groessere Logdateien ==="
find /var/log -xdev -type f -size +10M \
    -printf "%s Bytes | %p\n" |
    sort -nr |
    sed -n "1,15p"

echo "=== Freier Root-Speicher ==="
free_mb=$(df -Pm / | awk 'NR == 2 {print $4}')

echo "Frei auf /: ${free_mb} MB"

if (( free_mb < 300 )); then
    echo "WARNUNG: Weniger als 300 MB frei auf /."
    echo "Keine weiteren Installationen oder Deployments vor Speicherpruefung."
fi

echo "=== Aktive AutoDocs-Dienste ==="
for service in autodocs-web.service autodocs-ml.service; do
    systemctl show "$service" \
        -p ActiveState -p WorkingDirectory
done

echo "OK: Speicherdiagnose abgeschlossen. Nichts geloescht."
REMOTE
)

bash -n <<< "$remote_script"
ssh_prod "sudo bash -c $(printf '%q' "$remote_script")"
