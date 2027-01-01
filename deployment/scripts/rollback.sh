#!/usr/bin/env bash
set -Eeuo pipefail

source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"
source "$(dirname -- "${BASH_SOURCE[0]}")/rollback-lock.sh"

mode="${1:---plan}"

case "$mode" in
    --plan)
        ;;
    --execute)
        die "Rollback-Ausfuehrung noch nicht implementiert und nicht freigegeben."
        ;;
    *)
        die "Verwendung: rollback.sh [--plan]"
        ;;
esac

load_config

[[ "$PROD_RELEASE_DIR" =~ ^/[a-zA-Z0-9._/-]+$ ]] ||
    die "Ungueltiger Release-Pfad."

for service in "$PROD_WEB_SERVICE" "$PROD_ML_SERVICE"; do
    [[ "$service" =~ ^[a-zA-Z0-9_.@-]+\.service$ ]] ||
        die "Ungueltiger Dienstname."
done

short="${AUTODOCS_RELEASE:0:7}"
backup="$PROD_RELEASE_DIR/.rollback-backups/pre-$short/systemd-overrides.tar.gz"
local_backup="$AUTODOCS_STATE_DIR/backups/systemd-overrides.tar.gz"
local_restorer="$DEPLOY_DIR/scripts/restore-systemd-files.py"
remote_restorer="$PROD_RELEASE_DIR/$short/deployment/scripts/restore-systemd-files.py"

[[ -f "$local_restorer" && ! -L "$local_restorer" ]] ||
    die "Lokales Wiederherstellungsskript fehlt oder ist ein Symlink."

require_command git
require_command sha256sum

[[ "$(git -C "$REPO_ROOT" rev-parse HEAD)" == "$AUTODOCS_RELEASE" ]] ||
    die "Git HEAD stimmt nicht mit dem Release-Commit ueberein."

restorer_git_path="deployment/scripts/restore-systemd-files.py"

git -C "$REPO_ROOT" cat-file -e     "$AUTODOCS_RELEASE:$restorer_git_path" 2>/dev/null ||
    die "Wiederherstellungsskript fehlt im Release-Commit."

restorer_hash="$(
    git -C "$REPO_ROOT" show         "$AUTODOCS_RELEASE:$restorer_git_path" | sha256sum
)"
restorer_hash="${restorer_hash%% *}"

local_restorer_hash="$(sha256sum "$local_restorer")"
local_restorer_hash="${local_restorer_hash%% *}"

[[ "$local_restorer_hash" == "$restorer_hash" ]] ||
    die "Lokales Wiederherstellungsskript weicht vom Release-Commit ab."

[[ -f "$local_backup" && ! -L "$local_backup" ]] ||
    die "Lokales systemd-Backup fehlt oder ist ein Symlink."

require_command sha256sum
expected_hash="$(sha256sum "$local_backup")"
expected_hash="${expected_hash%% *}"

[[ "$expected_hash" =~ ^[0-9a-f]{64}$ ]] ||
    die "Ungueltige Backup-Pruefsumme."

