#!/usr/bin/env bash
set -Eeuo pipefail

source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
load_config read-only

web_base="${PROD_WEB_URL%/}"

remote_script=$(cat <<REMOTE
set -Eeuo pipefail

web_base=$(printf '%q' "$web_base")
ml_url=$(printf '%q' "$PROD_ML_HEALTH_URL")
database=$(printf '%q' "$PROD_DATABASE")
web_service=$(printf '%q' "$PROD_WEB_SERVICE")
ml_service=$(printf '%q' "$PROD_ML_SERVICE")

echo "=== Öffentliche Endpunkte ==="

for path in / /login /api/openapi.json; do
    status=\$(curl -sS --connect-timeout 3 --max-time 15 \
        -o /dev/null -w "%{http_code}" "\$web_base\$path")

    echo "\$path: HTTP \$status"
    [[ "\$status" == 200 ]] || exit 1
done

echo "=== Zugriffsschutz ohne Anmeldung ==="

for path in \
    /api/admin/ldap \
    /api/terminal-sessions \
    /api/terminal-session-jobs
do
    status=\$(curl -sS --connect-timeout 3 --max-time 15 \
        -o /dev/null -w "%{http_code}" "\$web_base\$path")

    echo "\$path: HTTP \$status"

    case "\$status" in
        401|403) ;;
        *) echo "FEHLER: Unerwarteter HTTP-Status" >&2; exit 1 ;;
    esac
done

echo "=== PR-13-Datenbanktabellen ==="

missing=\$(runuser -u postgres -- psql \
    -X -v ON_ERROR_STOP=1 -At -d "\$database" \
    -c "
SELECT COUNT(*)
FROM (
    VALUES
      ('public.annotation_layers'),
      ('public.annotations'),
      ('public.annotation_revisions'),
      ('public.ldap_settings')
) AS expected(table_name)
WHERE to_regclass(expected.table_name) IS NULL;
")

[[ "\$missing" == 0 ]] || {
    echo "FEHLER: \$missing PR-13-Tabellen fehlen." >&2
    exit 1
}

echo "Vier PR-13-Tabellen: OK"

echo "=== PR-13-Migrationen ==="

migrations=\$(runuser -u postgres -- psql \
    -X -v ON_ERROR_STOP=1 -At -d "\$database" \
    -c "
SELECT COUNT(*)
FROM public.schema_migrations
WHERE filename IN ('010_annotations.sql', '011_ldap.sql')
  AND execution_method = 'executed';
")

[[ "\$migrations" == 2 ]] || {
    echo "FEHLER: PR-13-Migrationen nicht vollständig registriert." >&2
    exit 1
}

echo "Migrationen 010 und 011: OK"

echo "=== ML-Gesundheit ==="
curl -fsS --connect-timeout 3 --max-time 15 \
    -o /dev/null -w "ML: HTTP %{http_code}\n" "\$ml_url"

echo "=== Gemeinsames aktives Release ==="

web_dir=\$(systemctl show -P WorkingDirectory "\$web_service")
ml_dir=\$(systemctl show -P WorkingDirectory "\$ml_service")

[[ "\$web_dir" == */autodocs-app ]] || exit 1
[[ "\$ml_dir" == */ml-service ]] || exit 1

[[ "\${web_dir%/autodocs-app}" == "\${ml_dir%/ml-service}" ]] || {
    echo "FEHLER: Web und ML verwenden unterschiedliche Releases." >&2
    exit 1
}

echo "OK: Smoke-Test erfolgreich."
REMOTE
)

bash -n <<< "$remote_script"
ssh_prod "sudo bash -c $(printf '%q' "$remote_script")"
