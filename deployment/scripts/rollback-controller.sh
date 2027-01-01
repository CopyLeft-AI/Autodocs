#!/usr/bin/env bash
source "$(dirname -- "${BASH_SOURCE[0]}")/rollback-restart-services.sh"
# Hilfsfunktionen fuer den spaeteren Rollback-Controller.
# Beim Laden werden keine Dateien geaendert und keine Dienste gestartet.

rollback_check_systemd_root() {
    [[ "$#" -eq 1 ]] || return 2

    local requested="$1"
    local canonical

    command -v realpath >/dev/null 2>&1 || return 2
    canonical="$(realpath -m -- "$requested")" || return 2

    # Keine relativen Pfade, Symlink-Umwege oder abweichenden
    # Schreibweisen wie /etc/systemd/system/ akzeptieren.
    if [[ "$requested" != /* ||
          "$requested" == "/" ||
          "$requested" != "$canonical" ]]; then
        echo "Abbruch: Systemd-Pfad ist nicht kanonisch." >&2
        return 2
    fi

    if [[ "$canonical" == "/etc/systemd/system" ]]; then
        if [[ "${AUTODOCS_ROLLBACK_APPROVED:-}" != "YES" ]]; then
            echo "Abbruch: Produktive Rollback-Aktion nicht freigegeben." >&2
            return 2
        fi

        if [[ "$(id -u)" != "0" ]]; then
            echo "Abbruch: Produktive Rollback-Aktion erfordert root." >&2
            return 2
        fi
    fi
}

rollback_capture_overrides() {
    [[ "$#" -eq 2 ]] || {
        echo "Abbruch: SYSTEMD-ROOT SNAPSHOT-DIR erwartet." >&2
        return 2
    }

    local systemd_root="$1"
    local snapshot_dir="$2"
    local service directory override snapshot

    [[ -d "$systemd_root" && ! -L "$systemd_root" ]] || {
        echo "Abbruch: Ungueltiges systemd-Verzeichnis." >&2
        return 1
    }

    [[ -d "$snapshot_dir" && ! -L "$snapshot_dir" ]] || {
        echo "Abbruch: Ungueltiges Snapshot-Verzeichnis." >&2
        return 1
    }

    [[ "$(stat -c %a -- "$snapshot_dir")" == 700 ]] || {
        echo "Abbruch: Snapshot-Verzeichnis muss Rechte 0700 haben." >&2
        return 1
    }

    [[ "$(stat -c %u -- "$snapshot_dir")" == "$(id -u)" ]] || {
        echo "Abbruch: Snapshot-Verzeichnis hat falschen Eigentuemer." >&2
        return 1
    }

    [[ ! -e "$snapshot_dir/.complete" &&
       ! -L "$snapshot_dir/.complete" ]] || {
        echo "Abbruch: Snapshot ist bereits abgeschlossen." >&2
        return 1
    }

    for service in autodocs-ml.service autodocs-web.service; do
        directory="$systemd_root/$service.d"
        override="$directory/90-autodocs-managed.conf"
        snapshot="$snapshot_dir/$service"

        [[ ! -e "$snapshot.present" && ! -L "$snapshot.present" &&
           ! -e "$snapshot.absent" && ! -L "$snapshot.absent" ]] || {
            echo "Abbruch: Snapshot-Eintrag existiert bereits." >&2
            return 1
        }

        [[ ! -L "$directory" ]] || {
            echo "Abbruch: Override-Verzeichnis ist ein Symlink." >&2
            return 1
        }

        if [[ -e "$directory" && ! -d "$directory" ]]; then
            echo "Abbruch: Override-Pfad ist kein Verzeichnis." >&2
            return 1
        fi

        [[ ! -L "$override" ]] || {
            echo "Abbruch: Override-Datei ist ein Symlink." >&2
            return 1
        }

        if [[ -e "$override" ]]; then
            [[ -f "$override" ]] || {
                echo "Abbruch: Override ist keine regulaere Datei." >&2
                return 1
            }

            local override_mode
            override_mode="$(stat -c %a -- "$override")" || return 1

            [[ "$override_mode" == 600 ||
               "$override_mode" == 640 ||
               "$override_mode" == 644 ]] || {
                echo "Abbruch: Unsichere Override-Dateirechte: $override_mode" >&2
                return 1
            }

            [[ "$(stat -c %u -- "$override")" == "$(id -u)" &&
               "$(stat -c %g -- "$override")" == "$(id -g)" ]] || {
                echo "Abbruch: Override hat unerwarteten Eigentuemer." >&2
                return 1
            }

            cp -p -- "$override" "$snapshot.present" || return 1

            cmp -s -- "$override" "$snapshot.present" || {
                echo "Abbruch: Snapshot-Vergleich fehlgeschlagen." >&2
                return 1
            }
        else
            : > "$snapshot.absent" || return 1
            chmod 0600 "$snapshot.absent" || return 1
        fi
    done

    # Erst nach beiden erfolgreichen Sicherungen wird der Snapshot
    # als vollstaendig markiert. Die Markierung wird atomar veroeffentlicht.
    local completion_tmp

    completion_tmp="$(mktemp "$snapshot_dir/.complete.tmp.XXXXXXXX")" ||
        return 1

    if ! {
        printf 'complete\n' > "$completion_tmp" &&
        chmod 0600 "$completion_tmp" &&
        mv -T -- "$completion_tmp" "$snapshot_dir/.complete"
    }; then
        rm -f -- "$completion_tmp"
        echo "Abbruch: Snapshot-Abschlussmarkierung fehlgeschlagen." >&2
        return 1
    fi

    echo "OK: Ausgangszustand beider verwalteter Overrides gesichert."
}


# Nur vollstaendige, unveraenderte Snapshot-Strukturen akzeptieren.
# Diese Funktion fuehrt keine Wiederherstellung aus.
rollback_validate_snapshot() {
    [[ "$#" -eq 1 ]] || {
        echo "Abbruch: SNAPSHOT-DIR erwartet." >&2
        return 2
    }

    local snapshot_dir="$1"
    local completion="$snapshot_dir/.complete"
    local service present absent entry name mode
    local count=0

    [[ -d "$snapshot_dir" && ! -L "$snapshot_dir" ]] || return 1
    [[ "$(stat -c %u -- "$snapshot_dir")" == "$(id -u)" ]] || return 1
    [[ "$(stat -c %a -- "$snapshot_dir")" == 700 ]] || return 1

    [[ -f "$completion" && ! -L "$completion" ]] || return 1
    [[ "$(stat -c %u -- "$completion")" == "$(id -u)" ]] || return 1
    [[ "$(stat -c %a -- "$completion")" == 600 ]] || return 1
    cmp -s -- "$completion" <(printf 'complete\n') || return 1

    for service in autodocs-ml.service autodocs-web.service; do
        present="$snapshot_dir/$service.present"
        absent="$snapshot_dir/$service.absent"

        if [[ -e "$present" || -L "$present" ]]; then
            [[ ! -e "$absent" && ! -L "$absent" ]] || return 1
            [[ -f "$present" && ! -L "$present" ]] || return 1
            [[ "$(stat -c %u -- "$present")" == "$(id -u)" ]] || return 1

            mode="$(stat -c %a -- "$present")"
            [[ "$mode" == 600 || "$mode" == 640 || "$mode" == 644 ]] ||
                return 1

            [[ "$(stat -c %s -- "$present")" -le 1048576 ]] || return 1
        else
            [[ -f "$absent" && ! -L "$absent" ]] || return 1
            [[ "$(stat -c %u -- "$absent")" == "$(id -u)" ]] || return 1
            [[ "$(stat -c %a -- "$absent")" == 600 ]] || return 1
            [[ "$(stat -c %s -- "$absent")" == 0 ]] || return 1
        fi
    done

    # Genau drei Eintraege: Abschlussmarkierung und zwei Dienstzustaende.
    for entry in "$snapshot_dir"/* "$snapshot_dir"/.[!.]* "$snapshot_dir"/..?*; do
        [[ -e "$entry" || -L "$entry" ]] || continue
        name="${entry##*/}"

        case "$name" in
            .complete|autodocs-ml.service.present|autodocs-ml.service.absent|\
autodocs-web.service.present|autodocs-web.service.absent)
                ;;
            *)
                echo "Abbruch: Unerwarteter Snapshot-Eintrag: $name" >&2
                return 1
                ;;
        esac

        ((count += 1))
    done

    [[ "$count" -eq 3 ]] || return 1

    echo "OK: Snapshot vollstaendig und strukturell gueltig."
}