remote_script=$(cat <<REMOTE
set -Eeuo pipefail

backup=$(printf '%q' "$backup")
expected_hash=$(printf '%q' "$expected_hash")
web_service=$(printf '%q' "$PROD_WEB_SERVICE")
ml_service=$(printf '%q' "$PROD_ML_SERVICE")
release_root=$(printf '%q' "$PROD_RELEASE_DIR")
restorer=$(printf '%q' "$remote_restorer")
expected_restorer_hash=$(printf '%q' "$restorer_hash")

[[ -f "\$backup" && ! -L "\$backup" ]] || {
    echo "FEHLER: systemd-Backup fehlt oder ist ein Symlink." >&2
    exit 1
}

actual_hash=\$(sha256sum "\$backup")
actual_hash="\${actual_hash%% *}"

[[ "\$actual_hash" == "\$expected_hash" ]] || {
    echo "FEHLER: PROD-Backup stimmt nicht mit DEV-Backup ueberein." >&2
    exit 1
}

[[ -f "\$restorer" && ! -L "\$restorer" ]] || {
    echo "FEHLER: Wiederherstellungsskript fehlt im bereitgestellten Release." >&2
    exit 1
}

actual_restorer_hash=\$(sha256sum "\$restorer")
actual_restorer_hash="\${actual_restorer_hash%% *}"

[[ "\$actual_restorer_hash" == "\$expected_restorer_hash" ]] || {
    echo "FEHLER: Wiederherstellungsskript weicht vom DEV-Stand ab." >&2
    exit 1
}

python3 -c '
import sys
import tarfile

archive, web, ml = sys.argv[1:]
units = {web, ml}
directories = {web + ".d", ml + ".d"}
seen = set()
total_size = 0

with tarfile.open(archive, "r:gz") as tar:
    for member in tar:
        name = member.name.rstrip("/")
        parts = name.split("/")

        if (name in seen or name.startswith("/")
                or any(part in ("", ".", "..") for part in parts)):
            raise SystemExit("FEHLER: Unsicherer Archivpfad: " + name)

        seen.add(name)

        if name in units:
            valid = member.isfile()
        elif name in directories:
            valid = member.isdir()
        elif len(parts) == 2 and parts[0] in directories:
            valid = member.isfile() and parts[1].endswith(".conf")
        else:
            valid = False

        if not valid:
            raise SystemExit("FEHLER: Unerwarteter Archiveintrag: " + name)

        expected_mode = 0o755 if member.isdir() else 0o644

        if member.uid != 0 or member.gid != 0:
            raise SystemExit("FEHLER: Archivdatei gehoert nicht root:root: " + name)

        if member.mode & 0o7777 != expected_mode:
            raise SystemExit("FEHLER: Unsichere Dateirechte im Archiv: " + name)

        if member.isfile():
            if member.size > 1024 * 1024:
                raise SystemExit("FEHLER: Archivdatei zu gross: " + name)

            total_size += member.size
            if total_size > 16 * 1024 * 1024:
                raise SystemExit("FEHLER: Systemd-Archiv zu gross.")

            stream = tar.extractfile(member)
            if stream is None or len(stream.read()) != member.size:
                raise SystemExit("FEHLER: Archivdatei nicht lesbar: " + name)

    if not units.issubset(seen) or not directories.issubset(seen):
        raise SystemExit("FEHLER: Dienstdateien oder Verzeichnisse fehlen.")
' "\$backup" "\$web_service" "\$ml_service" || {
    echo "FEHLER: systemd-Backup hat die Sicherheitspruefung nicht bestanden." >&2
    exit 1
}


# Effektive Arbeitsverzeichnisse aus Unit und sortierten Overrides ermitteln.
python3 -c '
import re
import sys
import tarfile

archive, web, ml, root = sys.argv[1:]

with tarfile.open(archive, "r:gz") as tar:
    members = {member.name.rstrip("/"): member for member in tar}

    def working_directory(service):
        names = [service] + sorted(
            name for name in members
            if name.startswith(service + ".d/")
            and name.endswith(".conf")
        )
        working = None
        starts = []

        for name in names:
            member = members[name]
            if not member.isfile():
                continue
            stream = tar.extractfile(member)
            if stream is None:
                raise SystemExit("FEHLER: Unit-Datei nicht lesbar.")
            section = None

            for line in stream.read().decode("utf-8").splitlines():
                line = line.strip()
                if line.startswith("[") and line.endswith("]"):
                    section = line
                elif section == "[Service]" and line.startswith("WorkingDirectory="):
                    working = line.split("=", 1)[1].strip()
                elif section == "[Service]" and line.startswith("ExecStart="):
                    command = line.split("=", 1)[1].strip()
                    if command:
                        starts.append(command)
                    else:
                        starts.clear()

        if not working:
            raise SystemExit("FEHLER: WorkingDirectory fehlt fuer " + service)

        return working, starts

    web_dir, _ = working_directory(web)
    ml_dir, ml_commands = working_directory(ml)

    pattern = re.escape(root.rstrip("/")) + r"/([0-9a-f]{7})"

    web_match = re.fullmatch(pattern + r"/autodocs-app", web_dir)
    ml_match = re.fullmatch(pattern + r"/ml-service", ml_dir)

    if not web_match or not ml_match:
        raise SystemExit("FEHLER: Backup enthaelt ungueltige Release-Pfade.")

    if web_match.group(1) != ml_match.group(1):
        raise SystemExit("FEHLER: Backup enthaelt unterschiedliche Web- und ML-Releases.")

    expected_ml_command = (
        ml_dir + "/.venv/bin/uvicorn app:app --host 127.0.0.1 --port 8500"
    )
    if ml_commands != [expected_ml_command]:
        raise SystemExit("FEHLER: ML-Startprogramm passt nicht zum gesicherten Release.")

    print("Gesichertes gemeinsames Release:", web_match.group(1))
    print("Web-Verzeichnis:", web_dir)
    print("ML-Verzeichnis:", ml_dir)
