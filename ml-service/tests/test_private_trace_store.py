"""Private trace storage tests; no database or model server needed."""

import json
import stat
import tempfile
import unittest
from pathlib import Path
from uuid import uuid4

from private_trace_store import PrivateTraceStore


def record(group=None, attempt=1, **overrides):
    value = {
        "request_group_id": group or str(uuid4()),
        "attempt_no": attempt,
        "model_step": "annotate",
        "model_backend": "llamacpp",
        "model_name": "synthetic-model",
        "chunk_index": None,
        "event_index": 37,
        "prompt_text": "Private terminal input\n$ ls",
        "request_settings": {
            "model": "synthetic-model",
            "max_tokens": 2000,
        },
        "thinking_enabled": False,
        "status": "completed",
        "error_text": None,
        "started_at": "2026-01-01T10:00:00+00:00",
        "finished_at": "2026-01-01T10:00:01+00:00",
        "reasoning_text": "Provider-supplied reasoning",
        "answer_text": "  exact untrimmed answer  ",
        "finish_reason": "stop",
        "prompt_tokens": 10,
        "reasoning_tokens": None,
        "completion_tokens": 20,
        "total_tokens": 30,
        "response_usage": {"total_tokens": 30},
    }
    value.update(overrides)
    return value


class PrivateTraceStoreTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(
            prefix="autodocs-trace-test-"
        )
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.store = PrivateTraceStore(self.root)
        self.job = str(uuid4())

    def _files(self):
        directory = self.store.root / self.job
        return list(directory.glob("*.json"))

    def test_exact_content_and_private_permissions(self):
        original = record()
        trace_id = self.store.write(self.job, original)

        path, = self._files()
        saved = json.loads(path.read_text(encoding="utf-8"))

        self.assertEqual(path.name, trace_id + ".json")
        self.assertEqual(saved["id"], trace_id)
        self.assertEqual(saved["job_id"], self.job)

        for key in original:
            self.assertEqual(saved[key], original[key])

        self.assertEqual(
            stat.S_IMODE(path.stat().st_mode), 0o600
        )
        self.assertEqual(
            stat.S_IMODE(path.parent.stat().st_mode), 0o700
        )
        self.assertEqual(
            stat.S_IMODE(self.store.root.stat().st_mode), 0o700
        )

        self.assertTrue(self.store.has_pending(self.job))
        self.assertFalse(
            self.store.has_pending(str(uuid4()))
        )

    def test_idempotent_without_overwriting(self):
        original = record()

        first = self.store.write(self.job, original)
        second = self.store.write(self.job, original)

        self.assertEqual(first, second)
        self.assertEqual(len(self._files()), 1)

        modified = dict(
            original,
            answer_text="different answer",
        )

        with self.assertRaisesRegex(ValueError, "Conflicting"):
            self.store.write(self.job, modified)

        saved = json.loads(self._files()[0].read_text())
        self.assertEqual(
            saved["answer_text"],
            original["answer_text"],
        )

    def test_failed_attempts_survive_store_recreation(self):
        group = str(uuid4())

        self.store.write(
            self.job,
            record(
                group=group,
                attempt=1,
                status="failed",
                answer_text=None,
                error_text="Incomplete response",
            ),
        )

        self.store.write(
            self.job,
            record(
                group=group,
                attempt=2,
                status="cancelled",
                answer_text=None,
                reasoning_text="Partial reasoning",
            ),
        )

        self.assertEqual(len(self._files()), 2)

        statuses = {
            json.loads(path.read_text())["status"]
            for path in self._files()
        }
        self.assertEqual(statuses, {"failed", "cancelled"})

        restarted = PrivateTraceStore(self.root)
        self.assertTrue(restarted.has_pending(self.job))

    def test_rejects_path_traversal_and_invalid_values(self):
        for invalid_id in (
            "../jobs",
            "not-a-uuid",
            str(uuid4()).upper(),
        ):
            with self.subTest(job_id=invalid_id):
                with self.assertRaises(ValueError):
                    self.store.write(invalid_id, record())

        invalid_records = (
            record(chunk_index=1),
            record(event_index=-1),
            record(event_index=True),
            record(attempt_no=0),
            record(request_settings={
                "api_key": "must-not-be-saved",
            }),
        )

        for value in invalid_records:
            with self.subTest(value=value):
                with self.assertRaises(ValueError):
                    self.store.write(self.job, value)

        self.assertFalse(self.store.has_pending(self.job))

    def test_rejects_symlinked_trace_directory(self):
        outside = self.root / "outside"
        outside.mkdir(mode=0o700)

        self.store.root.symlink_to(
            outside,
            target_is_directory=True,
        )

        with self.assertRaises(PermissionError):
            self.store.write(self.job, record())

        self.assertEqual(list(outside.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
