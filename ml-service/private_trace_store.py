"""Private append-only inference attempt files.

Each attempt is stored as one immutable JSON document in a restricted
per-job directory. This is staging storage for later authenticated
transfer to PostgreSQL, not an HTTP API.
"""

from __future__ import annotations

import hashlib
import json
import os
import stat
import tempfile
from pathlib import Path
from uuid import NAMESPACE_URL, UUID, uuid5


MAX_TRACE_BYTES = 4 * 1024 * 1024
MAX_TRANSFER_BATCH = 20

_RECORD_FIELDS = frozenset({
    "request_group_id", "attempt_no", "model_step", "model_backend",
    "model_name", "chunk_index", "event_index", "prompt_text",
    "request_settings", "thinking_enabled", "status", "error_text",
    "started_at", "finished_at", "reasoning_text", "answer_text",
    "finish_reason", "prompt_tokens", "reasoning_tokens",
    "completion_tokens", "total_tokens", "response_usage",
})


def _uuid(value: str) -> str:
    if not isinstance(value, str):
        raise ValueError("Invalid UUID")
    try:
        parsed = str(UUID(value))
    except (ValueError, AttributeError) as error:
        raise ValueError("Invalid UUID") from error
    if parsed != value:
        raise ValueError("Noncanonical UUID")
    return parsed


def _private_directory(path: Path) -> None:
    if path.is_symlink() or not path.is_dir():
        raise PermissionError(
            "Trace directory must be a real directory"
        )
    mode = stat.S_IMODE(path.stat().st_mode)
    if mode & 0o077:
        raise PermissionError(
            "Trace directory permissions are too broad"
        )


def _fsync_directory(path: Path) -> None:
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0)
    flags |= getattr(os, "O_NOFOLLOW", 0)
    descriptor = os.open(path, flags)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def _validated(record: dict) -> tuple[str, int]:
    if not isinstance(record, dict) or set(record) != _RECORD_FIELDS:
        raise ValueError("Unexpected inference trace fields")

    group_id = _uuid(record["request_group_id"])
    attempt = record["attempt_no"]
    if type(attempt) is not int or attempt < 1:
        raise ValueError("Invalid attempt number")

    step = record["model_step"]
    chunk = record["chunk_index"]
    event = record["event_index"]

    if step not in ("boundaries", "annotate"):
        raise ValueError("Invalid model step")
    if (chunk is None) == (event is None):
        raise ValueError("Exactly one source index is required")

    index = chunk if chunk is not None else event
    if type(index) is not int or index < 0:
        raise ValueError("Invalid source index")
    if (step == "boundaries") != (chunk is not None):
        raise ValueError("Model step and source index disagree")

    if record["status"] not in (
        "completed", "failed", "cancelled",
    ):
        raise ValueError("Invalid attempt status")
    if type(record["thinking_enabled"]) is not bool:
        raise ValueError("Invalid thinking flag")

    for key in (
        "model_backend", "model_name", "prompt_text",
        "started_at", "finished_at",
    ):
        if not isinstance(record[key], str):
            raise ValueError("Invalid trace string field")

    for key in (
        "reasoning_text", "answer_text",
        "finish_reason", "error_text",
    ):
        if record[key] is not None and not isinstance(
            record[key], str
        ):
            raise ValueError("Invalid optional text field")

    for key in (
        "prompt_tokens", "reasoning_tokens",
        "completion_tokens", "total_tokens",
    ):
        counter = record[key]
        if counter is not None and (
            type(counter) is not int or counter < 0
        ):
            raise ValueError("Invalid token count")

    settings = record["request_settings"]
    if not isinstance(settings, dict):
        raise ValueError("Invalid request settings")
    if record["response_usage"] is not None and not isinstance(
        record["response_usage"], dict
    ):
        raise ValueError("Invalid provider usage")

    forbidden = {
        "api_key", "authorization", "messages",
        "base_url", "password",
    }
    if forbidden.intersection(settings):
        raise ValueError("Forbidden request settings")

    return group_id, attempt


