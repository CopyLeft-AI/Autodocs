#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

database="${1:?Datenbankname fehlt}"
directory="${2:?Migrationsverzeichnis fehlt}"
baseline="${3:?Baseline-Manifest fehlt}"

[[ "$database" =~ ^[a-zA-Z_][a-zA-Z0-9_]*$ ]] || exit 1

# Prozessweite Sperre auf PROD; bleibt ueber alle psql-Aufrufe erhalten.
[[ "$EUID" -eq 0 ]] || {
    echo "FEHLER: Migrations-Runner muss als root ausgefuehrt werden." >&2
    exit 1
}

exec 9>/home/autodocs-releases/.schema-migrations.lock
flock -n 9 || {
    echo "FEHLER: Eine andere Migration laeuft bereits." >&2
    exit 1
}
[[ -d "$directory" && -f "$baseline" ]] || exit 1

cd "$directory"
sha256sum --check --status "$baseline" || {
    echo "FEHLER: Baseline-Pruefsummen stimmen nicht." >&2
    exit 1
}

psql_db() {
    runuser -u postgres -- psql \
        -X -v ON_ERROR_STOP=1 -At \
        -d "$database" "$@"
}

table_exists="$(psql_db -c \
    "SELECT to_regclass('public.schema_migrations') IS NOT NULL")"

[[ "$table_exists" == "t" ]] || {
    echo "FEHLER: schema_migrations fehlt. Baseline zuerst registrieren." >&2
    exit 1
}

declare -A recorded
declare -A expected_baseline
declare -A available

registered_rows="$(psql_db -F $'\t' -c \
    "SELECT filename, sha256 FROM public.schema_migrations ORDER BY filename")" || {
    echo "FEHLER: Registrierte Migrationen konnten nicht gelesen werden." >&2
    exit 1
}

while IFS=$'\t' read -r filename checksum; do
    [[ -n "$filename" ]] || continue
    recorded["$filename"]="$checksum"
done <<< "$registered_rows"

while read -r checksum filename; do
    [[ "$filename" =~ ^[0-9]{3}_[a-zA-Z0-9_-]+\.sql$ ]] || exit 1
    [[ "$checksum" =~ ^[0-9a-f]{64}$ ]] || exit 1
    expected_baseline["$filename"]="$checksum"
done < "$baseline"

for filename in "${!expected_baseline[@]}"; do
    [[ "${recorded[$filename]:-}" == "${expected_baseline[$filename]}" ]] || {
        echo "FEHLER: Baseline nicht oder abweichend registriert: $filename" >&2
        exit 1
    }
done

migration_list="$(
    find . -maxdepth 1 -type f \
        -name '[0-9][0-9][0-9]_*.sql' \
        -printf '%f\n' | LC_ALL=C sort
)" || {
    echo "FEHLER: Migrationsdateien konnten nicht aufgelistet werden." >&2
    exit 1
}

migrations=()
if [[ -n "$migration_list" ]]; then
    mapfile -t migrations <<< "$migration_list"
fi

expected_number=1

for filename in "${migrations[@]}"; do
    [[ "$filename" =~ ^([0-9]{3})_[a-zA-Z0-9_-]+\.sql$ ]] || exit 1

    number=$((10#${BASH_REMATCH[1]}))

    (( number == expected_number )) || {
        echo "FEHLER: Luecke oder doppelte Migrationsnummer: $filename" >&2
        exit 1
    }

    expected_number=$((expected_number + 1))
    available["$filename"]=1
done

for filename in "${!recorded[@]}"; do
    [[ -n "${available[$filename]:-}" ]] || {
        echo "FEHLER: Registrierte Migration fehlt: $filename" >&2
        exit 1
    }
done

# Phase 1: Alle Dateien pruefen, bevor irgendeine Migration ausgefuehrt wird.
declare -A verified_hashes

for filename in "${migrations[@]}"; do
    checksum="$(sha256sum "$filename" | cut -d ' ' -f 1)"
    [[ "$checksum" =~ ^[0-9a-f]{64}$ ]] || {
        echo "FEHLER: Ungueltige SHA-256-Pruefsumme: $filename" >&2
        exit 1
    }

    verified_hashes["$filename"]="$checksum"

    if [[ -n "${recorded[$filename]:-}" ]]; then
        [[ "${recorded[$filename]}" == "$checksum" ]] || {
            echo "FEHLER: Migration wurde nachtraeglich veraendert: $filename" >&2
            exit 1
        }
    fi
done

echo "Alle Migrationsdateien und Pruefsummen validiert."

# Phase 2: Ausschliesslich bisher nicht registrierte Migrationen ausfuehren.
for filename in "${migrations[@]}"; do
    checksum="${verified_hashes[$filename]}"

    if [[ -n "${recorded[$filename]:-}" ]]; then
        echo "Bereits angewendet: $filename"
        continue
    fi

    echo "Wende Migration an: $filename"

    runuser -u postgres -- psql \
        -X -v ON_ERROR_STOP=1 --single-transaction \
        -d "$database" \
        -c "SET ROLE autodocs" \
        -f "$filename" \
        -c "INSERT INTO public.schema_migrations (filename, sha256, execution_method) VALUES ('$filename', '$checksum', 'executed')"

    recorded["$filename"]="$checksum"
done

echo "Alle Datenbankmigrationen erfolgreich geprueft."
