#!/usr/bin/env python3
"""Restore validated AutoDocs systemd files after explicit authorization."""

import os
from pathlib import Path
import re
import stat
import sys
import tarfile
import tempfile

if len(sys.argv) != 8 or sys.argv[7] != "--apply":
    raise SystemExit(
        "Abbruch: Verwendung ARCHIV WEB-SERVICE ML-SERVICE SHA256 RELEASE-ROOT ZIEL-RELEASE --apply"
    )

archive_path, web, ml, expected_hash, release_root, target_release = sys.argv[1:7]
root = Path("/etc/systemd/system")

if os.geteuid() != 0:
    raise SystemExit("Abbruch: Ausfuehrung als root erforderlich.")

if os.environ.get("AUTODOCS_ROLLBACK_APPROVED") != "YES":
    raise SystemExit("Abbruch: Rollback nicht ausdruecklich freigegeben.")

if (web, ml) != ("autodocs-web.service", "autodocs-ml.service"):
    raise SystemExit("Abbruch: Unerwartete systemd-Dienste.")

if not re.fullmatch(r"[0-9a-f]{64}", expected_hash):
    raise SystemExit("Abbruch: Ungueltige Backup-Pruefsumme.")

if not re.fullmatch(r"[0-9a-f]{7}", target_release):
    raise SystemExit("Abbruch: Ungueltige Ziel-Release-ID.")

if (
    not re.fullmatch(r"/[A-Za-z0-9._/-]+", release_root)
    or release_root == "/"
    or release_root.endswith("/")
    or any(
        part in ("", ".", "..")
        for part in release_root[1:].split("/")
    )
):
    raise SystemExit("Abbruch: Ungueltiges Release-Wurzelverzeichnis.")

archive_file = Path(archive_path)
if not archive_file.is_file() or archive_file.is_symlink():
    raise SystemExit("Abbruch: Backup fehlt oder ist ein Symlink.")

if not root.is_dir() or root.is_symlink():
    raise SystemExit("Abbruch: systemd-Verzeichnis ungueltig.")

import hashlib

digest = hashlib.sha256()
with archive_file.open("rb") as stream:
    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
        digest.update(chunk)

if digest.hexdigest() != expected_hash:
    raise SystemExit("Abbruch: Backup-Pruefsumme stimmt nicht.")

services = {web, ml}
allowed_changes = {s + ".d/90-autodocs-managed.conf" for s in services}
required_directories = {s + ".d" for s in services}
saved = {}
seen = set()
total_size = 0

with tarfile.open(archive_path, "r:gz") as archive:
    for member in archive:
        name = member.name.rstrip("/")
        parts = name.split("/")

        if (name in seen or name.startswith("/")
                or any(p in ("", ".", "..") for p in parts)):
            raise SystemExit("Abbruch: Unsicherer Archivpfad.")

        seen.add(name)
        expected_mode = 0o755 if member.isdir() else 0o644

        if member.uid != 0 or member.gid != 0:
            raise SystemExit("Abbruch: Backup-Eigentuemer ungueltig.")

        if member.mode & 0o7777 != expected_mode:
            raise SystemExit("Abbruch: Backup-Dateirechte ungueltig.")

        if member.isdir() and name in {s + ".d" for s in services}:
            continue

        valid = (
            member.isfile()
            and (
                name in services
                or (
                    len(parts) == 2
                    and parts[0] in {s + ".d" for s in services}
                    and parts[1].endswith(".conf")
                )
            )
        )

        if not valid:
            raise SystemExit("Abbruch: Unerwarteter Archiveintrag: " + name)

        stream = archive.extractfile(member)
        if stream is None:
            raise SystemExit("Abbruch: Archivdatei nicht lesbar.")

        if member.size > 1024 * 1024:
            raise SystemExit("Abbruch: Archivdatei zu gross: " + name)

        total_size += member.size
        if total_size > 16 * 1024 * 1024:
            raise SystemExit("Abbruch: Systemd-Archiv zu gross.")

        saved_mode = member.mode & 0o777
        if saved_mode not in (0o600, 0o640, 0o644):
            raise SystemExit("Abbruch: Unsichere Dateirechte im Backup: " + name)

        saved[name] = (stream.read(), saved_mode)

if not services.issubset(saved):
    raise SystemExit("Abbruch: Dienstdateien fehlen im Backup.")

