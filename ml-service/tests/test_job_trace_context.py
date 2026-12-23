"""Integration tests for job-scoped, durable inference captures."""

import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import httpx

from inference_retry import (
    InferenceTarget,
    inference_attempt,
    inference_target,
    run_inference,
    trace_writer,
)
from inference_trace import (
    capture_enabled,
    inference_capture,
)
from job_store import JobStore
from job_trace_context import record_job_inference
from llamacpp_chat import chat_completion


def step(model_step="boundaries", retries=0):
    return SimpleNamespace(
        step=model_step,
        backend="llamacpp",
        model="synthetic-model",
        base_url="http://llama.invalid:18080",
        max_tokens=32 if model_step == "boundaries" else 2000,
        timeout_seconds=30.0,
        request_retries=retries,
    )


class JobTraceContextTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temporary = tempfile.TemporaryDirectory(
            prefix="autodocs-job-trace-context-"
        )
        self.addCleanup(temporary.cleanup)

        self.root = Path(temporary.name)
        self.store = JobStore(str(self.root))
        self.job = str(uuid4())

        await self.store.create(
            self.job,
            "Synthetic recording",
            "Synthetic terminal content",
        )

    def stored(self, job_id):
        directory = (
            self.root / "_inference_traces" / job_id
        )
        return [
            json.loads(path.read_text(encoding="utf-8"))
            for path in sorted(directory.glob("*.json"))
        ]

    async def test_complete_model0_trace_is_persisted(self):
        prompt = "Private input:\n$ ls -la"

        def handler(request):
            payload = json.loads(request.content)

            self.assertEqual(
                payload["messages"][0]["content"],
                prompt,
            )
            self.assertEqual(
                payload["reasoning_effort"],
                "none",
            )

            return httpx.Response(200, json={
                "choices": [{
                    "index": 0,
                    "finish_reason": "stop",
                    "message": {
                        "content": " new event ",
                    },
                }],
                "usage": {
                    "prompt_tokens": 40,
                    "completion_tokens": 8,
                    "total_tokens": 48,
                },
            })

        config = step()
        target_token = inference_target.set(
            InferenceTarget(chunk_index=5)
        )

        try:
            async with record_job_inference(
                self.store, self.job
            ):
                self.assertTrue(capture_enabled.get())
                self.assertIsNotNone(trace_writer.get())

                async with httpx.AsyncClient(
                    transport=httpx.MockTransport(handler)
                ) as client:
                    result = await run_inference(
                        config,
                        lambda: chat_completion(
                            client,
                            prompt,
                            config,
                            stream=False,
                        ),
                    )
        finally:
            inference_target.reset(target_token)

        self.assertEqual(result, "new event")

        records = self.stored(self.job)
        self.assertEqual(len(records), 1)

        saved = records[0]

        self.assertEqual(saved["job_id"], self.job)
        self.assertEqual(saved["model_step"], "boundaries")
        self.assertEqual(saved["chunk_index"], 5)
        self.assertIsNone(saved["event_index"])
        self.assertEqual(saved["attempt_no"], 1)
        self.assertEqual(saved["status"], "completed")
        self.assertEqual(saved["prompt_text"], prompt)
        self.assertEqual(saved["answer_text"], " new event ")
        self.assertEqual(saved["prompt_tokens"], 40)
        self.assertEqual(saved["completion_tokens"], 8)
        self.assertEqual(saved["finish_reason"], "stop")
        self.assertFalse(saved["thinking_enabled"])

        status = await self.store.status(self.job)
        exposed = json.dumps(status)

        self.assertNotIn(prompt, exposed)
        self.assertNotIn(" new event ", exposed)
        self.assertNotIn("reasoning_text", exposed)

        self.assertFalse(capture_enabled.get())
        self.assertIsNone(trace_writer.get())
        self.assertIsNone(inference_capture.get())
        self.assertIsNone(inference_attempt.get())

    async def test_model1_failed_retry_and_success_persist(self):
        calls = 0

        def handler(request):
            nonlocal calls
            calls += 1

            if calls == 1:
                packet = {
                    "choices": [{
                        "delta": {
                            "reasoning_content":
                                "Partial first attempt",
                        },
                    }],
                }

                # No finish marker: the first attempt must fail.
                body = (
                    "data: " + json.dumps(packet) + "\n\n"
                )

            else:
                packet = {
                    "choices": [{
                        "delta": {
                            "content": "Final second attempt",
                        },
                        "finish_reason": "stop",
                    }],
                }

                body = (
                    "data: " + json.dumps(packet) + "\n\n"
                    + "data: [DONE]\n\n"
                )

            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text=body,
            )

        config = step("annotate", retries=1)
        target_token = inference_target.set(
            InferenceTarget(event_index=37)
        )

        try:
            async with record_job_inference(
                self.store, self.job
            ):
                async with httpx.AsyncClient(
                    transport=httpx.MockTransport(handler)
                ) as client:
                    with patch(
                        "inference_retry.asyncio.sleep",
                        new_callable=AsyncMock,
                    ) as sleep:
                        result = await run_inference(
                            config,
                            lambda: chat_completion(
                                client,
                                "Exact Model-1 prompt",
                                config,
                                stream=True,
                            ),
                        )
                        sleep.assert_awaited_once_with(10.0)
        finally:
            inference_target.reset(target_token)

        self.assertEqual(result, "Final second attempt")
        self.assertEqual(calls, 2)

        records = sorted(
            self.stored(self.job),
            key=lambda item: item["attempt_no"],
        )

        self.assertEqual(len(records), 2)

        first, second = records

        self.assertEqual(
            first["request_group_id"],
            second["request_group_id"],
        )
        self.assertEqual(
            [first["attempt_no"], second["attempt_no"]],
            [1, 2],
        )
        self.assertEqual(
            [first["status"], second["status"]],
            ["failed", "completed"],
        )
        self.assertEqual(
            [first["event_index"], second["event_index"]],
            [37, 37],
        )
        self.assertEqual(
            first["reasoning_text"],
            "Partial first attempt",
        )
        self.assertIsNone(first["answer_text"])
        self.assertEqual(
            second["answer_text"],
            "Final second attempt",
        )

        # A failed job must retain both traces.
        await self.store.failed(
            self.job, "Synthetic downstream failure"
        )

        with self.assertRaisesRegex(
            ValueError, "untransferred inference traces"
        ):
            await self.store.delete_inactive(self.job)

        self.assertEqual(len(self.stored(self.job)), 2)

    async def test_cancellation_persists_partial_trace(self):
        async def operation():
            capture = inference_capture.get()

            self.assertIsNotNone(capture)

            capture.record_request(
                "Cancelled private prompt",
                {
                    "model": "synthetic-model",
                    "stream": True,
                },
            )
            capture.consume_stream_packet({
                "choices": [{
                    "delta": {
                        "reasoning_content":
                            "Thinking before cancellation",
                    },
                }],
            })

            raise asyncio.CancelledError()

        target_token = inference_target.set(
            InferenceTarget(event_index=9)
        )

        try:
            async with record_job_inference(
                self.store, self.job
            ):
                with self.assertRaises(
                    asyncio.CancelledError
                ):
                    await run_inference(
                        step("annotate"), operation
                    )
        finally:
            inference_target.reset(target_token)

        records = self.stored(self.job)

        self.assertEqual(len(records), 1)
        self.assertEqual(
            records[0]["status"], "cancelled"
        )
        self.assertEqual(
            records[0]["event_index"], 9
        )
        self.assertEqual(
            records[0]["reasoning_text"],
            "Thinking before cancellation",
        )

        self.assertFalse(capture_enabled.get())
        self.assertIsNone(trace_writer.get())

    async def test_concurrent_jobs_do_not_mix_traces(self):
        second_job = str(uuid4())

        await self.store.create(
            second_job,
            "Second synthetic recording",
            "Second synthetic input",
        )

        async def process(job_id, event_index):
            target_token = inference_target.set(
                InferenceTarget(event_index=event_index)
            )

            try:
                async with record_job_inference(
                    self.store, job_id
                ):
                    async def operation():
                        capture = inference_capture.get()

                        self.assertIsNotNone(capture)

                        capture.record_request(
                            f"Private prompt {event_index}",
                            {
                                "model": "synthetic-model",
                                "stream": False,
                            },
                        )
                        capture.consume_nonstream({
                            "choices": [{
                                "message": {
                                    "content":
                                        f"Answer {event_index}",
                                },
                                "finish_reason": "stop",
                            }],
                        })

                        await asyncio.sleep(0)
                        return f"Answer {event_index}"

                    return await run_inference(
                        step("annotate"), operation
                    )
            finally:
                inference_target.reset(target_token)

        results = await asyncio.gather(
            process(self.job, 2),
            process(second_job, 17),
        )

        self.assertEqual(
            results, ["Answer 2", "Answer 17"]
        )

        first_records = self.stored(self.job)
        second_records = self.stored(second_job)

        self.assertEqual(len(first_records), 1)
        self.assertEqual(len(second_records), 1)

        self.assertEqual(
            first_records[0]["event_index"], 2
        )
        self.assertEqual(
            second_records[0]["event_index"], 17
        )

        self.assertEqual(
            first_records[0]["prompt_text"],
            "Private prompt 2",
        )
        self.assertEqual(
            second_records[0]["prompt_text"],
            "Private prompt 17",
        )

        self.assertNotEqual(
            first_records[0]["request_group_id"],
            second_records[0]["request_group_id"],
        )

    async def test_storage_failure_is_not_ignored(self):
        unknown_job = str(uuid4())

        async def operation():
            capture = inference_capture.get()
            capture.record_request(
                "Prompt for missing job",
                {
                    "model": "synthetic-model",
                    "stream": False,
                },
            )
            return "Answer"

        target_token = inference_target.set(
            InferenceTarget(chunk_index=0)
        )

        try:
            async with record_job_inference(
                self.store, unknown_job
            ):
                with self.assertRaises(KeyError):
                    await run_inference(
                        step(), operation
                    )
        finally:
            inference_target.reset(target_token)

        self.assertEqual(
            self.stored(unknown_job), []
        )
        self.assertFalse(capture_enabled.get())
        self.assertIsNone(trace_writer.get())
        self.assertIsNone(inference_capture.get())

    async def test_normal_calls_remain_unchanged(self):
        async def operation():
            self.assertFalse(capture_enabled.get())
            self.assertIsNone(inference_capture.get())
            self.assertIsNone(trace_writer.get())
            return "Unchanged"

        result = await run_inference(
            step(), operation
        )

        self.assertEqual(result, "Unchanged")
        self.assertFalse(
            await self.store.has_pending_inference_traces(
                self.job
            )
        )


if __name__ == "__main__":
    unittest.main()
