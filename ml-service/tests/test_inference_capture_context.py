"""Capture isolation across inference attempts and concurrent requests."""

import asyncio
import json
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx

from inference_retry import (
    inference_attempt,
    run_inference,
)
from inference_trace import (
    ChatResponseCapture,
    capture_enabled,
    inference_capture,
)
from llamacpp_chat import chat_completion


def step(retries=0):
    return SimpleNamespace(
        step="boundaries",
        backend="llamacpp",
        model="synthetic-model",
        base_url="http://llama.invalid:18080",
        max_tokens=32,
        timeout_seconds=30.0,
        request_retries=retries,
    )


class InferenceCaptureContextTests(unittest.IsolatedAsyncioTestCase):
    async def test_default_capture_disabled(self):
        async def operation():
            self.assertIsNotNone(inference_attempt.get())
            self.assertIsNone(inference_capture.get())
            return "unchanged"

        self.assertEqual(
            await run_inference(step(), operation),
            "unchanged",
        )
        self.assertIsNone(inference_capture.get())

    async def test_model0_automatically_captures_response(self):
        def handler(request):
            payload = json.loads(request.content)
            self.assertEqual(payload["reasoning_effort"], "none")
            self.assertEqual(
                payload["chat_template_kwargs"],
                {"enable_thinking": False},
            )
            return httpx.Response(200, json={
                "choices": [{
                    "finish_reason": "stop",
                    "message": {
                        "content": "1760000000.200 new event",
                    },
                }],
                "usage": {
                    "completion_tokens": 17,
                },
            })

        enabled_token = capture_enabled.set(True)
        try:
            async with httpx.AsyncClient(
                transport=httpx.MockTransport(handler)
            ) as client:
                async def operation():
                    response = await chat_completion(
                        client,
                        "Synthetic boundary prompt",
                        step(),
                        stream=False,
                    )
                    capture = inference_capture.get()
                    self.assertIsNotNone(capture)
                    return response, capture.snapshot()

                response, snapshot = await run_inference(
                    step(), operation
                )
        finally:
            capture_enabled.reset(enabled_token)

        self.assertEqual(response, "1760000000.200 new event")
        self.assertEqual(
            snapshot["answer_text"],
            "1760000000.200 new event",
        )
        self.assertEqual(snapshot["completion_tokens"], 17)
        self.assertIsNone(inference_capture.get())

    async def test_retry_uses_independent_captures(self):
        calls = 0
        observations = []

        def handler(request):
            nonlocal calls
            calls += 1

            if calls == 1:
                body = (
                    'data: {"choices":[{"delta":'
                    '{"reasoning_content":"Partial attempt one"}}]}'
                    '\n\n'
                )
            else:
                body = (
                    'data: {"choices":[{"delta":'
                    '{"content":"Second attempt answer"},'
                    '"finish_reason":"stop"}]}'
                    '\n\n'
                    'data: [DONE]\n\n'
                )

            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text=body,
            )

        enabled_token = capture_enabled.set(True)

        try:
            async with httpx.AsyncClient(
                transport=httpx.MockTransport(handler)
            ) as client:
                async def operation():
                    attempt = inference_attempt.get()
                    capture = inference_capture.get()
                    self.assertIsNotNone(attempt)
                    self.assertIsNotNone(capture)

                    try:
                        return await chat_completion(
                            client,
                            "Synthetic annotation prompt",
                            step(),
                            stream=True,
                        )
                    finally:
                        observations.append((
                            attempt.request_group_id,
                            attempt.attempt_no,
                            id(capture),
                            capture.snapshot(),
                        ))

                with patch(
                    "inference_retry.asyncio.sleep",
                    new_callable=AsyncMock,
                ) as sleep:
                    result = await run_inference(
                        step(retries=1), operation
                    )
                    sleep.assert_awaited_once_with(10.0)
        finally:
            capture_enabled.reset(enabled_token)

        self.assertEqual(result, "Second attempt answer")
        self.assertEqual(calls, 2)
        self.assertEqual(len(observations), 2)

        first, second = observations

        self.assertEqual(first[0], second[0])
        self.assertEqual([first[1], second[1]], [1, 2])
        self.assertNotEqual(first[2], second[2])

        self.assertEqual(
            first[3]["reasoning_text"],
            "Partial attempt one",
        )
        self.assertIsNone(first[3]["answer_text"])

        self.assertEqual(
            second[3]["answer_text"],
            "Second attempt answer",
        )
        self.assertIsNone(second[3]["reasoning_text"])

        self.assertIsNone(inference_capture.get())
        self.assertIsNone(inference_attempt.get())

    async def test_parallel_requests_keep_independent_capture(self):
        enabled_token = capture_enabled.set(True)

        try:
            async def operation():
                attempt = inference_attempt.get()
                capture = inference_capture.get()

                self.assertIsNotNone(attempt)
                self.assertIsNotNone(capture)

                capture.consume_nonstream({
                    "choices": [{
                        "message": {
                            "content": attempt.request_group_id,
                        },
                    }],
                })

                await asyncio.sleep(0)

                self.assertIs(
                    inference_capture.get(), capture
                )

                return (
                    attempt.request_group_id,
                    id(capture),
                    capture.snapshot()["answer_text"],
                )

            first, second = await asyncio.gather(
                run_inference(step(), operation),
                run_inference(step(), operation),
            )
        finally:
            capture_enabled.reset(enabled_token)

        self.assertNotEqual(first[0], second[0])
        self.assertNotEqual(first[1], second[1])
        self.assertEqual(first[0], first[2])
        self.assertEqual(second[0], second[2])
        self.assertIsNone(inference_capture.get())

    async def test_explicit_capture_still_takes_precedence(self):
        explicit = ChatResponseCapture()
        enabled_token = capture_enabled.set(True)

        def handler(request):
            return httpx.Response(200, json={
                "choices": [{
                    "message": {"content": "Explicit capture"},
                    "finish_reason": "stop",
                }],
            })

        try:
            async with httpx.AsyncClient(
                transport=httpx.MockTransport(handler)
            ) as client:
                async def operation():
                    automatic = inference_capture.get()
                    self.assertIsNotNone(automatic)

                    await chat_completion(
                        client, "Prompt", step(),
                        stream=False, capture=explicit,
                    )

                    self.assertIsNone(
                        automatic.snapshot()["answer_text"]
                    )

                await run_inference(step(), operation)
        finally:
            capture_enabled.reset(enabled_token)

        self.assertEqual(
            explicit.snapshot()["answer_text"],
            "Explicit capture",
        )


if __name__ == "__main__":
    unittest.main()