# Stellt ausschliesslich die beiden verwalteten Overrides wieder her.
# Dienst-Neustarts und Health-Checks erfolgen spaeter im Controller.
rollback_restore_overrides() (
    [[ "$#" -eq 2 ]] || {
        echo "Abbruch: SYSTEMD-ROOT SNAPSHOT-DIR erwartet." >&2
        return 2
    }

    local systemd_root="$1"
    local snapshot_dir="$2"
    local service directory override present temporary

    rollback_check_systemd_root "$systemd_root" || return $?

    rollback_validate_snapshot "$snapshot_dir" >/dev/null || {
        echo "Abbruch: Snapshot ist nicht gueltig." >&2
        return 1
    }

    [[ -d "$systemd_root" && ! -L "$systemd_root" ]] || {
        echo "Abbruch: Ungueltiges systemd-Verzeichnis." >&2
        return 1
    }

    # Beide Ziele vollstaendig pruefen, bevor eine Datei veraendert wird.
    for service in autodocs-ml.service autodocs-web.service; do
        directory="$systemd_root/$service.d"
        override="$directory/90-autodocs-managed.conf"
        present="$snapshot_dir/$service.present"

        [[ ! -L "$directory" && ! -L "$override" ]] || {
            echo "Abbruch: Symlink bei systemd-Overrides." >&2
            return 1
        }

        if [[ -e "$directory" ]]; then
            [[ -d "$directory" ]] || {
                echo "Abbruch: Override-Pfad ist kein Verzeichnis." >&2
                return 1
            }

            [[ "$(stat -c '%u:%g' -- "$directory")" == "$(id -u):$(id -g)" ]] || {
                echo "Abbruch: Override-Verzeichnis hat falschen Eigentuemer." >&2
                return 1
            }

            [[ "$(stat -c %a -- "$directory")" == 755 ]] || {
                echo "Abbruch: Override-Verzeichnis hat falsche Rechte." >&2
                return 1
            }
        fi

        [[ ! -e "$override" || -f "$override" ]] || {
            echo "Abbruch: Override ist keine regulaere Datei." >&2
            return 1
        }

        if [[ -f "$present" && ! -d "$directory" ]]; then
            echo "Abbruch: Zielverzeichnis fuer Snapshot fehlt." >&2
            return 1
        fi
    done

    # Auch den Zustand unmittelbar vor diesem Ruecksicherungsversuch
    # sichern. So koennen bereits erfolgte Aenderungen rueckgaengig
    # gemacht werden, falls die zweite Dateioperation fehlschlaegt.
    local work original temporary i
    local failed=0 undo_failed=0 preserve_work=0
    local -a changed=()

    # Separat vom Original-Snapshot aufbewahren, damit dieser
    # auch nach einem kritischen Fehler weiterhin validierbar bleibt.
    work="$(mktemp -d "${snapshot_dir}.pre-restore.XXXXXXXX")" ||
        return 1

    trap 'if (( preserve_work == 0 )); then rm -rf -- "$work"; fi' EXIT

    for service in autodocs-ml.service autodocs-web.service; do
        override="$systemd_root/$service.d/90-autodocs-managed.conf"

        if [[ -f "$override" ]]; then
            cp -p -- "$override" "$work/$service.present" || return 1
            cmp -s -- "$override" "$work/$service.present" || return 1
        else
            : > "$work/$service.absent" || return 1
        fi
    done

    # Die eigentliche Ruecksicherung. Erfolgreiche Aenderungen werden
    # protokolliert, damit sie bei einem Fehler umgekehrt werden koennen.
    for service in autodocs-ml.service autodocs-web.service; do
        directory="$systemd_root/$service.d"
        override="$directory/90-autodocs-managed.conf"
        present="$snapshot_dir/$service.present"

        if [[ -f "$present" ]]; then
            temporary="$(mktemp "$directory/.autodocs-restore.XXXXXXXX")" || {
                failed=1
                break
            }

            if cp -p -- "$present" "$temporary" &&
               cmp -s -- "$present" "$temporary" &&
               mv -fT -- "$temporary" "$override"; then
                changed+=("$service")
            else
                rm -f -- "$temporary"
                failed=1
                break
            fi
        elif [[ -e "$override" ]]; then
            if rm -- "$override"; then
                changed+=("$service")
            else
                failed=1
                break
            fi
        fi
    done

    if (( failed != 0 )); then
        echo "FEHLER: Ruecksicherung fehlgeschlagen; mache Aenderungen rueckgaengig." >&2

        # Bereits geaenderte Dateien in umgekehrter Reihenfolge
        # auf den Zustand vor diesem Versuch zuruecksetzen.
        for ((i=${#changed[@]}-1; i>=0; i--)); do
            service="${changed[i]}"
            directory="$systemd_root/$service.d"
            override="$directory/90-autodocs-managed.conf"
            original="$work/$service.present"

            if [[ -f "$original" ]]; then
                temporary="$(mktemp "$directory/.autodocs-undo.XXXXXXXX")" || {
                    undo_failed=1
                    continue
                }

                if ! {
                    cp -p -- "$original" "$temporary" &&
                    cmp -s -- "$original" "$temporary" &&
                    mv -fT -- "$temporary" "$override"
                }; then
                    rm -f -- "$temporary"
                    undo_failed=1
                fi
            elif [[ -e "$override" || -L "$override" ]]; then
                rm -- "$override" || undo_failed=1
            fi
        done

        # Nicht nur Befehlsstatus, sondern auch Inhalt und
        # Dateimetadaten beider urspruenglicher Zustaende vergleichen.
        for service in autodocs-ml.service autodocs-web.service; do
            override="$systemd_root/$service.d/90-autodocs-managed.conf"
            original="$work/$service.present"

            if [[ -f "$original" ]]; then
                if ! cmp -s -- "$original" "$override"; then
                    undo_failed=1
                elif [[ "$(stat -c '%u:%g:%a' -- "$original")" != \
                        "$(stat -c '%u:%g:%a' -- "$override")" ]]; then
                    undo_failed=1
                fi
            elif [[ -e "$override" || -L "$override" ]]; then
                undo_failed=1
            fi
        done

        if (( undo_failed != 0 )); then
            preserve_work=1
            echo "KRITISCH: Ausgangszustand nicht vollstaendig wiederhergestellt!" >&2
            echo "KRITISCH: Notfallsicherung erhalten: $work" >&2
            echo "KRITISCH: Manuelle Pruefung erforderlich; keinen weiteren Rollback starten." >&2
        else
            echo "OK: Beide Overrides auf den Zustand vor dem Versuch zurueckgesetzt." >&2
        fi

        return 1
    fi

    echo "OK: Beide urspruenglichen Override-Zustaende wiederhergestellt."
)


# Ermittelt das gemeinsame aktive Release vor einem Rollback.
# Ausschliesslich lesende systemctl-Aufrufe; keine Dienst-Aenderungen.
rollback_capture_active_release() {
    [[ "$#" -eq 1 ]] || {
        echo "Abbruch: RELEASE-ROOT erwartet." >&2
        return 2
    }

    local release_root="$1"
    local web="autodocs-web.service"
    local ml="autodocs-ml.service"
    local web_dir ml_dir web_release ml_release short ml_exec
    local segment
    local -a segments

    [[ "$release_root" =~ ^/[A-Za-z0-9._/-]+$ &&
       "$release_root" != "/" &&
       "$release_root" != */ ]] || {
        echo "Abbruch: Ungueltiges Release-Wurzelverzeichnis." >&2
        return 2
    }

    IFS='/' read -r -a segments <<< "${release_root#/}"
    for segment in "${segments[@]}"; do
        [[ -n "$segment" && "$segment" != "." &&
           "$segment" != ".." ]] || {
            echo "Abbruch: Unsicherer Release-Pfad." >&2
            return 2
        }
    done

    command -v systemctl >/dev/null 2>&1 || return 2

    systemctl is-active --quiet "$ml" &&
    systemctl is-active --quiet "$web" || {
        echo "Abbruch: Nicht beide Dienste sind aktiv." >&2
        return 1
    }

    web_dir="$(systemctl show -P WorkingDirectory "$web")" || return 1
    ml_dir="$(systemctl show -P WorkingDirectory "$ml")" || return 1

    [[ "$web_dir" == */autodocs-app &&
       "$ml_dir" == */ml-service ]] || {
        echo "Abbruch: Unerwartete Dienst-Arbeitsverzeichnisse." >&2
        return 1
    }

    web_release="${web_dir%/autodocs-app}"
    ml_release="${ml_dir%/ml-service}"
    short="${web_release##*/}"

    [[ "$short" =~ ^[0-9a-f]{7}$ &&
       "$web_release" == "$release_root/$short" &&
       "$ml_release" == "$web_release" ]] || {
        echo "Abbruch: Dienste verwenden kein gemeinsames Release." >&2
        return 1
    }

    ml_exec="$(systemctl show -P ExecStart "$ml")" || return 1

    [[ "$ml_exec" == *"path=$ml_dir/.venv/bin/uvicorn"* ]] || {
        echo "Abbruch: ML-Startprogramm passt nicht zum aktiven Release." >&2
        return 1
    }

    printf '%s\n' "$short"
}



# Root-geschuetzte, release-uebergreifende Notfallsperre.
# /var/lib/autodocs-deployment muss root:root, Modus 0755 besitzen.
# Der SSH-Benutzer darf den Zustand nur lesen.
rollback_emergency_check() {
    [[ "$#" -eq 0 ]] || return 2

    local state_dir="/var/lib/autodocs-deployment"
    local marker="$state_dir/rollback-emergency-stop"

    if [[ ! -d "$state_dir" || -L "$state_dir" ]] ||
       [[ "$(realpath -e -- "$state_dir" 2>/dev/null)" != "$state_dir" ]] ||
       [[ "$(stat -c %u -- "$state_dir" 2>/dev/null)" != "0" ]] ||
       [[ "$(stat -c %a -- "$state_dir" 2>/dev/null)" != "755" ]]; then
        echo "Abbruch: Root-geschuetztes Notfallverzeichnis fehlt oder ist unsicher." >&2
        return 2
    fi

    if [[ -e "$marker" || -L "$marker" ]]; then
        echo "KRITISCH: Dauerhafte Rollback-Notfallsperre vorhanden." >&2
        echo "KRITISCH: Manuelle Pruefung erforderlich." >&2
        return 1
    fi
}

# Ausschliesslich root darf die Sperre aktivieren.
# Es gibt bewusst keine automatische Freigabefunktion.
rollback_emergency_arm() {
    [[ "$#" -eq 0 ]] || return 2

    if [[ "$(id -u)" != "0" ]]; then
        echo "Abbruch: Notfallsperre darf nur root setzen." >&2
        return 2
    fi

    rollback_emergency_check || return $?

    local marker="/var/lib/autodocs-deployment/rollback-emergency-stop"

    if ! mkdir -m 0700 -- "$marker"; then
        echo "KRITISCH: Notfallsperre konnte nicht erstellt werden." >&2
        return 1
    fi

    if [[ ! -d "$marker" || -L "$marker" ]] ||
       [[ "$(stat -c %u -- "$marker")" != "0" ]] ||
       [[ "$(stat -c %a -- "$marker")" != "700" ]]; then
        echo "KRITISCH: Notfallsperre hat ungueltige Metadaten." >&2
        return 1
    fi

    echo "OK: Root-geschuetzte Rollback-Notfallsperre gesetzt."
}

# Bereitet einen Rollback vor, ohne systemd-Dateien zu veraendern.
# Gibt bei Erfolg ausschliesslich die bisher aktive Release-ID aus.
rollback_prepare_state() {
    [[ "$#" -eq 4 ]] || {
        echo "Abbruch: SYSTEMD-ROOT SNAPSHOT-DIR RELEASE-ROOT ZIEL-RELEASE erwartet." >&2
        return 2
    }

    local systemd_root="$1"
    local snapshot_dir="$2"
    local release_root="$3"
    local target_release="$4"
    local previous_release

    [[ "$target_release" =~ ^[0-9a-f]{7}$ ]] || {
        echo "Abbruch: Ungueltige Ziel-Release-ID." >&2
        return 2
    }

    rollback_check_systemd_root "$systemd_root" || return $?

    [[ -d "$snapshot_dir" && ! -L "$snapshot_dir" ]] || {
        echo "Abbruch: Snapshot-Verzeichnis fehlt oder ist ein Symlink." >&2
        return 1
    }

    [[ -z "$(find "$snapshot_dir" -mindepth 1 -maxdepth 1 -print -quit)" ]] || {
        echo "Abbruch: Snapshot-Verzeichnis ist nicht leer." >&2
        return 1
    }

    previous_release="$(rollback_capture_active_release "$release_root")" ||
        return 1

    [[ "$previous_release" != "$target_release" ]] || {
        echo "Abbruch: Rollback-Ziel ist bereits aktiv." >&2
        return 1
    }

    rollback_capture_overrides "$systemd_root" "$snapshot_dir" >/dev/null ||
        return 1

    rollback_validate_snapshot "$snapshot_dir" >/dev/null || {
        echo "Abbruch: Gesicherter Ausgangszustand ist ungueltig." >&2
        return 1
    }

    printf '%s\n' "$previous_release"
}


# Nach einem fehlgeschlagenen Rollback beide Dienste auf das
# vorherige Release zuruecksetzen.
# Nur Funktionsdefinition: kein automatischer Aufruf.
rollback_recover_previous_state() {
    [[ "$#" -eq 6 ]] || {
        echo "Abbruch: SYSTEMD-ROOT SNAPSHOT RELEASE-ROOT RELEASE-ID WEB-URL ML-URL erwartet." >&2
        return 2
    }

    local systemd_root="$1"
    local snapshot_dir="$2"
    local release_root="$3"
    local previous_release="$4"
    local web_url="$5"
    local ml_url="$6"

    [[ "$previous_release" =~ ^[0-9a-f]{7}$ ]] || {
        echo "Abbruch: Ungueltige vorherige Release-ID." >&2
        return 2
    }

    rollback_check_systemd_root "$systemd_root" || return $?

    rollback_validate_snapshot "$snapshot_dir" >/dev/null || {
        echo "KRITISCH: Ausgangs-Snapshot ungueltig; keine Neustarts." >&2
        return 1
    }

    echo "Stelle urspruengliche Konfiguration beider Dienste wieder her."

    if ! rollback_restore_overrides "$systemd_root" "$snapshot_dir"; then
        echo "KRITISCH: Dateiruecksicherung fehlgeschlagen." >&2
        echo "KRITISCH: Keine Dienst-Neustarts; manuelle Pruefung erforderlich." >&2
        return 1
    fi

    echo "Starte beide Dienste im Wiederherstellungsmodus."

    if ! rollback_restart_services \
        "autodocs-web.service" \
        "autodocs-ml.service" \
        "$release_root" \
        "$previous_release" \
        "$web_url" \
        "$ml_url" \
        --recovery; then
        echo "KRITISCH: Vorheriges Release nicht nachweislich gesund." >&2
        echo "KRITISCH: Manuelle Pruefung erforderlich." >&2
        return 1
    fi

    echo "OK: Beide Dienste auf vorherigem Release gesund."
}



# Ausschliesslich lesende Pruefung der verwalteten systemd-Overrides.
# Keine Neustarts, Dateiaenderungen oder automatische Entsperrung.
rollback_verify_managed_overrides() (
    [[ "$#" -eq 3 ]] || {
        echo "Abbruch: SYSTEMD-ROOT RELEASE-ROOT RELEASE-ID erwartet." >&2
        return 2
    }

    local systemd_root="$1"
    local release_root="$2"
    local release_id="$3"
    local service unit directory override entry
    local expected_dir_meta expected_file_meta
    local unit_meta dir_meta override_meta override_links
    local web_target ml_target segment
    local -a segments

    rollback_check_systemd_root "$systemd_root" || return $?

    [[ "$release_id" =~ ^[0-9a-f]{7}$ &&
       "$release_root" =~ ^/[A-Za-z0-9._/-]+$ &&
       "$release_root" != "/" &&
       "$release_root" != */ ]] || {
        echo "Abbruch: Ungueltiger Release-Pfad." >&2
        return 2
    }

    IFS='/' read -r -a segments <<< "${release_root#/}"

    for segment in "${segments[@]}"; do
        [[ -n "$segment" &&
           "$segment" != "." &&
           "$segment" != ".." ]] || {
            echo "Abbruch: Nicht kanonischer Release-Pfad." >&2
            return 2
        }
    done

    command -v cmp >/dev/null 2>&1 || return 2
    command -v stat >/dev/null 2>&1 || return 2

    [[ -d "$systemd_root" && ! -L "$systemd_root" ]] || {
        echo "Abbruch: Systemd-Wurzel fehlt oder ist ein Symlink." >&2
        return 1
    }

    expected_dir_meta="$(id -u):$(id -g):755"
    expected_file_meta="$(id -u):$(id -g):644"

    dir_meta="$(stat -c '%u:%g:%a' -- "$systemd_root")" ||
        return 1

    [[ "$dir_meta" == "$expected_dir_meta" ]] || {
        echo "Abbruch: Systemd-Wurzel hat ungueltige Metadaten." >&2
        return 1
    }

    web_target="$release_root/$release_id/autodocs-app"
    ml_target="$release_root/$release_id/ml-service"

    for service in autodocs-web.service autodocs-ml.service; do
        unit="$systemd_root/$service"
        directory="$systemd_root/$service.d"
        override="$directory/90-autodocs-managed.conf"

        if [[ ! -f "$unit" || -L "$unit" ||
              ! -d "$directory" || -L "$directory" ||
              ! -f "$override" || -L "$override" ]]; then
            echo "Abbruch: Fehlende oder unsichere systemd-Datei: $service" >&2
            return 1
        fi

        unit_meta="$(stat -c '%u:%g:%a' -- "$unit")" ||
            return 1
        dir_meta="$(stat -c '%u:%g:%a' -- "$directory")" ||
            return 1
        override_meta="$(stat -c '%u:%g:%a' -- "$override")" ||
            return 1
        override_links="$(stat -c '%h' -- "$override")" ||
            return 1

        if [[ "$unit_meta" != "$expected_file_meta" ||
              "$dir_meta" != "$expected_dir_meta" ||
              "$override_meta" != "$expected_file_meta" ||
              "$override_links" != "1" ]]; then
            echo "Abbruch: Unsichere systemd-Metadaten: $service" >&2
            return 1
        fi

        # Zusaetzliche Drop-ins koennten die Konfiguration
        # erneut ueberschreiben und werden daher abgelehnt.
        for entry in "$directory"/* "$directory"/.[!.]* "$directory"/..?*; do
            [[ -e "$entry" || -L "$entry" ]] || continue

            if [[ "$entry" != "$override" ]]; then
                echo "Abbruch: Zusaetzlicher systemd-Drop-in: $entry" >&2
                return 1
            fi
        done

        if [[ "$service" == "autodocs-web.service" ]]; then
            if ! cmp -s -- "$override" <(
                printf '[Service]\nWorkingDirectory=%s\n' "$web_target"
            ); then
                echo "Abbruch: Web-Override stimmt nicht mit Release ueberein." >&2
                return 1
            fi
        else
            if ! cmp -s -- "$override" <(
                printf '[Service]\nWorkingDirectory=%s\nExecStart=\n' "$ml_target"
                printf 'ExecStart=%s/.venv/bin/uvicorn app:app --host 127.0.0.1 --port 8500\n' "$ml_target"
            ); then
                echo "Abbruch: ML-Override stimmt nicht mit Release ueberein." >&2
                return 1
            fi
        fi
    done

    echo "OK: Beide verwalteten systemd-Overrides stimmen mit Release $release_id ueberein."
)


# Abschliessende, ausschliesslich lesende Pruefung.
# Vergleicht Festplatte, geladenen systemd-Zustand und gesunde Dienste.
# Keine automatische Entsperrung.
rollback_verify_complete_state() (
    [[ "$#" -eq 5 ]] || {
        echo "Abbruch: SYSTEMD-ROOT RELEASE-ROOT RELEASE-ID WEB-URL ML-URL erwartet." >&2
        return 2
    }

    local systemd_root="$1"
    local release_root="$2"
    local release_id="$3"
    local web_url="$4"
    local ml_url="$5"
    local service fragment dropins reload_needed expected_dropin
    local active_release

    [[ "$release_id" =~ ^[0-9a-f]{7}$ ]] || {
        echo "Abbruch: Ungueltige Release-ID." >&2
        return 2
    }

    for url in "$web_url" "$ml_url"; do
        [[ "$url" =~ ^https?://[^[:space:]]+$ ]] || {
            echo "Abbruch: Ungueltiger Health-Endpunkt." >&2
            return 2
        }
    done

    command -v systemctl >/dev/null 2>&1 || return 2
    command -v curl >/dev/null 2>&1 || return 2

    # Zuerst die tatsaechlichen Dateien pruefen.
    rollback_verify_managed_overrides \
        "$systemd_root" "$release_root" "$release_id" >/dev/null ||
        return 1

    # Beide Dienste muessen dasselbe erwartete Release verwenden.
    active_release="$(
        rollback_capture_active_release "$release_root"
    )" || return 1

    [[ "$active_release" == "$release_id" ]] || {
        echo "Abbruch: Aktives Release weicht vom Ziel ab." >&2
        return 1
    }

    # systemd muss genau die geprueften Unit-Dateien und
    # verwalteten Overrides geladen haben.
    for service in autodocs-ml.service autodocs-web.service; do
        expected_dropin="$systemd_root/$service.d/90-autodocs-managed.conf"

        fragment="$(systemctl show -P FragmentPath "$service")" ||
            return 1
        dropins="$(systemctl show -P DropInPaths "$service")" ||
            return 1
        reload_needed="$(systemctl show -P NeedDaemonReload "$service")" ||
            return 1

        if [[ "$fragment" != "$systemd_root/$service" ||
              "$dropins" != "$expected_dropin" ||
              "$reload_needed" != "no" ]]; then
            echo "Abbruch: Geladene systemd-Konfiguration ungueltig: $service" >&2
            return 1
        fi
    done

    # Health-Checks einschliesslich WorkingDirectory und ML-ExecStart.
    rollback_service_healthy \
        autodocs-ml.service \
        "$release_root/$release_id/ml-service" \
        "$ml_url" ml || {
        echo "Abbruch: ML-Dienst nicht nachweislich gesund." >&2
        return 1
    }

    rollback_service_healthy \
        autodocs-web.service \
        "$release_root/$release_id/autodocs-app" \
        "$web_url" web || {
        echo "Abbruch: Web-Dienst nicht nachweislich gesund." >&2
        return 1
    }

    # Nach den Health-Checks Ausgangsannahmen erneut pruefen.
    rollback_verify_managed_overrides \
        "$systemd_root" "$release_root" "$release_id" >/dev/null ||
        return 1

    active_release="$(
        rollback_capture_active_release "$release_root"
    )" || return 1

    [[ "$active_release" == "$release_id" ]] || {
        echo "Abbruch: Release hat sich waehrend der Pruefung geaendert." >&2
        return 1
    }

    # Auch nach den Health-Checks die geladenen Unit- und
    # Drop-in-Pfade erneut kontrollieren.
    for service in autodocs-ml.service autodocs-web.service; do
        expected_dropin="$systemd_root/$service.d/90-autodocs-managed.conf"

        fragment="$(systemctl show -P FragmentPath "$service")" ||
            return 1
        dropins="$(systemctl show -P DropInPaths "$service")" ||
            return 1
        reload_needed="$(systemctl show -P NeedDaemonReload "$service")" ||
            return 1

        if [[ "$fragment" != "$systemd_root/$service" ||
              "$dropins" != "$expected_dropin" ||
              "$reload_needed" != "no" ]]; then
            echo "Abbruch: Geladener systemd-Zustand hat sich geaendert: $service" >&2
            return 1
        fi
    done

    echo "OK: Dateien, geladene Units, Release und beide Dienste konsistent."
)

# Koordiniert den Rollback und die Fehlerwiederherstellung.
# Die Funktion rollback_apply_target_overrides ist absichtlich
# noch nicht implementiert. Ohne sie wird nichts gestartet.
rollback_run_transaction() (
    [[ "$#" -eq 8 ]] || {
        echo "Abbruch: Acht Rollback-Parameter erwartet." >&2
        return 2
    }

    local systemd_root="$1"
    local snapshot_dir="$2"
    local release_root="$3"
    local target_release="$4"
    local backup="$5"
    local backup_hash="$6"
    local web_url="$7"
    local ml_url="$8"
    local previous_release

    rollback_check_systemd_root "$systemd_root" || return $?

    [[ "$target_release" =~ ^[0-9a-f]{7}$ ]] || {
        echo "Abbruch: Ungueltige Ziel-Release-ID." >&2
        return 2
    }

    [[ "$backup_hash" =~ ^[0-9a-f]{64}$ ]] || {
        echo "Abbruch: Ungueltige Backup-Pruefsumme." >&2
        return 2
    }

    # Ohne ausdruecklich eingebundene Zielwiederherstellung darf
    # nicht einmal ein Snapshot erstellt werden.
    if ! declare -F rollback_apply_target_overrides >/dev/null; then
        echo "Abbruch: Zielwiederherstellung noch nicht implementiert." >&2
        return 2
    fi

    # Vor dem ersten schreibenden Arbeitsschritt die dauerhafte
    # Sperre setzen. Jeder Fehler fuehrt zum sicheren Abbruch.
    # Bis eine verifizierte Entsperrung implementiert ist,
    # bleibt die Markierung auch nach Erfolg bestehen.
    if ! rollback_emergency_arm >/dev/null; then
        echo "KRITISCH: Rollback-Notfallsperre nicht aktivierbar." >&2
        echo "Abbruch: Keine Snapshot- oder systemd-Aenderungen." >&2
        return 1
    fi

    echo "Rollback-Notfallsperre ist aktiv."

    previous_release="$(
        rollback_prepare_state \
            "$systemd_root" "$snapshot_dir" \
            "$release_root" "$target_release"
    )" || {
        echo "Abbruch: Rollback-Vorbereitung fehlgeschlagen." >&2
        return 1
    }

    echo "Ausgangs-Release: $previous_release"
    echo "Rollback-Ziel: $target_release"

    if rollback_apply_target_overrides \
        "$systemd_root" "$backup" "$backup_hash" \
        "$release_root" "$target_release"; then

        if rollback_restart_services \
            autodocs-web.service autodocs-ml.service \
            "$release_root" "$target_release" \
            "$web_url" "$ml_url"; then

            echo "OK: Rollback erfolgreich; beide Dienste gesund."
            return 0
        fi

        echo "FEHLER: Ziel-Release konnte nicht gesund gestartet werden." >&2
    else
        echo "FEHLER: Zielkonfiguration konnte nicht wiederhergestellt werden." >&2
    fi

    echo "Versuche Wiederherstellung des vorherigen Releases." >&2

    if rollback_recover_previous_state \
        "$systemd_root" "$snapshot_dir" \
        "$release_root" "$previous_release" \
        "$web_url" "$ml_url"; then

        echo "Rollback fehlgeschlagen; vorheriges Release wieder gesund." >&2
    else
        echo "KRITISCH: Vorheriges Release nicht nachweislich wiederhergestellt!" >&2
        echo "KRITISCH: Manuelle Pruefung erforderlich." >&2
    fi

    # Ein fehlgeschlagener Rollback bleibt ein Fehler,
    # selbst wenn die Wiederherstellung erfolgreich war.
    return 1
)

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
    echo "Abbruch: Controller noch nicht zur Ausfuehrung freigegeben." >&2
    exit 2
fi
