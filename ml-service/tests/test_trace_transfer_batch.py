"""Bounded private trace export tests, without HTTP or PostgreSQL."""

import json
import os
import tempfile
import unittest
from pathlib import Path
from uuid import uuid4

from job_store import JobStore
from private_trace_store import MAX_TRACE_BYTES


def trace_record(group=None, attempt=1, **overrides):
    record = {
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
            "stream": True,
            "max_tokens": 2000,
        },
        "thinking_enabled": False,
        "status": "completed",
        "error_text": None,
        "started_at": "2026-01-01T10:00:00+00:00",
        "finished_at": "2026-01-01T10:00:01+00:00",
        "reasoning_text": "Private provider reasoning",
        "answer_text": "Exact model answer",
        "finish_reason": "stop",
        "prompt_tokens": 10,
        "reasoning_tokens": 5,
        "completion_tokens": 20,
        "total_tokens": 30,
        "response_usage": {"total_tokens": 30},
    }
    record.update(overrides)
    return record


class TraceTransferBatchTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temporary = tempfile.TemporaryDirectory(
            prefix="autodocs-transfer-batch-"
        )
        self.addCleanup(temporary.cleanup)

        self.root = Path(temporary.name)
        self.store = JobStore(str(self.root))
        self.job = str(uuid4())

        await self.store.create(
            self.job,
            "Synthetic recording",
            "Private synthetic terminal input",
        )

    def directory(self):
        return self.root / "_inference_traces" / self.job

    async def test_empty_batch(self):
        result = await self.store.read_inference_trace_batch(
            self.job
        )
        self.assertEqual(result, {
            "records": [],
            "has_more": False,
            "next_cursor": None,
        })

    async def test_page_all_records_without_deleting(self):
        identifiers = []

        for index in range(5):
            trace_id = await self.store.write_inference_trace(
                self.job,
                trace_record(
                    event_index=index * 3,
                    prompt_text=f"Private prompt {index}",
                ),
            )
            identifiers.append(trace_id)

        seen = []
        cursor = None

        for expected_count in (2, 2, 1):
            batch = await self.store.read_inference_trace_batch(
                self.job,
                after=cursor,
                limit=2,
            )

            self.assertEqual(
                len(batch["records"]), expected_count
            )

            for item in batch["records"]:
                saved = item["trace"]

                self.assertEqual(
                    saved["job_id"], self.job
                )
                self.assertEqual(
                    len(item["sha256"]), 64
                )

                seen.append(saved["id"])

            cursor = batch["next_cursor"]

            self.assertEqual(
                batch["has_more"],
                expected_count == 2,
            )

        self.assertEqual(seen, sorted(identifiers))
        self.assertEqual(
            len(list(self.directory().glob("*.json"))),
            5,
        )

        self.assertTrue(
            await self.store.has_pending_inference_traces(
                self.job
            )
        )

        self.assertEqual(
            await self.store.read_inference_trace_batch(
                self.job,
                after=seen[-1],
            ),
            {
                "records": [],
                "has_more": False,
                "next_cursor": None,
            },
        )

    async def test_export_keeps_public_job_status_private(self):
        original = trace_record()

        await self.store.write_inference_trace(
            self.job, original
        )

        before = await self.store.status(self.job)

        batch = await self.store.read_inference_trace_batch(
            self.job
        )

        self.assertEqual(
            batch["records"][0]["trace"]["prompt_text"],
            original["prompt_text"],
        )
        self.assertEqual(
            batch["records"][0]["trace"]["reasoning_text"],
            original["reasoning_text"],
        )

        after = await self.store.status(self.job)
        self.assertEqual(before, after)

        exposed = json.dumps(after)

        self.assertNotIn(
            original["prompt_text"], exposed
        )
        self.assertNotIn(
            original["reasoning_text"], exposed
        )

    async def test_rejects_bad_cursor_and_limit(self):
        for limit in (0, 21, True, -1):
            with self.subTest(limit=limit):
                with self.assertRaises(ValueError):
                    await self.store.read_inference_trace_batch(
                        self.job, limit=limit
                    )

        for cursor in ("../private", "invalid-uuid"):
            with self.subTest(cursor=cursor):
                with self.assertRaises(ValueError):
                    await self.store.read_inference_trace_batch(
                        self.job, after=cursor
                    )

    async def test_rejects_unknown_job(self):
        with self.assertRaises(KeyError):
            await self.store.read_inference_trace_batch(
                str(uuid4())
            )

    async def test_rejects_tampered_trace_id(self):
        await self.store.write_inference_trace(
            self.job, trace_record()
        )

        path, = self.directory().glob("*.json")
        document = json.loads(path.read_text())
        document["id"] = str(uuid4())

        path.write_text(json.dumps(document))
        os.chmod(path, 0o600)

        with self.assertRaisesRegex(
            ValueError, "ID mismatch"
        ):
            await self.store.read_inference_trace_batch(
                self.job
            )

    async def test_rejects_insecure_file_permissions(self):
        await self.store.write_inference_trace(
            self.job, trace_record()
        )

        path, = self.directory().glob("*.json")
        os.chmod(path, 0o644)

        with self.assertRaises(PermissionError):
            await self.store.read_inference_trace_batch(
                self.job
            )

    async def test_rejects_symlinked_trace_file(self):
        await self.store.write_inference_trace(
            self.job, trace_record()
        )

        path, = self.directory().glob("*.json")
        outside = self.root / "outside-private-file"
        outside.write_text("outside")

        path.unlink()
        path.symlink_to(outside)

        with self.assertRaises(OSError):
            await self.store.read_inference_trace_batch(
                self.job
            )

    async def test_rejects_oversized_trace_before_write(self):
        original = trace_record(
            prompt_text="X" * MAX_TRACE_BYTES
        )

        with self.assertRaisesRegex(
            ValueError, "transfer size limit"
        ):
            await self.store.write_inference_trace(
                self.job, original
            )

        self.assertFalse(
            await self.store.has_pending_inference_traces(
                self.job
            )
        )


if __name__ == "__main__":
    unittest.main()
