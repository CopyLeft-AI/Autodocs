#!/usr/bin/env bash
set -Eeuo pipefail

source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

[[ "${AUTODOCS_DEPLOY_LOCK_HELD:-}" == 1 ]] ||
    die "Aktivierung nur innerhalb des gesperrten Deployments erlaubt."

load_config

component="${1:?Komponente ml oder web fehlt}"

case "$component" in
    ml)
        service="$PROD_ML_SERVICE"
        subdir="ml-service"
        health_url="$PROD_ML_HEALTH_URL"
        ;;
    web)
        service="$PROD_WEB_SERVICE"
        subdir="autodocs-app"
        health_url="$PROD_WEB_URL"
        ;;
    *)
        die "Unbekannte Komponente: $component"
        ;;
esac

[[ "$service" =~ ^[a-zA-Z0-9_.@-]+\.service$ ]] ||
    die "Ungueltiger Dienstname."

[[ "$PROD_RELEASE_DIR" =~ ^/[a-zA-Z0-9._/-]+$ ]] ||
    die "Ungueltiger Release-Pfad."

[[ "$health_url" == http://* || "$health_url" == https://* ]] ||
    die "Ungueltiger Health-Endpunkt."

require_command ssh

release="$PROD_RELEASE_DIR/${AUTODOCS_RELEASE:0:7}"
target="$release/$subdir"

remote_script=$(cat <<REMOTE
set -Eeuo pipefail
umask 077

component=$(printf '%q' "$component")
service=$(printf '%q' "$service")
release=$(printf '%q' "$release")
target=$(printf '%q' "$target")
health_url=$(printf '%q' "$health_url")

[[ -d "\$release" && ! -L "\$release" ]] ||
    { echo "Release-Verzeichnis fehlt oder ist ein Symlink." >&2; exit 1; }

[[ -f "\$release/.autodocs-source.sha256" ]] ||
    { echo "Release wurde nicht verifiziert bereitgestellt." >&2; exit 1; }

[[ -d "\$target" && ! -L "\$target" ]] ||
    { echo "Dienstverzeichnis fehlt oder ist ein Symlink." >&2; exit 1; }

if [[ "\$component" == ml ]]; then
    [[ -x "\$target/.venv/bin/uvicorn" ]] ||
        { echo "ML-Programm fehlt." >&2; exit 1; }
else
    [[ -f "\$target/.next/BUILD_ID" ]] ||
        { echo "Next.js-Build fehlt." >&2; exit 1; }
fi

systemctl is-active --quiet "\$service" ||
    { echo "Dienst ist vor der Aktivierung nicht aktiv." >&2; exit 1; }

previous=\$(systemctl show -P WorkingDirectory "\$service")
[[ -n "\$previous" && "\$previous" != "\$target" ]] ||
    { echo "Dienst ist bereits auf dem Ziel-Release oder hat keinen Ausgangspfad." >&2; exit 1; }

override_dir="/etc/systemd/system/\$service.d"
override="\$override_dir/90-autodocs-managed.conf"

[[ ! -L "\$override_dir" && ! -L "\$override" ]] ||
    { echo "Symlink bei systemd-Overrides nicht erlaubt." >&2; exit 1; }

install -d -o root -g root -m 0755 "\$override_dir"
work=\$(mktemp -d /etc/systemd/system/.autodocs-activate.XXXXXXXX)

changed=0
had_previous=0

if [[ -e "\$override" ]]; then
    [[ -f "\$override" ]] ||
        { rm -rf -- "\$work"; echo "Ungueltige Override-Datei." >&2; exit 1; }
    cp -p -- "\$override" "\$work/previous.conf"
    had_previous=1
fi

cleanup() {
    result=\$?
    trap - EXIT

    if (( result != 0 && changed == 1 )); then
        echo "Aktivierung fehlgeschlagen; stelle vorherige Dienstkonfiguration wieder her." >&2
        restored=1
        if (( had_previous == 1 )); then
            cp -p -- "\$work/previous.conf" "\$override" || restored=0
        else
            rm -f -- "\$override" || restored=0
        fi

        restore_healthy=0

        if (( restored == 1 )) &&
           systemctl daemon-reload &&
           systemctl restart "\$service"; then
            for attempt in {1..10}; do
                if systemctl is-active --quiet "\$service" &&
                   [[ "\$(systemctl show -P WorkingDirectory "\$service")" == "\$previous" ]] &&
                   curl -fsS --connect-timeout 3 --max-time 8 "\$health_url" >/dev/null; then
                    restore_healthy=1
                    break
                fi
                sleep 2
            done
        fi

        if (( restore_healthy == 1 )); then
            echo "Vorheriges Release wiederhergestellt und gesund: \$previous" >&2
        else
            echo "KRITISCH: Vorheriges Release konnte nicht nachweislich gesund wiederhergestellt werden!" >&2
        fi
    fi

    rm -rf -- "\$work"
    exit "\$result"
}
trap cleanup EXIT

{
    printf '%s\n' '[Service]'
    printf 'WorkingDirectory=%s\n' "\$target"

    if [[ "\$component" == ml ]]; then
        printf '%s\n' 'ExecStart='
        printf 'ExecStart=%s/.venv/bin/uvicorn app:app --host 127.0.0.1 --port 8500\n' "\$target"
    fi
} > "\$work/next.conf"

chmod 0644 "\$work/next.conf"
mv -- "\$work/next.conf" "\$override"
changed=1

systemctl daemon-reload
systemctl restart "\$service"

healthy=0
for attempt in {1..15}; do
    if systemctl is-active --quiet "\$service" &&
       curl -fsS --connect-timeout 3 --max-time 8 "\$health_url" >/dev/null; then
        healthy=1
        break
    fi
    sleep 2
done

(( healthy == 1 )) ||
    { echo "Health-Pruefung nach Aktivierung fehlgeschlagen." >&2; exit 1; }

[[ "\$(systemctl show -P WorkingDirectory "\$service")" == "\$target" ]] ||
    { echo "Dienst verwendet nicht das erwartete Release." >&2; exit 1; }

echo "Dienst erfolgreich aktiviert: \$service"
REMOTE
)

bash -n <<< "$remote_script" ||
    die "Erzeugtes Remote-Aktivierungsskript hat einen Syntaxfehler."

info "Aktiviere $component fuer Release ${AUTODOCS_RELEASE:0:7}."
ssh_prod "sudo bash -c $(printf '%q' "$remote_script")"
info "Aktivierung von $component erfolgreich."
