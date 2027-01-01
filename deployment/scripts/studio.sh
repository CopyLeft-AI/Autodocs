#!/usr/bin/env bash
set -euo pipefail
umask 077
url=${AUTODOCS_URL:-http://127.0.0.1:${PORT:-4178}}
python=${AUTODOCS_PYTHON:-ml-service/.venv/bin/python}
check_backups(){
    local root=${AUTODOCS_BACKUP_DIR:?Set AUTODOCS_BACKUP_DIR to the existing backup directory}
    (
        cd -- "$root"
        [[ -s SHA256SUMS && ! -L SHA256SUMS && "$(stat -c '%u:%a' SHA256SUMS)" == "$(id -u):600" ]]
        sha256sum --strict --check SHA256SUMS
    )
}
smoke(){
    curl --fail --silent --show-error --max-time 10 "${url%/}/api/ready" | "$python" -c 'import json,sys; assert json.load(sys.stdin)["ready"] is True'
    curl --fail --silent --show-error --max-time 10 "${url%/}/api/openapi.json" | "$python" -c 'import json,sys; assert "paths" in json.load(sys.stdin)'
}
case "$1" in
    doctor)
        bun --version
        "$python" -B -c 'import fastapi,httpx,lxml.etree,psutil,pydantic,uvicorn'
        test -f ml-service/studio.py
        command -v ssh flock curl
        ;;
    status) curl --silent --show-error --fail --max-time 10 "${url%/}/api/ready" ;;
    disk-report) df -h . "${AUTODOCS_HOME:-.}" ;;
    prepare-host-plan) apt-get --simulate --no-install-recommends install python3-venv openssh-client curl util-linux ;;
    verify-backups) check_backups ;;
    smoke-test|verify) smoke ;;
    build-only|deploy)
        # Lock this checkout without writing deployment state into the repository.
        exec 9<.
        flock -n 9
        docker compose config --quiet
        docker compose build autodocs
        if [[ "$1" == deploy ]]; then
            check_backups
            docker compose up --wait --no-build autodocs
            smoke
        fi ;;
    *) exit 64 ;;
esac