' "\$backup" "\$web_service" "\$ml_service" "\$release_root" || exit 1

# Geplante Dateiaenderungen ausschliesslich anzeigen.
python3 -c '
from pathlib import Path
import sys
import tarfile

archive_path, web, ml = sys.argv[1:]
systemd_root = Path("/etc/systemd/system")

with tarfile.open(archive_path, "r:gz") as archive:
    saved = {
        member.name.rstrip("/")
        for member in archive
        if member.isfile()
    }

current = set()

for service in (web, ml):
    unit = systemd_root / service

    if not unit.is_file() or unit.is_symlink():
        raise SystemExit("FEHLER: Aktuelle Unit-Datei fehlt oder ist ein Symlink: " + service)

    current.add(service)

    override_dir = systemd_root / (service + ".d")

    if override_dir.is_symlink():
        raise SystemExit("FEHLER: Override-Verzeichnis ist ein Symlink.")

    if override_dir.exists():
        if not override_dir.is_dir():
            raise SystemExit("FEHLER: Override-Pfad ist kein Verzeichnis.")

        for item in override_dir.iterdir():
            if item.is_symlink() or not item.is_file() or item.suffix != ".conf":
                raise SystemExit("FEHLER: Unerwarteter Override-Eintrag: " + str(item))

            current.add(service + ".d/" + item.name)

# Nur die eigenen verwalteten Overrides duerfen seit dem Backup
# geaendert worden sein. Alle anderen Dateien muessen unveraendert sein.
allowed_changes = {
    web + ".d/90-autodocs-managed.conf",
    ml + ".d/90-autodocs-managed.conf",
}

with tarfile.open(archive_path, "r:gz") as archive:
    for name in sorted(saved - allowed_changes):
        current_file = systemd_root / name

        if not current_file.is_file() or current_file.is_symlink():
            raise SystemExit(
                "FEHLER: Gesicherte systemd-Datei fehlt: " + name
            )

        member = archive.getmember(name)
        stream = archive.extractfile(member)

        if stream is None or current_file.read_bytes() != stream.read():
            raise SystemExit(
                "FEHLER: systemd-Datei wurde seit dem Backup veraendert: "
                + name
            )

print("Dateien aus Backup wiederherstellen:")
for name in sorted(saved):
    print("  RESTORE", name)

print("Zusatzdateien beim Rollback entfernen:")
extra = sorted(current - saved)

allowed_removals = {
    web + ".d/90-autodocs-managed.conf",
    ml + ".d/90-autodocs-managed.conf",
}

unexpected = sorted(set(extra) - allowed_removals)
if unexpected:
    raise SystemExit(
        "FEHLER: Zusaetzliche, nicht verwaltete systemd-Dateien: "
        + ", ".join(unexpected)
    )

if not extra:
    print("  Keine")
else:
    for name in extra:
        print("  REMOVE ", name)

print("PLANMODUS: Dateivergleich ohne Aenderungen abgeschlossen.")
' "\$backup" "\$web_service" "\$ml_service" || exit 1

echo "Rollback-Plan fuer Release $short"
echo
echo "Gesichertes systemd-Archiv:"
sha256sum "\$backup"

echo
echo "Aktuelle Dienste:"
for service in "\$web_service" "\$ml_service"; do
    printf '%s: ' "\$service"
    systemctl show -P WorkingDirectory "\$service"
    systemctl is-active "\$service"
done

echo
echo "Gesicherte systemd-Dateien:"


tar -tzf "\$backup"

echo
echo "PLANMODUS: Keine Aenderungen vorgenommen."
REMOTE
)

bash -n <<< "$remote_script" ||
    die "Rollback-Plan hat einen Syntaxfehler."

info "Pruefe Rollback-Voraussetzungen fuer Release $short."
rollback_with_locks ssh_prod "sudo bash -c $(printf '%q' "$remote_script")"