if not required_directories.issubset(seen):
    raise SystemExit("Abbruch: Override-Verzeichnisse fehlen im Backup.")

# Die Wiederherstellungsroutine prueft das Rollback-Ziel unabhaengig
# vom vorgeschalteten Planmodus.
def effective_service(service):
    names = [service] + sorted(
        name for name in saved
        if name.startswith(service + ".d/") and name.endswith(".conf")
    )
    working = None
    commands = []

    for name in names:
        try:
            lines = saved[name][0].decode("utf-8").splitlines()
        except UnicodeDecodeError:
            raise SystemExit("Abbruch: Ungueltige systemd-Konfiguration.")

        section = None
        for raw in lines:
            line = raw.strip()
            if not line or line.startswith(("#", ";")):
                continue
            if line.startswith("[") and line.endswith("]"):
                section = line
                continue
            if section != "[Service]" or "=" not in line:
                continue

            key, value = line.split("=", 1)
            if key == "WorkingDirectory":
                working = value.strip()
            elif key == "ExecStart":
                command = value.strip()
                if command:
                    commands.append(command)
                else:
                    commands.clear()

    return working, commands


web_directory, web_commands = effective_service(web)
ml_directory, ml_commands = effective_service(ml)

expected_web = re.fullmatch(
    re.escape(release_root) + r"/([0-9a-f]{7})/autodocs-app",
    web_directory or "",
)

if expected_web is None:
    raise SystemExit("Abbruch: Ungueltiger Web-Release-Pfad im Backup.")

if expected_web.group(1) != target_release:
    raise SystemExit(
        "Abbruch: Backup-Release stimmt nicht mit dem angeforderten Ziel ueberein."
    )

expected_ml_directory = (
    release_root + "/" + expected_web.group(1) + "/ml-service"
)

if ml_directory != expected_ml_directory:
    raise SystemExit("Abbruch: Web und ML haben unterschiedliche Rollback-Ziele.")

expected_ml_command = (
    ml_directory
    + "/.venv/bin/uvicorn app:app --host 127.0.0.1 --port 8500"
)

if ml_commands != [expected_ml_command]:
    raise SystemExit("Abbruch: ML-ExecStart passt nicht zum Rollback-Ziel.")

if len(web_commands) != 1:
    raise SystemExit("Abbruch: Web-ExecStart ist nicht eindeutig.")

# Vor jeder systemd-Aenderung sicherstellen, dass das gesicherte
# Release noch vollstaendig und startbereit vorhanden ist.
release_base = Path(release_root)
release_dir = release_base / expected_web.group(1)
web_target = release_dir / "autodocs-app"
ml_target = release_dir / "ml-service"

required_directories_on_disk = (
    release_base,
    release_dir,
    web_target,
    ml_target,
    web_target / ".next",
    ml_target / ".venv",
    ml_target / ".venv/bin",
)

for directory in required_directories_on_disk:
    if directory.is_symlink() or not directory.is_dir():
        raise SystemExit(
            "Abbruch: Rollback-Verzeichnis fehlt oder ist ein Symlink: "
            + str(directory)
        )

required_files_on_disk = (
    release_dir / ".autodocs-source.sha256",
    web_target / ".next/BUILD_ID",
    ml_target / ".venv/bin/uvicorn",
)

for file_path in required_files_on_disk:
    if file_path.is_symlink() or not file_path.is_file():
        raise SystemExit(
            "Abbruch: Rollback-Artefakt fehlt oder ist ein Symlink: "
            + str(file_path)
        )

if not os.access(ml_target / ".venv/bin/uvicorn", os.X_OK):
    raise SystemExit("Abbruch: ML-Startprogramm ist nicht ausfuehrbar.")

current = {}

def require_root_metadata(path, directory=False):
    metadata = path.stat()
    expected_mode = 0o755 if directory else 0o644

    if metadata.st_uid != 0 or metadata.st_gid != 0:
        raise SystemExit(
            "Abbruch: systemd-Pfad gehoert nicht root:root: " + str(path)
        )

    if stat.S_IMODE(metadata.st_mode) != expected_mode:
        raise SystemExit(
            "Abbruch: Unerwartete systemd-Dateirechte: " + str(path)
        )

