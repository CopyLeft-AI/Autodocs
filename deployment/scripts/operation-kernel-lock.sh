#!/usr/bin/env bash
# Gemeinsame Kernel-Sperre fuer spaetere Deployment-/Rollback-Ablaufe.
# Nur Funktionsdefinitionen; beim Laden keine Aktionen.
#
# Diese Sperre ist keine Root-Autorisierung.
# Es gibt hier bewusst keine sudo-, SSH- oder systemd-Aufrufe.

autodocs_kernel_lock_check() {
    [[ "$#" -eq 0 ]] || return 2

    local state_dir="/var/lib/autodocs-deployment"
    local lock_file="$state_dir/operation.lock"
    local state_meta file_meta file_links

    local command_name
    for command_name in realpath stat flock; do
        command -v "$command_name" >/dev/null 2>&1 || {
            echo "Abbruch: Sperrwerkzeug fehlt: $command_name" >&2
            return 2
        }
    done

    if [[ ! -d "$state_dir" || -L "$state_dir" ]] ||
       [[ "$(realpath -e -- "$state_dir" 2>/dev/null)" != "$state_dir" ]]; then
        echo "Abbruch: Kernel-Sperrverzeichnis ungueltig." >&2
        return 1
    fi

    state_meta="$(stat -c '%u:%g:%a' -- "$state_dir")" ||
        return 1

    if [[ "$state_meta" != "0:0:755" ]]; then
        echo "Abbruch: Kernel-Sperrverzeichnis nicht root:root 0755." >&2
        return 1
    fi

    if [[ ! -f "$lock_file" || -L "$lock_file" ]] ||
       [[ "$(realpath -e -- "$lock_file" 2>/dev/null)" != "$lock_file" ]]; then
        echo "Abbruch: Kernel-Sperrdatei fehlt oder ist unsicher." >&2
        return 1
    fi

    file_meta="$(stat -c '%u:%g:%a' -- "$lock_file")" ||
        return 1
    file_links="$(stat -c '%h' -- "$lock_file")" ||
        return 1

    if [[ "$file_meta" != "0:0:444" || "$file_links" != "1" ]]; then
        echo "Abbruch: Kernel-Sperrdatei hat unsichere Metadaten." >&2
        return 1
    fi
}

# Haelt die Kernel-Sperre bis zum Ende des uebergebenen Befehls.
# Laeuft in einer Subshell, damit Dateideskriptor 9 nicht
# dauerhaft im aufrufenden Prozess offen bleibt.
autodocs_kernel_lock_run() (
    [[ "$#" -ge 1 ]] || {
        echo "Abbruch: Kein geschuetzter Arbeitsschritt angegeben." >&2
        return 2
    }

    local lock_file="/var/lib/autodocs-deployment/operation.lock"
    local opened_inode path_inode

    autodocs_kernel_lock_check || return $?

    # Datei ausschliesslich lesend oeffnen.
    # Kein Anlegen, Truncate oder Veraendern.
    if ! exec 9< "$lock_file"; then
        echo "Abbruch: Kernel-Sperrdatei nicht lesbar." >&2
        return 1
    fi

    if ! flock -n -x 9; then
        echo "Abbruch: Deployment oder Rollback bereits aktiv." >&2
        return 1
    fi

    # Unter gehaltener Sperre Metadaten erneut kontrollieren.
    autodocs_kernel_lock_check || return $?

    # Sicherstellen, dass der geoeffnete Dateideskriptor
    # weiterhin zum geprueften Pfad gehoert.
    opened_inode="$(
        stat -L -c '%d:%i' -- "/proc/$BASHPID/fd/9"
    )" || return 1

    path_inode="$(stat -L -c '%d:%i' -- "$lock_file")" ||
        return 1

    if [[ "$opened_inode" != "$path_inode" ]]; then
        echo "Abbruch: Kernel-Sperrdatei wurde ausgetauscht." >&2
        return 1
    fi

    # Die aeussere Funktions-Subshell behaelt Deskriptor 9
    # und haelt damit die Kernel-Sperre.
    #
    # Den Arbeitsschritt in einer separaten Subshell starten.
    # Dort Deskriptor 9 VOR dem Arbeitsschritt schliessen.
    # So kann der Arbeitsschritt die Sperre des Halters nicht
    # freigeben und nicht an Hintergrundprozesse vererben.
    #
    # Die Sperre bleibt nur bis zum Ende des Vordergrund-
    # Arbeitsschritts gehalten. Hintergrundarbeit und ein
    # SIGKILL des Halters erfordern weitere Absicherung.
    (
        exec 9<&-
        "$@"
    )
)

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    echo "Abbruch: Nur als Funktionsbibliothek verwendbar." >&2
    exit 2
fi
