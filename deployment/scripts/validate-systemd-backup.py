#!/usr/bin/env python3
"""Validate a systemd backup archive without extracting files."""

import sys
import tarfile

if len(sys.argv) != 4:
    raise SystemExit("Verwendung: validate-systemd-backup.py ARCHIV WEB ML")

archive_path, web, ml = sys.argv[1:]
units = {web, ml}
directories = {service + ".d" for service in units}
seen = set()
total_size = 0

if len(units) != 2:
    raise SystemExit("Abbruch: Dienstnamen muessen verschieden sein.")

with tarfile.open(archive_path, "r:gz") as archive:
    for member in archive:
        name = member.name.rstrip("/")
        parts = name.split("/")

        if (
            name in seen
            or name.startswith("/")
            or any(part in ("", ".", "..") for part in parts)
        ):
            raise SystemExit("Abbruch: Unsicherer Archivpfad: " + name)

        seen.add(name)

        if name in directories:
            valid = member.isdir()
        elif name in units:
            valid = member.isfile()
        else:
            valid = (
                len(parts) == 2
                and parts[0] in directories
                and parts[1].endswith(".conf")
                and member.isfile()
            )

        if not valid:
            raise SystemExit("Abbruch: Unerwarteter Archiveintrag: " + name)

        expected_mode = 0o755 if member.isdir() else 0o644

        if member.uid != 0 or member.gid != 0:
            raise SystemExit("Abbruch: Eigentuemerverletzung: " + name)

        if member.mode & 0o7777 != expected_mode:
            raise SystemExit("Abbruch: Unerwartete Dateirechte: " + name)

        if member.isfile():
            if member.size > 1024 * 1024:
                raise SystemExit("Abbruch: Archivdatei zu gross: " + name)

            total_size += member.size
            if total_size > 16 * 1024 * 1024:
                raise SystemExit("Abbruch: Systemd-Archiv zu gross.")

            stream = archive.extractfile(member)
            if stream is None or len(stream.read()) != member.size:
                raise SystemExit("Abbruch: Archivdatei nicht lesbar: " + name)

if not units.issubset(seen) or not directories.issubset(seen):
    raise SystemExit("Abbruch: Systemd-Dateien oder Verzeichnisse fehlen.")

print("OK: Systemd-Backupstruktur, Eigentuermer und Rechte geprueft.")
