#!/usr/bin/env bash
# Nur Funktionsdefinitionen. Kein automatischer Dienst-Neustart.

rollback_service_healthy() {
    local service="$1"
    local expected_dir="$2"
    local health_url="$3"
    local component="$4"
    local actual_dir ml_exec status

    systemctl is-active --quiet "$service" || return 1

    actual_dir="$(systemctl show -P WorkingDirectory "$service")" ||
        return 1

    [[ "$actual_dir" == "$expected_dir" ]] || return 1

    if [[ "$component" == "ml" ]]; then
        ml_exec="$(systemctl show -P ExecStart "$service")" ||
            return 1

        [[ "$ml_exec" == *"path=$expected_dir/.venv/bin/uvicorn"* ]] ||
            return 1
    fi

    status="$(curl --silent --show-error --output /dev/null \
        --write-out '%{http_code}' \
        --connect-timeout 3 --max-time 10 \
        "$health_url")" || return 1

    [[ "$status" == "200" ]]
}

rollback_restart_services() {
    if [[ "$#" -ne 6 && "$#" -ne 7 ]]; then
        echo "Abbruch: Sechs Parameter, optional --recovery, erwartet." >&2
        return 2
    fi

    local recovery=0
    if [[ "$#" -eq 7 ]]; then
        if [[ "$7" != "--recovery" ]]; then
            echo "Abbruch: Unbekannter Neustartmodus." >&2
            return 2
        fi
        recovery=1
    fi

    local web="$1"
    local ml="$2"
    local release_root="$3"
    local release_id="$4"
    local web_url="$5"
    local ml_url="$6"
    local part service target url attempt healthy
    local release web_target ml_target
    local recovery_failed=0

    if [[ "$web" != "autodocs-web.service" ||
          "$ml" != "autodocs-ml.service" ]]; then
        echo "Abbruch: Unerwartete Dienstnamen." >&2
        return 2
    fi

    if [[ ! "$release_id" =~ ^[0-9a-f]{7}$ ||
          ! "$release_root" =~ ^/[A-Za-z0-9._/-]+$ ||
          "$release_root" == "/" ||
          "$release_root" == */ ]]; then
        echo "Abbruch: Ungueltiges Rollback-Ziel." >&2
        return 2
    fi

    local segment
    local -a segments
    IFS='/' read -r -a segments <<< "${release_root#/}"

    for segment in "${segments[@]}"; do
        if [[ -z "$segment" || "$segment" == "." ||
              "$segment" == ".." ]]; then
            echo "Abbruch: Unsicherer Release-Pfad." >&2
            return 2
        fi
    done

    for url in "$web_url" "$ml_url"; do
        if [[ ! "$url" =~ ^https?://[^[:space:]]+$ ]]; then
            echo "Abbruch: Ungueltiger Health-Endpunkt." >&2
            return 2
        fi
    done

    if [[ "$(id -u)" != "0" ]]; then
        echo "Abbruch: Root-Rechte erforderlich." >&2
        return 2
    fi

    command -v systemctl >/dev/null 2>&1 || return 2
    command -v curl >/dev/null 2>&1 || return 2

    release="$release_root/$release_id"
    web_target="$release/autodocs-app"
    ml_target="$release/ml-service"

    # Im normalen Modus muessen beide Dienste zuvor aktiv sein.
    # Bei einer Fehlerwiederherstellung kann bereits ein Dienst ausgefallen sein.
    if (( recovery == 0 )); then
        for service in "$ml" "$web"; do
            systemctl is-active --quiet "$service" || {
                echo "Abbruch: Dienst vor Neustart nicht aktiv: $service" >&2
                return 1
            }
        done
    fi

    systemctl daemon-reload || {
        echo "FEHLER: systemd daemon-reload fehlgeschlagen." >&2
        return 1
    }

    for part in ml web; do
        if [[ "$part" == ml ]]; then
            service="$ml"
            target="$ml_target"
            url="$ml_url"
        else
            service="$web"
            target="$web_target"
            url="$web_url"
        fi

        echo "Starte $part fuer Release $release_id neu."

        if ! systemctl restart "$service"; then
            echo "FEHLER: Neustart fehlgeschlagen: $service" >&2
            if (( recovery == 0 )); then
                return 1
            fi
            recovery_failed=1
        fi

        healthy=0

        for attempt in {1..15}; do
            if rollback_service_healthy \
                "$service" "$target" "$url" "$part"; then
                healthy=1
                break
            fi

            if (( attempt < 15 )); then
                sleep 2
            fi
        done

        if (( healthy != 1 )); then
            echo "FEHLER: Dienst nicht gesund im erwarteten Release: $service" >&2
            if (( recovery == 0 )); then
                return 1
            fi
            recovery_failed=1
        fi
    done

    # Nach dem Web-Neustart beide Dienste nochmals gemeinsam pruefen.
    if ! {
        rollback_service_healthy "$ml" "$ml_target" "$ml_url" ml &&
        rollback_service_healthy "$web" "$web_target" "$web_url" web
    }; then
        echo "FEHLER: Abschliessende gemeinsame Dienstpruefung fehlgeschlagen." >&2
        recovery_failed=1
    fi

    if (( recovery_failed != 0 )); then
        echo "KRITISCH: Nicht beide Dienste konnten gesund gestartet werden." >&2
        return 1
    fi

    echo "OK: Beide Dienste gesund im Release $release_id."
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    echo "Abbruch: Nur als Funktionsbibliothek verwendbar." >&2
    exit 2
fi
