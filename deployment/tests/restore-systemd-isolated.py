#!/usr/bin/env python3
"""Test-only systemd file restoration. Never modifies real systemd units."""

import os
from pathlib import Path
import re
import stat
import sys
import tarfile
import tempfile

if len(sys.argv) != 5:
    raise SystemExit("Verwendung: script ARCHIV TESTVERZEICHNIS WEB-SERVICE ML-SERVICE")

archive_path, root_arg, web, ml = sys.argv[1:]
root = Path(root_arg).absolute()

if os.geteuid() == 0:
    raise SystemExit("Abbruch: Test darf nicht als root laufen.")

if not re.fullmatch(r"/tmp/autodocs-rollback-restore-test-[^/]+", str(root)):
    raise SystemExit("Abbruch: Nur isolierte Testverzeichnisse unter /tmp erlaubt.")

if not root.is_dir() or root.is_symlink():
    raise SystemExit("Abbruch: Testverzeichnis fehlt oder ist ein Symlink.")

services = {web, ml}
allowed_changes = {s + ".d/90-autodocs-managed.conf" for s in services}
saved = {}

with tarfile.open(archive_path, "r:gz") as archive:
    for member in archive:
        name = member.name.rstrip("/")
        parts = name.split("/")

        if (name in saved or name.startswith("/")
                or any(p in ("", ".", "..") for p in parts)):
            raise SystemExit("Abbruch: Unsicherer Archivpfad.")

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

        saved_mode = member.mode & 0o777
        if saved_mode not in (0o600, 0o640, 0o644):
            raise SystemExit("Abbruch: Unsichere Dateirechte im Backup: " + name)

        saved[name] = (stream.read(), saved_mode)

if not services.issubset(saved):
    raise SystemExit("Abbruch: Dienstdateien fehlen im Backup.")

current = {}

for service in services:
    unit = root / service
    if unit.is_symlink() or not unit.is_file():
        raise SystemExit("Abbruch: Test-Unit fehlt oder ist ein Symlink.")
    current[service] = unit.read_bytes()

    directory = root / (service + ".d")
    if directory.is_symlink():
        raise SystemExit("Abbruch: Override-Verzeichnis ist ein Symlink.")

    if directory.exists():
        if not directory.is_dir():
            raise SystemExit("Abbruch: Override-Verzeichnis ungueltig.")

        for item in directory.iterdir():
            if item.is_symlink() or not item.is_file() or item.suffix != ".conf":
                raise SystemExit("Abbruch: Unerwartete Override-Datei.")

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
except Exception:
    for name in reversed(changed):
        original = previous[name]
        if original is None:
            (root / name).unlink(missing_ok=True)
        else:
            original_content, original_mode = original
            write_atomically(name, original_content, original_mode)
    raise

print("Isolierte systemd-Dateiwiederherstellung erfolgreich.")
print("Wiederhergestellte verwaltete Dateien:",
      len(set(saved) & allowed_changes))
print("Entfernte zusaetzliche Dateien:", len(extra))
