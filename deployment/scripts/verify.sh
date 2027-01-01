#!/usr/bin/env bash
set -Eeuo pipefail

source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
load_config

expected_short=""

case "$#" in
    0)
        ;;
    1)
        [[ "$1" == "--expected-release" ]] ||
            die "Unbekannter Parameter: $1"
        expected_short="${AUTODOCS_RELEASE:0:7}"
        ;;
    2)
        [[ "$1" == "--release" ]] ||
            die "Unbekannter Parameter: $1"
        [[ "$2" =~ ^[0-9a-f]{7}$ ]] ||
            die "Ungueltige Release-ID: $2"
        expected_short="$2"
        ;;
    *)
        die "Verwendung: verify.sh [--expected-release | --release RELEASE-ID]"
        ;;
esac

[[ "$PROD_RELEASE_DIR" =~ ^/[a-zA-Z0-9._/-]+$ ]] ||
    die "Ungueltiger Release-Pfad."

for service in "$PROD_WEB_SERVICE" "$PROD_ML_SERVICE"; do
    [[ "$service" =~ ^[a-zA-Z0-9_.@-]+\.service$ ]] ||
        die "Ungueltiger Dienstname."
done

for url in "$PROD_WEB_URL" "$PROD_ML_HEALTH_URL"; do
    [[ "$url" =~ ^https?://[^[:space:]]+$ ]] ||
        die "Ungueltiger Health-Endpunkt."
done

remote_script=$(cat <<REMOTE
set -Eeuo pipefail

release_root=$(printf '%q' "$PROD_RELEASE_DIR")
web_service=$(printf '%q' "$PROD_WEB_SERVICE")
ml_service=$(printf '%q' "$PROD_ML_SERVICE")
web_url=$(printf '%q' "$PROD_WEB_URL")
ml_url=$(printf '%q' "$PROD_ML_HEALTH_URL")
expected=$(printf '%q' "$expected_short")

for service in "\$web_service" "\$ml_service"; do
    systemctl is-active --quiet "\$service" || {
        echo "FEHLER: Dienst nicht aktiv: \$service" >&2
        exit 1
    }
done

web_dir=\$(systemctl show -P WorkingDirectory "\$web_service")
ml_dir=\$(systemctl show -P WorkingDirectory "\$ml_service")

[[ "\$web_dir" == */autodocs-app ]] ||
    { echo "FEHLER: Ungueltiger Web-Arbeitspfad." >&2; exit 1; }

[[ "\$ml_dir" == */ml-service ]] ||
    { echo "FEHLER: Ungueltiger ML-Arbeitspfad." >&2; exit 1; }

web_release="\${web_dir%/autodocs-app}"
ml_release="\${ml_dir%/ml-service}"

[[ "\$web_release" == "\$ml_release" ]] ||
    { echo "FEHLER: Web und ML verwenden unterschiedliche Releases." >&2; exit 1; }

short="\${web_release##*/}"

[[ "\$short" =~ ^[0-9a-f]{7}$ &&
   "\$web_release" == "\$release_root/\$short" ]] ||
    { echo "FEHLER: Unerwarteter Release-Pfad." >&2; exit 1; }

[[ -z "\$expected" || "\$short" == "\$expected" ]] ||
    { echo "FEHLER: Aktives Release stimmt nicht mit dem erwarteten Commit ueberein." >&2; exit 1; }

[[ -d "\$web_dir" && -d "\$ml_dir" ]] ||
    { echo "FEHLER: Aktives Release-Verzeichnis fehlt." >&2; exit 1; }

ml_exec=\$(systemctl show -P ExecStart "\$ml_service")

[[ "\$ml_exec" == *"path=\$ml_dir/.venv/bin/uvicorn"* ]] ||
    { echo "FEHLER: ML-Startprogramm gehoert nicht zum aktiven Release." >&2; exit 1; }

for url in "\$ml_url" "\$web_url"; do
    status=\$(curl --silent --show-error --output /dev/null \
        --write-out '%{http_code}' \
        --connect-timeout 3 --max-time 10 "\$url") || {
        echo "FEHLER: Health-Endpunkt nicht erreichbar." >&2
        exit 1
    }

    [[ "\$status" == 200 ]] || {
        echo "FEHLER: Health-Endpunkt liefert HTTP \$status statt 200." >&2
        exit 1
    }
done

echo "Web und ML aktiv, HTTP 200, gemeinsames Release: \$short"
REMOTE
)

bash -n <<< "$remote_script" ||
    die "Remote-Verifikationsskript hat einen Syntaxfehler."

info "Pruefe produktive Dienste und Release-Zuordnung."
ssh_prod "sudo bash -c $(printf '%q' "$remote_script")"
info "Produktionsverifikation erfolgreich."
