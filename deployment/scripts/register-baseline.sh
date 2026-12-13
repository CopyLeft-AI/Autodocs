#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

database="${1:?Datenbankname fehlt}"
directory="${2:?Migrationsverzeichnis fehlt}"
baseline="${3:?Baseline-Manifest fehlt}"
verification="${4:?Schema-Pruefdatei fehlt}"
tracking_schema="${5:?Migrationsschema-Datei fehlt}"

[[ "${AUTODOCS_BASELINE_APPROVED:-}" == "YES" ]] || {
    echo "FEHLER: Baseline-Registrierung nicht freigegeben." >&2
    exit 1
}

[[ "$EUID" -eq 0 ]] || {
    echo "FEHLER: Ausfuehrung als root erforderlich." >&2
    exit 1
}

[[ "$database" =~ ^[a-zA-Z_][a-zA-Z0-9_]*$ ]] || exit 1

for path in "$directory" "$baseline" "$verification" "$tracking_schema"; do
    [[ -e "$path" && ! -L "$path" ]] || {
        echo "FEHLER: Datei oder Verzeichnis fehlt oder ist ein Symlink: $path" >&2
        exit 1
    }
done

exec 9>/home/autodocs-releases/.schema-migrations.lock
flock -n 9 || {
    echo "FEHLER: Eine andere Migration laeuft bereits." >&2
    exit 1
}

cd "$directory"

expected_files=(
    001_init.sql
    002_sessions.sql
    003_terminal_sessions.sql
    004_processing_jobs.sql
    005_job_controls.sql
    006_user_settings.sql
)

manifest_files=()
while read -r checksum filename extra; do
    if [[ ! "$checksum" =~ ^[0-9a-f]{64}$ ||
          ! "$filename" =~ ^[0-9]{3}_[a-zA-Z0-9_-]+\.sql$ ||
          -n "${extra:-}" ]]; then
        echo "FEHLER: Ungueltige Zeile im Baseline-Manifest." >&2
        exit 1
    fi
    manifest_files+=("$filename")
done < "$baseline"
if (( ${#manifest_files[@]} != ${#expected_files[@]} )); then
    echo "FEHLER: Baseline muss genau sechs Migrationen enthalten." >&2
    exit 1
fi

for i in "${!expected_files[@]}"; do
    if [[ "${manifest_files[$i]}" != "${expected_files[$i]}" ]]; then
        echo "FEHLER: Unerwartete Baseline-Migration: ${manifest_files[$i]}" >&2
        exit 1
    fi
done

sha256sum --check --status "$baseline" || {
    echo "FEHLER: Baseline-Pruefsummen stimmen nicht." >&2
    exit 1
}

sql="$(mktemp)"
trap 'rm -f -- "$sql"' EXIT

{
    printf '%s\n' 'DO $$ BEGIN'
    printf '%s\n' \
        "IF to_regclass('public.schema_migrations') IS NOT NULL THEN" \
        "RAISE EXCEPTION 'Migrationstabelle existiert bereits; Baseline-Registrierung abgebrochen';" \
        "END IF;" \
        'END $$;'
} > "$sql"

# Migrationstabelle erst nach der Existenzpruefung anlegen.
cat -- "$tracking_schema" >> "$sql"

while read -r checksum filename; do
    [[ "$checksum" =~ ^[0-9a-f]{64}$ ]] || exit 1
    [[ "$filename" =~ ^[0-9]{3}_[a-zA-Z0-9_-]+\.sql$ ]] || exit 1

    printf "INSERT INTO public.schema_migrations (filename, sha256, execution_method) VALUES ('%s', '%s', 'baseline');\n" \
        "$filename" "$checksum" >> "$sql"
done < "$baseline"

combined="$(mktemp)"
trap 'rm -f -- "$sql" "$combined"' EXIT
cat -- "$verification" "$sql" > "$combined"
mv -- "$combined" "$sql"

echo "Pruefe PROD-Schema und registriere bestehende Migrationen."

runuser -u postgres -- psql \
    -X -v ON_ERROR_STOP=1 --single-transaction \
    -d "$database" \
    -c "SET ROLE autodocs" \
    -f - < "$sql"

echo "Baseline-Registrierung abgeschlossen."
