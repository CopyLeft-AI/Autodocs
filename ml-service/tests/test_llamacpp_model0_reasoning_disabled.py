import asyncio
import json

import httpx

from config import StepConfig
from llamacpp_chat import chat_completion


def test_both_models_ask_for_no_reasoning_by_default():
    captured = []

    def handler(request):
        assert request.method == "POST"
        assert request.url.path == "/v1/chat/completions"

        payload = json.loads(request.content)
        captured.append(payload)

        if payload["stream"]:
            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text=(
                    'data: {"choices":[{"delta":{"content":"ok"},'
                    '"finish_reason":"stop"}]}\n\n'
                    'data: [DONE]\n\n'
                ),
            )

        return httpx.Response(
            200,
            json={
                "choices": [{
                    "message": {"content": "1760000000.200 new event"},
                    "finish_reason": "stop",
                }]
            },
        )

    step = StepConfig(
        step="boundaries",
        backend="llamacpp",
        base_url="http://127.0.0.1:18080",
        model="synthetic-test-model",
        max_tokens=32,
        timeout_seconds=15.0,
    )

    async def run():
        async with httpx.AsyncClient(
            transport=httpx.MockTransport(handler)
        ) as client:
            result0 = await chat_completion(
                client, "Synthetic boundary classification", step,
                stream=False,
            )
            result1 = await chat_completion(
                client, "Synthetic annotation", step,
                stream=True,
            )

        assert result0 == "1760000000.200 new event"
        assert result1 == "ok"

    asyncio.run(run())

    assert len(captured) == 2
    model0, model1 = captured

    assert model0["stream"] is False
    assert model0["max_tokens"] == 32
    assert model0["reasoning_effort"] == "none"
    assert model0["chat_template_kwargs"] == {
        "enable_thinking": False
    }
    assert model0["repeat_penalty"] == 1.0
    assert model0["top_k"] == 1
    assert model0["top_p"] == 1.0

    assert model1["stream"] is True
    assert model1["reasoning_effort"] == "none"
    assert model1["chat_template_kwargs"] == {"enable_thinking": False}
    assert model1["repeat_penalty"] == 1.2

    assert model0["messages"][0]["role"] == "user"
    assert model1["messages"][0]["role"] == "user"
