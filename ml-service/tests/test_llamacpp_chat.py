"""Contract tests for the unified llama.cpp chat endpoint."""

import asyncio
import json

import httpx
import pytest

from config import StepConfig
from inference_retry import IncompleteInferenceResponse
from llamacpp_chat import chat_completion


def make_step(step_id="boundaries", base_url="http://llama.test"):
    return StepConfig(
        step=step_id,
        backend="llamacpp",
        model="model0" if step_id == "boundaries" else "model1",
        base_url=base_url,
        max_tokens=25,
        timeout_seconds=30,
    )


def call(step, prompt, *, stream, handler):
    async def perform():
        async with httpx.AsyncClient(
            transport=httpx.MockTransport(handler)
        ) as client:
            return await chat_completion(
                client, prompt, step, stream=stream
            )

    return asyncio.run(perform())


def test_boundary_uses_v1_chat_without_streaming():
    def handler(request):
        assert request.url.path == "/v1/chat/completions"
        body = json.loads(request.content)
        assert body["model"] == "model0"
        assert body["stream"] is False
        assert body["messages"] == [
            {"role": "user", "content": "boundary prompt"}
        ]
        assert body["top_k"] == 1
        assert body["repeat_penalty"] == 1.0
        return httpx.Response(
            200,
            json={
                "choices": [{
                    "finish_reason": "stop",
                    "message": {"content": "new event"},
                }]
            },
        )

    answer = call(
        make_step(), "boundary prompt",
        stream=False, handler=handler,
    )
    assert answer == "new event"


def test_annotation_stream_uses_same_v1_endpoint():
    def handler(request):
        assert request.url.path == "/v1/chat/completions"
        body = json.loads(request.content)
        assert body["model"] == "model1"
        assert body["stream"] is True
        assert body["repeat_penalty"] == 1.2
        assert body["messages"][0]["content"] == "annotation prompt"
        return httpx.Response(
            200,
            text=(
                'data: {"choices":[{"delta":{"content":"Hello "},'
                '"finish_reason":null}]}\n\n'
                'data: {"choices":[{"delta":{"content":"world"},'
                '"finish_reason":"stop"}]}\n\n'
                'data: [DONE]\n\n'
            ),
            headers={"content-type": "text/event-stream"},
        )

    answer = call(
        make_step("annotate", "http://llama.test/v1/"),
        "annotation prompt",
        stream=True, handler=handler,
    )
    assert answer == "Hello world"


def test_truncated_response_is_rejected():
    def handler(request):
        return httpx.Response(
            200,
            json={
                "choices": [{
                    "finish_reason": "length",
                    "message": {"content": "partial"},
                }]
            },
        )

    with pytest.raises(RuntimeError, match="max_tokens"):
        call(make_step(), "prompt", stream=False, handler=handler)


def test_incomplete_stream_is_rejected():
    def handler(request):
        return httpx.Response(
            200,
            text=(
                'data: {"choices":[{"delta":{"content":"partial"},'
                '"finish_reason":null}]}\n\n'
            ),
            headers={"content-type": "text/event-stream"},
        )

    with pytest.raises(IncompleteInferenceResponse):
        call(
            make_step("annotate"), "prompt",
            stream=True, handler=handler,
        )


def test_empty_chat_response_is_rejected():
    def handler(request):
        return httpx.Response(200, json={"choices": []})

    with pytest.raises(RuntimeError, match="no chat choices"):
        call(make_step(), "prompt", stream=False, handler=handler)


def test_stream_truncation_is_rejected():
    def handler(request):
        return httpx.Response(
            200,
            text=(
                'data: {"choices":[{"delta":{"content":"partial"},'
                '"finish_reason":"length"}]}\n\n'
                'data: [DONE]\n\n'
            ),
            headers={"content-type": "text/event-stream"},
        )

    with pytest.raises(RuntimeError, match="max_tokens"):
        call(
            make_step("annotate"),
            "prompt",
            stream=True,
            handler=handler,
        )


@pytest.mark.parametrize("stream", [False, True])
def test_http_failures_propagate(stream):
    def handler(request):
        return httpx.Response(
            503,
            json={"error": "temporarily unavailable"},
        )

    with pytest.raises(httpx.HTTPStatusError):
        call(
            make_step(),
            "prompt",
            stream=stream,
            handler=handler,
        )


@pytest.mark.parametrize(
    "base_url",
    [
        "",
        "ftp://llama.test",
        "http://user:password@llama.test",
        "http://llama.test/v1/chat/completions",
    ],
)
def test_invalid_endpoint_urls_are_rejected(base_url):
    with pytest.raises(
        ValueError,
        match="base URL|completion endpoint",
    ):
        asyncio.run(
            chat_completion(
                None,
                "prompt",
                make_step(base_url=base_url),
                stream=False,
            )
        )


def test_empty_chat_message_is_rejected():
    def handler(request):
        return httpx.Response(
            200,
            json={
                "choices": [{
                    "finish_reason": "stop",
                    "message": {"content": "   "},
                }]
            },
        )

    with pytest.raises(RuntimeError, match="no chat text"):
        call(
            make_step(),
            "prompt",
            stream=False,
            handler=handler,
        )
