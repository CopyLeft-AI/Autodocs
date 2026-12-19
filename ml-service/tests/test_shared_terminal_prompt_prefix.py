"""Regression tests for the opt-in shared terminal prompt prefix."""
import asyncio
import json

import httpx
import pytest

import model0
import model1
from config import StepConfig
from terminal_prompt_prefix import (
    COMMON_PREFIX,
    ENV_NAME,
    shared_terminal_prefix_enabled,
)


def inputs():
    chunks = [
        model0.Chunk(
            "1.0",
            '<user_input timestamp="1.0">ls</user_input>',
        )
    ]
    package = {
        "target_idxs": [0],
        "target_events": ["<event><user_input>ls</user_input></event>"],
        "neighbor_info": [],
        "currDepth": 0,
    }
    return chunks, package


def test_default_prompts_are_unchanged(monkeypatch):
    monkeypatch.delenv(ENV_NAME, raising=False)
    chunks, package = inputs()

    raw = model0.build_prompt(chunks, 0)
    expected = (
        "<|im_start|>user<|im_sep|>"
        + model0.SYSTEM_PROMPT
        + "\n\n### CONTEXT (Previous Events):\n"
        + "No previous context available.\n\n"
        + "### TARGET LINE (Extract and Classify THIS Timestamp):\n"
        + chunks[0].text
        + "<|im_end|><|im_start|>assistant<|im_sep|>"
    )

    assert raw == expected

    instruction = model1.build_instruction(package, 9)
    assert instruction.startswith("<task>\n")
    assert model1.FEWSHOTS_BLOCK in instruction
    assert "≤9 words" in instruction
    assert not instruction.startswith(COMMON_PREFIX)


def test_same_content_prefix_when_enabled(monkeypatch):
    monkeypatch.setenv(ENV_NAME, "1")
    chunks, package = inputs()

    raw = model0.build_prompt(chunks, 0)
    instruction = model1.build_instruction(package)

    model0_content = raw.removeprefix("<|im_start|>user<|im_sep|>")

    assert model0_content.startswith(COMMON_PREFIX + "\n\n")
    assert instruction.startswith(COMMON_PREFIX + "\n\n")
    assert model0.SYSTEM_PROMPT in model0_content
    assert "<task>" in instruction

    assert model0_content[:len(COMMON_PREFIX)] == instruction[:len(COMMON_PREFIX)]


@pytest.mark.parametrize("value", ["yes", "true", "garbage"])
def test_invalid_opt_in_is_rejected(monkeypatch, value):
    monkeypatch.setenv(ENV_NAME, value)
    with pytest.raises(ValueError, match=ENV_NAME):
        shared_terminal_prefix_enabled()


def test_llamacpp_request_payloads_contain_shared_prefix(monkeypatch):
    monkeypatch.setenv(ENV_NAME, "1")
    chunks, package = inputs()
    raw = model0.build_prompt(chunks, 0)
    instruction = model1.build_instruction(package)

    requests = []

    def handler(request):
        body = json.loads(request.content)
        requests.append((request.url.path, body))

        if request.url.path == "/v1/chat/completions" and body["stream"] is False:
            return httpx.Response(
                200, json={"choices": [{"finish_reason": "stop", "message": {"content": "old event"}}]}
            )

        if request.url.path == "/v1/chat/completions" and body["stream"] is True:
            content = (
                "<think>Inspect command.</think>\n"
                '{"annotation":"List directory contents","depth":0}'
            )
            packet = json.dumps({
                "choices": [{"delta": {"content": content}}]
            })
            return httpx.Response(
                200,
                text=f"data: {packet}\n\ndata: [DONE]\n\n",
                headers={"content-type": "text/event-stream"},
            )

        raise AssertionError(f"Unexpected endpoint: {request.url.path}")

    async def perform_requests():
        async with httpx.AsyncClient(
            transport=httpx.MockTransport(handler)
        ) as client:
            boundary_step = StepConfig(
                "boundaries", "llamacpp", "model0", "http://llama.test"
            )
            annotation_step = StepConfig(
                "annotate", "llamacpp", "annotator", "http://llama.test"
            )

            boundary_result = await model0._classify_chunk_once(
                client, raw, boundary_step, defer_long_retries=False
            )
            annotation_result = await model1._generate_once(
                client, instruction, annotation_step,
                defer_long_retries=False
            )
            return boundary_result, annotation_result

    boundary_result, annotation_result = asyncio.run(perform_requests())

    assert boundary_result == "old event"
    assert '"annotation"' in annotation_result

    assert requests[0][0] == "/v1/chat/completions"
    assert requests[0][1]["stream"] is False
    prefix = "<|im_start|>user<|im_sep|>"
    suffix = "<|im_end|><|im_start|>assistant<|im_sep|>"
    assert requests[0][1]["messages"] == [
        {"role": "user", "content": raw[len(prefix):-len(suffix)]}
    ]

    assert requests[1][0] == "/v1/chat/completions"
    assert requests[1][1]["stream"] is True
    assert requests[1][1]["messages"] == [
        {"role": "user", "content": instruction}
    ]

    assert requests[0][1]["messages"][0]["content"].startswith(
        COMMON_PREFIX
    )
    assert requests[1][1]["messages"][0]["content"].startswith(
        COMMON_PREFIX
    )
