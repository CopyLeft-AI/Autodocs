#!/usr/bin/env bash
set -Eeuo pipefail

source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
load_config read-only

remote_script=$(cat <<REMOTE
set -Eeuo pipefail

web_service=$(printf '%q' "$PROD_WEB_SERVICE")
ml_service=$(printf '%q' "$PROD_ML_SERVICE")
web_url=$(printf '%q' "$PROD_WEB_URL")
ml_url=$(printf '%q' "$PROD_ML_HEALTH_URL")

echo "=== Aktive Dienste ==="

for service in "\$web_service" "\$ml_service"; do
    systemctl show "\$service" \
        -p ActiveState -p WorkingDirectory
done

echo "=== Health-Checks ==="

curl -fsS --connect-timeout 3 --max-time 15 \
    -o /dev/null -w "Web: HTTP %{http_code}\n" "\$web_url"

curl -fsS --connect-timeout 3 --max-time 15 \
    -o /dev/null -w "ML: HTTP %{http_code}\n" "\$ml_url"

echo "=== Speicher ==="
df -h / /home
REMOTE
)

ssh_prod "sudo bash -c $(printf '%q' "$remote_script")"