for service in services:
    unit = root / service
    if unit.is_symlink() or not unit.is_file():
        raise SystemExit("Abbruch: Unit fehlt oder ist ein Symlink.")
    require_root_metadata(unit)
    current[service] = unit.read_bytes()

    directory = root / (service + ".d")
    if directory.is_symlink():
        raise SystemExit("Abbruch: Override-Verzeichnis ist ein Symlink.")

    if directory.exists():
        if not directory.is_dir():
            raise SystemExit("Abbruch: Override-Verzeichnis ungueltig.")

        require_root_metadata(directory, directory=True)

        for item in directory.iterdir():
            if item.is_symlink() or not item.is_file() or item.suffix != ".conf":
                raise SystemExit("Abbruch: Unerwartete Override-Datei.")

            require_root_metadata(item)
            current[service + ".d/" + item.name] = item.read_bytes()

extra = set(current) - set(saved)

if extra - allowed_changes:
    raise SystemExit("Abbruch: Nicht verwaltete Zusatzdateien vorhanden.")

for name in set(saved) - allowed_changes:
    if name not in current or current[name] != saved[name][0]:
        raise SystemExit("Abbruch: Nicht verwaltete Konfiguration geaendert.")

# Aktuellen Zustand sichern, bevor irgendeine Datei geaendert wird.
previous = {
    name: (
        current[name],
        stat.S_IMODE((root / name).stat().st_mode),
    ) if name in current else None
    for name in set(saved) | extra
}
changed = []

def write_atomically(name, content, mode=0o644):
    destination = root / name
    destination.parent.mkdir(mode=0o755, exist_ok=True)

    fd, temporary = tempfile.mkstemp(
        prefix=".restore-", dir=destination.parent
    )
    try:
        with os.fdopen(fd, "wb") as output:
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
        os.chown(temporary, 0, 0)
        os.chmod(temporary, mode)
        os.replace(temporary, destination)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)

try:
    for name, (content, saved_mode) in saved.items():
        if name in allowed_changes:
            changed.append(name)
            write_atomically(name, content, saved_mode)

    for name in extra:
        changed.append(name)
        (root / name).unlink()
except Exception as apply_error:
    # Alle betroffenen Dateien zuruecksichern, selbst wenn ein
    # einzelner Ruecksicherungsversuch scheitert.
    undo_failures = []

    for name in reversed(changed):
        try:
            original = previous[name]
            if original is None:
                (root / name).unlink(missing_ok=True)
            else:
                original_content, original_mode = original
                write_atomically(name, original_content, original_mode)
        except Exception as undo_error:
            undo_failures.append(
                f"{name}: Ruecksicherung: {undo_error}"
            )

    # Nicht allein dem Rueckgabewert vertrauen: Inhalte,
    # Dateitypen, Berechtigungen und Eigentum nachpruefen.
    for name in changed:
        try:
            destination = root / name
            original = previous[name]

            if original is None:
                if destination.exists() or destination.is_symlink():
                    raise RuntimeError(
                        "Urspruenglich nicht vorhandene Datei existiert"
                    )
            else:
                original_content, original_mode = original

                if destination.is_symlink() or not destination.is_file():
                    raise RuntimeError("Dateityp stimmt nicht")

                metadata = destination.stat()

                if destination.read_bytes() != original_content:
                    raise RuntimeError("Dateiinhalt stimmt nicht")

                if stat.S_IMODE(metadata.st_mode) != original_mode:
                    raise RuntimeError("Dateirechte stimmen nicht")

                if metadata.st_uid != 0 or metadata.st_gid != 0:
                    raise RuntimeError("Dateieigentuemer stimmen nicht")

        except Exception as verification_error:
            undo_failures.append(
                f"{name}: Nachpruefung: {verification_error}"
            )

    if undo_failures:
        print(
            "KRITISCH: Systemd-Dateien nicht nachweislich "
            "vollstaendig zurueckgesichert!",
            file=sys.stderr,
        )
        for failure in undo_failures:
            print("KRITISCH: " + failure, file=sys.stderr)

        raise RuntimeError(
            "KRITISCH: Manuelle Pruefung der systemd-Dateien "
            "erforderlich; keine automatischen Neustarts."
        ) from apply_error

    # Die Ruecksicherung war erfolgreich, aber der urspruengliche
    # Wiederherstellungsversuch bleibt fehlgeschlagen.
    raise

print("systemd-Dateiwiederherstellung erfolgreich.")
print("Wiederhergestellte verwaltete Dateien:",
      len(set(saved) & allowed_changes))
print("Entfernte zusaetzliche Dateien:", len(extra))