class PrivateTraceStore:
    """Store private traces outside the public job-status JSON."""

    def __init__(self, job_root: str | Path) -> None:
        self.root = Path(job_root) / "_inference_traces"
        # Per job: file name -> step, source index and order of the attempt.
        self._known: dict[str, dict[str, tuple]] = {}

    def write(self, job_id: str, record: dict) -> str:
        """Create an immutable attempt record and return its trace UUID.

        Rewriting identical data is harmless. Conflicting data for the
        same attempt is rejected instead of overwriting history.
        """
        job_id = _uuid(job_id)
        group, attempt = _validated(record)

        trace_id = str(uuid5(
            NAMESPACE_URL,
            f"autodocs:inference:{job_id}:{group}:{attempt}",
        ))

        document = {
            "id": trace_id,
            "job_id": job_id,
            **record,
        }

        encoded = (
            json.dumps(
                document,
                ensure_ascii=False,
                separators=(",", ":"),
                allow_nan=False,
            )
            + "\n"
        ).encode("utf-8")

        if len(encoded) > MAX_TRACE_BYTES:
            raise ValueError(
                "Inference trace exceeds transfer size limit"
            )

        if not self.root.exists():
            self.root.mkdir(mode=0o700)
            _fsync_directory(self.root.parent)
        _private_directory(self.root)

        job_dir = self.root / job_id
        if not job_dir.exists():
            job_dir.mkdir(mode=0o700)
            _fsync_directory(self.root)
        _private_directory(job_dir)

        destination = job_dir / f"{trace_id}.json"

        fd, temporary_name = tempfile.mkstemp(
            prefix=".pending-",
            dir=job_dir,
        )

        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write(encoded)
                stream.flush()
                os.fsync(stream.fileno())

            try:
                # Atomic creation without replacing an earlier trace.
                os.link(temporary_name, destination)
            except FileExistsError:
                if (
                    destination.is_symlink()
                    or destination.read_bytes() != encoded
                ):
                    raise ValueError(
                        "Conflicting inference attempt record"
                    )

            _fsync_directory(job_dir)

        finally:
            Path(temporary_name).unlink(missing_ok=True)

        return trace_id

    def read_batch(
        self,
        job_id: str,
        *,
        after: str | None = None,
        limit: int = MAX_TRANSFER_BATCH,
    ) -> dict[str, object]:
        """Read a bounded, validated batch for future authenticated transfer.

        This method does not remove or acknowledge any stored trace.
        Callers must never expose it through an unauthenticated route.
        """
        job_id = _uuid(job_id)

        if type(limit) is not int or not (
            1 <= limit <= MAX_TRANSFER_BATCH
        ):
            raise ValueError("Invalid trace batch limit")

        if after is not None:
            after = _uuid(after)

        empty: dict[str, object] = {
            "records": [],
            "has_more": False,
            "next_cursor": None,
        }

        if self.root.is_symlink():
            raise PermissionError("Symlinked trace root")

        if not self.root.exists():
            return empty

        _private_directory(self.root)

        directory = self.root / job_id

        if directory.is_symlink():
            raise PermissionError("Symlinked job trace directory")

        if not directory.exists():
            return empty

        _private_directory(directory)

        candidates = sorted(
            (
                path
                for path in directory.iterdir()
                if path.name.endswith(".json")
            ),
            key=lambda path: path.name,
        )

        selected: list[Path] = []
        cursor_name = (
            f"{after}.json" if after is not None else None
        )

        for path in candidates:
            # Reject unexpected filenames rather than trusting glob.
            _uuid(path.name[:-5])

            if (
                cursor_name is not None
                and path.name <= cursor_name
            ):
                continue

            selected.append(path)

            if len(selected) > limit:
                break

        has_more = len(selected) > limit
        selected = selected[:limit]

        records: list[dict[str, object]] = []

        for path in selected:
            raw, document = self._read(path, job_id)

            records.append({
                "sha256": hashlib.sha256(raw).hexdigest(),
                "trace": document,
            })

        return {
            "records": records,
            "has_more": has_more,
            "next_cursor": (
                records[-1]["trace"]["id"]
                if has_more and records else None
            ),
        }

    @staticmethod
    def _read(path: Path, job_id: str) -> tuple[bytes, dict[str, object]]:
        """Read one stored trace, checking its file, its fields and its ID."""
        flags = (
            os.O_RDONLY
            | getattr(os, "O_NOFOLLOW", 0)
        )

        descriptor = os.open(path, flags)

        with os.fdopen(descriptor, "rb") as stream:
            info = os.fstat(stream.fileno())

            if not stat.S_ISREG(info.st_mode):
                raise PermissionError(
                    "Trace is not a regular file"
                )

            if (
                stat.S_IMODE(info.st_mode) != 0o600
                or info.st_uid != os.geteuid()
                or info.st_nlink != 1
            ):
                raise PermissionError(
                    "Trace file permissions or ownership invalid"
                )

            if info.st_size > MAX_TRACE_BYTES:
                raise ValueError(
                    "Oversized stored inference trace"
                )

            raw = stream.read(MAX_TRACE_BYTES + 1)

        if len(raw) > MAX_TRACE_BYTES:
            raise ValueError(
                "Oversized stored inference trace"
            )

        def unique_object(pairs):
            result = {}

            for key, value in pairs:
                if key in result:
                    raise ValueError(
                        "Duplicate inference trace JSON key"
                    )
                result[key] = value

            return result

        document = json.loads(
            raw.decode("utf-8"),
            object_pairs_hook=unique_object,
        )

        if (
            not isinstance(document, dict)
            or set(document)
            != (_RECORD_FIELDS | {"id", "job_id"})
        ):
            raise ValueError(
                "Invalid stored inference trace structure"
            )

        if document["job_id"] != job_id:
            raise ValueError(
                "Stored inference trace belongs to another job"
            )

        group, attempt = _validated({
            key: value
            for key, value in document.items()
            if key not in ("id", "job_id")
        })

        expected_id = str(uuid5(
            NAMESPACE_URL,
            f"autodocs:inference:{job_id}:{group}:{attempt}",
        ))

        if (
            document["id"] != expected_id
            or path.name != f"{expected_id}.json"
        ):
            raise ValueError(
                "Stored inference trace ID mismatch"
            )

        return raw, document

    def find(
        self,
        job_id: str,
        *,
        step: str,
        index: int | None = None,
        offset: int = 0,
        limit: int = MAX_TRANSFER_BATCH,
    ) -> dict[str, object]:
        """Read the traces of one model step, or of one source index.

        Works while the job is still running and changes nothing. Files are
        immutable, so what is needed to sort them is read only once.
        """
        job_id = _uuid(job_id)
        directory = self.root / job_id
        if not self.root.exists() or not directory.exists():
            return {"records": [], "has_more": False}
        _private_directory(self.root)
        _private_directory(directory)

        known = self._known.setdefault(job_id, {})
        names = {path.name for path in directory.glob("*.json")}
        for name in known.keys() - names:
            del known[name]
        for name in names - known.keys():
            _, trace = self._read(directory / name, job_id)
            source = trace["chunk_index"]
            if source is None:
                source = trace["event_index"]
            known[name] = (
                trace["model_step"], source, trace["started_at"],
                trace["request_group_id"], trace["attempt_no"],
            )

        matching = sorted(
            (order, name) for name, order in known.items()
            if order[0] == step and index in (None, order[1])
        )
        records = []
        for _, name in matching[offset:offset + limit]:
            raw, trace = self._read(directory / name, job_id)
            records.append({
                "sha256": hashlib.sha256(raw).hexdigest(),
                "trace": trace,
            })
        return {
            "records": records,
            "has_more": len(matching) > offset + limit,
        }

    def acknowledge(self, job_id: str, trace_ids: list[str]) -> None:
        """Erase exactly the traces another store has confirmed.

        Repeating a confirmation is harmless. Once no trace is left, the job's
        directory goes too, with any temporary file a crash left behind.
        """
        names = [f"{_uuid(trace_id)}.json" for trace_id in trace_ids]
        directory = self.root / _uuid(job_id)
        if not self.root.exists():
            return
        _private_directory(self.root)
        if not directory.exists():
            return
        _private_directory(directory)
        for name in names:
            (directory / name).unlink(missing_ok=True)
        _fsync_directory(directory)
        if not self.has_pending(job_id):
            self.delete(job_id)

    def delete(self, job_id: str) -> None:
        """Erase every trace of one job, transferred or not."""
        try:
            directory = self.root / _uuid(job_id)
        except ValueError:
            return  # Traces are only ever stored under a UUID.
        self._known.pop(job_id, None)
        if not self.root.exists():
            return
        _private_directory(self.root)
        if not directory.exists():
            return
        _private_directory(directory)
        for path in directory.iterdir():
            path.unlink()
        directory.rmdir()
        _fsync_directory(self.root)

    def has_pending(self, job_id: str) -> bool:
        """Check existence without exposing any trace contents."""
        job_id = _uuid(job_id)

        if not self.root.exists():
            return False
        _private_directory(self.root)

        directory = self.root / job_id
        if not directory.exists():
            return False
        _private_directory(directory)

        return any(directory.glob("*.json"))
