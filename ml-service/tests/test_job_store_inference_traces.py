"""JobStore integration tests for private inference traces."""

import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from uuid import uuid4

from job_store import JobStore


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
        "reasoning_text": "Provider reasoning",
        "answer_text": "Exact answer",
        "finish_reason": "stop",
        "prompt_tokens": 10,
        "reasoning_tokens": 5,
        "completion_tokens": 20,
        "total_tokens": 30,
        "response_usage": {"total_tokens": 30},
    }
    record.update(overrides)
    return record


class JobStoreTraceTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temporary = tempfile.TemporaryDirectory(
            prefix="autodocs-job-traces-test-"
        )
        self.addCleanup(temporary.cleanup)

        self.root = Path(temporary.name)
        self.store = JobStore(str(self.root))
        self.job = str(uuid4())

        await self.store.create(
            self.job,
            "Synthetic recording",
            "Synthetic asciinema input",
        )

    def stored_traces(self):
        directory = (
            self.root / "_inference_traces" / self.job
        )
        return list(directory.glob("*.json"))

    async def test_trace_not_exposed_in_status(self):
        before = await self.store.status(self.job)
        original = trace_record()

        trace_id = await self.store.write_inference_trace(
            self.job, original
        )

        after = await self.store.status(self.job)

        self.assertEqual(after, before)
        self.assertTrue(
            await self.store.has_pending_inference_traces(
                self.job
            )
        )

        serialized = json.dumps(after)

        self.assertNotIn(original["prompt_text"], serialized)
        self.assertNotIn(original["reasoning_text"], serialized)
        self.assertNotIn("inference_traces", serialized)

        files = self.stored_traces()
        self.assertEqual(len(files), 1)
        self.assertEqual(files[0].name, trace_id + ".json")

        saved = json.loads(files[0].read_text())
        self.assertEqual(
            saved["prompt_text"],
            original["prompt_text"],
        )
        self.assertEqual(
            saved["reasoning_text"],
            original["reasoning_text"],
        )

    async def test_deleting_a_failed_job_erases_its_traces(self):
        await self.store.write_inference_trace(
            self.job,
            trace_record(
                status="failed",
                answer_text=None,
                error_text="Synthetic interrupted response",
            ),
        )

        await self.store.failed(
            self.job, "Synthetic job failure"
        )

        self.assertEqual(len(self.stored_traces()), 1)
        await self.store.delete_inactive(self.job)

        self.assertFalse(
            (self.root / "_inference_traces" / self.job).exists()
        )
        with self.assertRaises(KeyError):
            await JobStore(str(self.root)).status(self.job)

    async def test_deleting_a_cancelled_job_erases_its_traces(self):
        await self.store.cancel(self.job)

        await self.store.write_inference_trace(
            self.job,
            trace_record(
                status="cancelled",
                answer_text=None,
                reasoning_text="Partial reasoning",
            ),
        )

        await self.store.delete_inactive(self.job)

        self.assertFalse(
            (self.root / "_inference_traces" / self.job).exists()
        )

    async def test_deleting_one_job_keeps_the_traces_of_another(self):
        other = str(uuid4())
        await self.store.create(other, "Other", "Other input")
        await self.store.write_inference_trace(self.job, trace_record())
        await self.store.write_inference_trace(other, trace_record())

        await self.store.failed(self.job, "Synthetic job failure")
        await self.store.delete_inactive(self.job)

        self.assertTrue(await self.store.has_pending_inference_traces(other))

    async def test_running_job_keeps_its_traces(self):
        await self.store.write_inference_trace(self.job, trace_record())
        await self.store.running(self.job)

        with self.assertRaisesRegex(ValueError, "Only failed or cancelled"):
            await self.store.delete_inactive(self.job)

        self.assertEqual(len(self.stored_traces()), 1)

    async def test_concurrent_retries_are_separate(self):
        group = str(uuid4())

        first = trace_record(
            group=group,
            attempt=1,
            status="failed",
            answer_text=None,
            error_text="Synthetic first attempt error",
        )
        second = trace_record(
            group=group,
            attempt=2,
            reasoning_text=None,
            answer_text="Second attempt answer",
        )

        identifiers = await asyncio.gather(
            self.store.write_inference_trace(
                self.job, first
            ),
            self.store.write_inference_trace(
                self.job, second
            ),
        )

        self.assertNotEqual(
            identifiers[0], identifiers[1]
        )
        self.assertEqual(len(self.stored_traces()), 2)

        attempts = {
            json.loads(path.read_text())["attempt_no"]
            for path in self.stored_traces()
        }

        self.assertEqual(attempts, {1, 2})

    async def test_duplicate_is_idempotent(self):
        original = trace_record()

        first = await self.store.write_inference_trace(
            self.job, original
        )
        second = await self.store.write_inference_trace(
            self.job, original
        )

        self.assertEqual(first, second)
        self.assertEqual(len(self.stored_traces()), 1)

        with self.assertRaisesRegex(
            ValueError,
            "Conflicting inference attempt",
        ):
            await self.store.write_inference_trace(
                self.job,
                dict(original, answer_text="Different answer"),
            )

        self.assertEqual(len(self.stored_traces()), 1)

    async def test_job_without_traces_can_be_deleted(self):
        self.assertFalse(
            await self.store.has_pending_inference_traces(
                self.job
            )
        )

        await self.store.failed(
            self.job, "Synthetic failure"
        )
        await self.store.mark_trace_export_ready(self.job)
        await self.store.delete_inactive(self.job)

        with self.assertRaises(KeyError):
            await self.store.status(self.job)

    async def test_unknown_job_cannot_store_trace(self):
        unknown = str(uuid4())

        with self.assertRaises(KeyError):
            await self.store.write_inference_trace(
                unknown, trace_record()
            )

        self.assertFalse(
            (
                self.root / "_inference_traces" / unknown
            ).exists()
        )


if __name__ == "__main__":
    unittest.main()
