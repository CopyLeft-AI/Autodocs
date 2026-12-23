"""Verify optional capture against simulated llama.cpp HTTP responses."""

import json
import unittest

import httpx

from config import StepConfig
from inference_retry import IncompleteInferenceResponse
from inference_trace import ChatResponseCapture
from llamacpp_chat import chat_completion


def step():
    return StepConfig(
        step="boundaries",
        backend="llamacpp",
        base_url="http://llama.invalid:18080",
        model="synthetic-test-model",
        max_tokens=32,
        timeout_seconds=30.0,
    )


class LlamaCppCaptureIntegrationTests(unittest.IsolatedAsyncioTestCase):
    async def test_model0_nonstream_capture_preserves_hotfix(self):
        requests = []

        def handler(request):
            payload = json.loads(request.content)
            requests.append(payload)
            return httpx.Response(200, json={
                "choices": [{
                    "index": 0,
                    "finish_reason": "stop",
                    "message": {
                        "content": "  1760000000.200 new event  ",
                        "reasoning_content": "",
                    },
                }],
                "usage": {
                    "prompt_tokens": 400,
                    "completion_tokens": 17,
                    "total_tokens": 417,
                },
            })

        capture = ChatResponseCapture()

        async with httpx.AsyncClient(
            transport=httpx.MockTransport(handler)
        ) as client:
            result = await chat_completion(
                client, "Synthetic boundary prompt", step(),
                stream=False, capture=capture,
            )

        self.assertEqual(result, "1760000000.200 new event")
        self.assertEqual(len(requests), 1)
        self.assertEqual(requests[0]["reasoning_effort"], "none")
        self.assertEqual(
            requests[0]["chat_template_kwargs"],
            {"enable_thinking": False},
        )
        self.assertEqual(requests[0]["max_tokens"], 32)
        self.assertEqual(requests[0]["top_k"], 1)
        self.assertEqual(requests[0]["top_p"], 1.0)

        snapshot = capture.snapshot()
        self.assertEqual(
            snapshot["answer_text"],
            "  1760000000.200 new event  ",
        )
        self.assertEqual(snapshot["reasoning_text"], "")
        self.assertEqual(snapshot["completion_tokens"], 17)
        self.assertEqual(snapshot["finish_reason"], "stop")

    async def test_model0_truncation_retains_partial_response(self):
        def handler(request):
            return httpx.Response(200, json={
                "choices": [{
                    "finish_reason": "length",
                    "message": {
                        "reasoning_content": "Incomplete reasoning",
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

        capture = ChatResponseCapture()

        async with httpx.AsyncClient(
            transport=httpx.MockTransport(handler)
        ) as client:
            with self.assertRaisesRegex(
                RuntimeError, "exceeded max_tokens"
            ):
                await chat_completion(
                    client, "Synthetic boundary prompt", step(),
                    stream=False, capture=capture,
                )

        snapshot = capture.snapshot()
        self.assertEqual(
            snapshot["reasoning_text"],
            "Incomplete reasoning",
        )
        self.assertEqual(snapshot["answer_text"], "")
        self.assertEqual(snapshot["reasoning_tokens"], 32)
        self.assertEqual(snapshot["finish_reason"], "length")

    async def test_model1_stream_capture_separates_reasoning(self):
        requests = []

        packets = [
            {
                "choices": [{
                    "index": 0,
                    "delta": {"reasoning_content": "Inspect "},
                }],
            },
            {
                "choices": [{
                    "index": 0,
                    "delta": {"reasoning_content": "the command."},
                }],
            },
            {
                "choices": [{
                    "index": 0,
                    "delta": {"content": '{"depth": 0, '},
                }],
            },
            {
                "choices": [{
                    "index": 0,
                    "delta": {
                        "content": '"annotation": "List files"}',
                    },
                    "finish_reason": "stop",
                }],
            },
            {
                "choices": [],
                "usage": {
                    "prompt_tokens": 100,
                    "completion_tokens": 70,
                    "total_tokens": 170,
                    "completion_tokens_details": {
                        "reasoning_tokens": 45,
                    },
                },
            },
        ]

        lines = [
            "data: " + json.dumps(packet)
            for packet in packets
        ]
        body = "\n\n".join(lines) + "\n\ndata: [DONE]\n\n"

        def handler(request):
            payload = json.loads(request.content)
            requests.append(payload)
            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text=body,
            )

        capture = ChatResponseCapture()

        async with httpx.AsyncClient(
            transport=httpx.MockTransport(handler)
        ) as client:
            result = await chat_completion(
                client, "Synthetic annotation prompt", step(),
                stream=True, capture=capture,
            )

        self.assertEqual(
            result,
            '{"depth": 0, "annotation": "List files"}',
        )
        self.assertEqual(len(requests), 1)
        self.assertTrue(requests[0]["stream"])
        self.assertEqual(requests[0]["repeat_penalty"], 1.2)
        self.assertEqual(requests[0]["reasoning_effort"], "none")
        self.assertEqual(
            requests[0]["chat_template_kwargs"],
            {"enable_thinking": False},
        )

        snapshot = capture.snapshot()
        self.assertEqual(
            snapshot["reasoning_text"],
            "Inspect the command.",
        )
        self.assertEqual(snapshot["answer_text"], result)
        self.assertEqual(snapshot["reasoning_tokens"], 45)
        self.assertEqual(snapshot["finish_reason"], "stop")

    async def test_truncated_stream_keeps_partial_text(self):
        packets = [
            {
                "choices": [{
                    "delta": {"reasoning_content": "Partial reasoning"},
                }],
            },
            {
                "choices": [{
                    "delta": {"content": "Partial answer"},
                    "finish_reason": "length",
                }],
            },
        ]

        body = (
            "\n\n".join(
                "data: " + json.dumps(packet)
                for packet in packets
            )
            + "\n\ndata: [DONE]\n\n"
        )

        def handler(request):
            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text=body,
            )

        capture = ChatResponseCapture()

        async with httpx.AsyncClient(
            transport=httpx.MockTransport(handler)
        ) as client:
            with self.assertRaisesRegex(
                RuntimeError, "exceeded max_tokens"
            ):
                await chat_completion(
                    client, "Prompt", step(),
                    stream=True, capture=capture,
                )

        snapshot = capture.snapshot()
        self.assertEqual(
            snapshot["reasoning_text"],
            "Partial reasoning",
        )
        self.assertEqual(snapshot["answer_text"], "Partial answer")
        self.assertEqual(snapshot["finish_reason"], "length")

    async def test_unfinished_stream_keeps_partial_text(self):
        body = (
            'data: {"choices":[{"delta":'
            '{"reasoning_content":"Partial"}}]}\n\n'
        )

        def handler(request):
            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text=body,
            )

        capture = ChatResponseCapture()

        async with httpx.AsyncClient(
            transport=httpx.MockTransport(handler)
        ) as client:
            with self.assertRaises(IncompleteInferenceResponse):
                await chat_completion(
                    client, "Prompt", step(),
                    stream=True, capture=capture,
                )

        snapshot = capture.snapshot()
        self.assertEqual(snapshot["reasoning_text"], "Partial")
        self.assertIsNone(snapshot["answer_text"])
        self.assertIsNone(snapshot["finish_reason"])

    async def test_old_callers_need_no_capture_parameter(self):
        def handler(request):
            return httpx.Response(200, json={
                "choices": [{
                    "message": {"content": "old event"},
                    "finish_reason": "stop",
                }],
            })

        async with httpx.AsyncClient(
            transport=httpx.MockTransport(handler)
        ) as client:
            result = await chat_completion(
                client, "Prompt", step(), stream=False,
            )

        self.assertEqual(result, "old event")


if __name__ == "__main__":
    unittest.main()
