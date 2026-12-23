"""Attempt-level trace dispatch with synthetic provider responses."""

import asyncio
import json
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import UUID

import httpx

from inference_retry import (
    InferenceTarget,
    inference_attempt,
    inference_target,
    run_inference,
    trace_writer,
)
from inference_trace import (
    ChatResponseCapture,
    capture_enabled,
    inference_capture,
)
from llamacpp_chat import chat_completion


def step(model_step="boundaries", retries=0):
    return SimpleNamespace(
        step=model_step,
        backend="llamacpp",
        model="synthetic-test-model",
        base_url="http://llama.invalid:18080",
        max_tokens=32 if model_step == "boundaries" else 2000,
        timeout_seconds=30.0,
        request_retries=retries,
    )


class TraceDispatchTests(unittest.IsolatedAsyncioTestCase):
    async def test_complete_model0_record(self):
        records = []
        prompt = "  Terminal input:\n$ ls   "

        async def write(record):
            self.assertIsNone(inference_attempt.get())
            self.assertIsNone(inference_capture.get())
            records.append(record)

        def handler(request):
            payload = json.loads(request.content)
            self.assertEqual(
                payload["messages"][0]["content"], prompt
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
                    "prompt_tokens": 55,
                    "completion_tokens": 8,
                    "total_tokens": 63,
                },
            })

        writer_token = trace_writer.set(write)
        enabled_token = capture_enabled.set(True)
        target_token = inference_target.set(
            InferenceTarget(chunk_index=4)
        )

        try:
            async with httpx.AsyncClient(
                transport=httpx.MockTransport(handler)
            ) as client:
                result = await run_inference(
                    step(),
                    lambda: chat_completion(
                        client,
                        prompt,
                        step(),
                        stream=False,
                    ),
                )
        finally:
            inference_target.reset(target_token)
            capture_enabled.reset(enabled_token)
            trace_writer.reset(writer_token)

        self.assertEqual(result, "new event")
        self.assertEqual(len(records), 1)

        record = records[0]

        UUID(record["request_group_id"])
        self.assertEqual(record["attempt_no"], 1)
        self.assertEqual(record["model_step"], "boundaries")
        self.assertEqual(record["chunk_index"], 4)
        self.assertIsNone(record["event_index"])
        self.assertEqual(record["prompt_text"], prompt)
        self.assertEqual(record["answer_text"], " new event ")
        self.assertIsNone(record["reasoning_text"])
        self.assertEqual(record["status"], "completed")
        self.assertEqual(record["finish_reason"], "stop")
        self.assertEqual(record["prompt_tokens"], 55)
        self.assertEqual(record["completion_tokens"], 8)
        self.assertEqual(record["total_tokens"], 63)
        self.assertFalse(record["thinking_enabled"])

        settings = record["request_settings"]
        self.assertEqual(settings["max_tokens"], 32)
        self.assertEqual(settings["reasoning_effort"], "none")
        self.assertEqual(
            settings["chat_template_kwargs"],
            {"enable_thinking": False},
        )
        self.assertNotIn("messages", settings)
        self.assertNotIn("api_key", settings)
        self.assertNotIn("base_url", settings)

        self.assertIsNone(inference_attempt.get())
        self.assertIsNone(inference_capture.get())
        json.dumps(record)

    async def test_retry_emits_two_independent_records(self):
        records = []
        calls = 0

        async def write(record):
            records.append(record)

        def handler(request):
            nonlocal calls
            calls += 1

            if calls == 1:
                packets = [{
                    "choices": [{
                        "delta": {
                            "reasoning_content": "First attempt thinking",
                        },
                    }],
                }]
                body = "".join(
                    "data: " + json.dumps(packet) + "\n\n"
                    for packet in packets
                )
            else:
                packets = [{
                    "choices": [{
                        "delta": {"content": "Second attempt answer"},
                        "finish_reason": "stop",
                    }],
                }]
                body = "".join(
                    "data: " + json.dumps(packet) + "\n\n"
                    for packet in packets
                )
                body += "data: [DONE]\n\n"

            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text=body,
            )

        config = step("annotate", retries=1)
        writer_token = trace_writer.set(write)
        enabled_token = capture_enabled.set(True)
        target_token = inference_target.set(
            InferenceTarget(event_index=37)
        )

        try:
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
                            "Exact annotation prompt",
                            config,
                            stream=True,
                        ),
                    )
                    sleep.assert_awaited_once_with(10.0)
        finally:
            inference_target.reset(target_token)
            capture_enabled.reset(enabled_token)
            trace_writer.reset(writer_token)

        self.assertEqual(result, "Second attempt answer")
        self.assertEqual(calls, 2)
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
        self.assertEqual(first["event_index"], 37)
        self.assertEqual(second["event_index"], 37)
        self.assertIsNone(first["chunk_index"])
        self.assertIsNone(second["chunk_index"])

        self.assertEqual(
            first["reasoning_text"],
            "First attempt thinking",
        )
        self.assertIsNone(first["answer_text"])
        self.assertIn(
            "IncompleteInferenceResponse",
            first["error_text"],
        )

        self.assertEqual(
            second["answer_text"],
            "Second attempt answer",
        )
        self.assertIsNone(second["reasoning_text"])
        self.assertIsNone(second["error_text"])
        self.assertEqual(
            second["prompt_text"],
            "Exact annotation prompt",
        )

        json.dumps(records)

    async def test_model0_truncation_emits_failed_record(self):
        records = []

        async def write(record):
            records.append(record)

        def handler(request):
            return httpx.Response(200, json={
                "choices": [{
                    "finish_reason": "length",
                    "message": {
                        "reasoning_content": "Partial reasoning",
                        "content": "",
                    },
                }],
                "usage": {
                    "completion_tokens": 32,
                    "completion_tokens_details": {
                        "reasoning_tokens": 32,
                    },
                },
            })

        config = step()
        writer_token = trace_writer.set(write)
        enabled_token = capture_enabled.set(True)
        target_token = inference_target.set(
            InferenceTarget(chunk_index=0)
        )

        try:
            async with httpx.AsyncClient(
                transport=httpx.MockTransport(handler)
            ) as client:
                with self.assertRaisesRegex(
                    RuntimeError, "exceeded max_tokens"
                ):
                    await run_inference(
                        config,
                        lambda: chat_completion(
                            client,
                            "Boundary prompt",
                            config,
                            stream=False,
                        ),
                    )
        finally:
            inference_target.reset(target_token)
            capture_enabled.reset(enabled_token)
            trace_writer.reset(writer_token)

        self.assertEqual(len(records), 1)
        record = records[0]

        self.assertEqual(record["status"], "failed")
        self.assertEqual(record["chunk_index"], 0)
        self.assertEqual(
            record["reasoning_text"],
            "Partial reasoning",
        )
        self.assertEqual(record["answer_text"], "")
        self.assertEqual(record["reasoning_tokens"], 32)
        self.assertEqual(record["finish_reason"], "length")

    async def test_cancellation_dispatches_partial_record(self):
        records = []

        async def write(record):
            records.append(record)

        async def operation():
            capture = inference_capture.get()
            self.assertIsNotNone(capture)

            capture.record_request(
                "Cancelled request prompt",
                {"model": "synthetic-test-model", "stream": True},
            )
            capture.consume_stream_packet({
                "choices": [{
                    "delta": {
                        "reasoning_content": "Before cancellation",
                    },
                }],
            })
            raise asyncio.CancelledError()

        writer_token = trace_writer.set(write)
        enabled_token = capture_enabled.set(True)
        target_token = inference_target.set(
            InferenceTarget(event_index=9)
        )

        try:
            with self.assertRaises(asyncio.CancelledError):
                await run_inference(
                    step("annotate"), operation
                )
        finally:
            inference_target.reset(target_token)
            capture_enabled.reset(enabled_token)
            trace_writer.reset(writer_token)

        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]["status"], "cancelled")
        self.assertEqual(records[0]["event_index"], 9)
        self.assertEqual(
            records[0]["reasoning_text"],
            "Before cancellation",
        )

    async def test_writer_failure_is_not_silenced(self):
        async def broken_writer(record):
            raise RuntimeError("Synthetic trace storage failure")

        async def operation():
            capture = inference_capture.get()
            capture.record_request(
                "Prompt before storage failure",
                {"model": "synthetic-test-model"},
            )
            return "Answer"

        writer_token = trace_writer.set(broken_writer)
        enabled_token = capture_enabled.set(True)
        target_token = inference_target.set(
            InferenceTarget(chunk_index=2)
        )

        try:
            with self.assertRaisesRegex(
                RuntimeError,
                "Synthetic trace storage failure",
            ):
                await run_inference(step(), operation)
        finally:
            inference_target.reset(target_token)
            capture_enabled.reset(enabled_token)
            trace_writer.reset(writer_token)

        self.assertIsNone(inference_capture.get())
        self.assertIsNone(inference_attempt.get())

    def test_request_metadata_rejects_reuse_and_secrets(self):
        capture = ChatResponseCapture()

        capture.record_request(
            "Original prompt",
            {
                "model": "synthetic-test-model",
                "max_tokens": 32,
                "api_key": "do-not-store",
                "base_url": "http://sensitive.invalid",
                "messages": [
                    {"role": "user", "content": "duplicate prompt"},
                ],
            },
        )

        self.assertEqual(
            capture.prompt_text,
            "Original prompt",
        )
        self.assertEqual(
            capture.request_settings,
            {
                "model": "synthetic-test-model",
                "max_tokens": 32,
            },
        )

        with self.assertRaisesRegex(
            RuntimeError, "multiple provider requests"
        ):
            capture.record_request(
                "Second prompt",
                {"model": "synthetic-test-model"},
            )


if __name__ == "__main__":
    unittest.main()
