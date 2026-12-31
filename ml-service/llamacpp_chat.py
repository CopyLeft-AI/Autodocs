"""Shared OpenAI-compatible llama.cpp chat-completions client.

Model 0 uses non-streaming classification, Model 1 uses streamed
annotations. This module owns the common endpoint and response parsing.

Callers must pass message content without manually inserted chat
role delimiters: llama.cpp applies the model's chat template.
"""

import json
from urllib.parse import urlsplit

import httpx

from config import StepConfig
from inference_retry import AnswerCutOff, IncompleteInferenceResponse
from inference_trace import ChatResponseCapture, inference_capture
import prompt_head


def _endpoint(base_url: str) -> str:
    base = base_url.rstrip("/")
    parsed = urlsplit(base)

    if (
        parsed.scheme not in ("http", "https")
        or not parsed.hostname
        or parsed.query
        or parsed.fragment
        or parsed.username
        or parsed.password
    ):
        raise ValueError("Invalid llama.cpp API base URL")

    if parsed.path.endswith("/chat/completions"):
        raise ValueError(
            "Configure the API base URL, not the completion endpoint"
        )

    if base.endswith("/v1"):
        return f"{base}/chat/completions"

    return f"{base}/v1/chat/completions"


def _timeout(seconds: float) -> httpx.Timeout:
    return httpx.Timeout(
        connect=30.0,
        read=seconds,
        write=120.0,
        pool=30.0,
    )


class AnswerTooLong(AnswerCutOff):
    """The model reached max_tokens; `partial` is what it wrote until then."""

    def __init__(self, partial: str = "") -> None:
        super().__init__("llama.cpp response exceeded max_tokens")
        self.partial = partial.rsplit("</think>", 1)[-1]
        self.thinking_ended = "</think>" in partial


async def chat_completion(
    client: httpx.AsyncClient,
    prompt: str,
    step: StepConfig,
    *,
    stream: bool,
    capture: ChatResponseCapture | None = None,
) -> str:
    """Return a chat response, rejecting truncation and incomplete streams."""
    if step.backend != "llamacpp":
        raise ValueError("Shared llama.cpp client requires llamacpp backend")

    if capture is None:
        capture = inference_capture.get()

    url = _endpoint(step.base_url)
    await prompt_head.prepare(client, url.removesuffix("/v1/chat/completions"), prompt, step)

    payload = {
        "model": step.model,
        "messages": [{"role": "user", "content": prompt}],
        "stream": stream,
        "temperature": 0.0,
        # llama.cpp counts thinking and answer against the same limit.
        "max_tokens": step.output_tokens,
        # A penalty also hits what stands in the prompt, so the model may not
        # repeat the very keys and numbers it has to copy ("22" became "12").
        "repeat_penalty": 1.2 if stream and step.prompt_style == "trained" else 1.0,
    }

    payload["chat_template_kwargs"] = {"enable_thinking": step.allow_thinking}
    if step.allow_thinking:
        # Builds before b9982 only read the thinking_* name from a request.
        payload["reasoning_budget_tokens"] = step.thinking_budget
        payload["thinking_budget_tokens"] = step.thinking_budget
    else:
        payload["reasoning_effort"] = "none"

    if not stream:
        # Preserve Model 0's greedy decoding settings.
        payload["top_k"] = 1
        payload["top_p"] = 1.0

        if capture is not None:
            capture.record_request(prompt, payload)

        response = await client.post(
            url,
            json=payload,
            timeout=_timeout(step.timeout_seconds),
        )
        response.raise_for_status()

        data = response.json()
        if capture is not None:
            capture.consume_nonstream(data)
        choices = data.get("choices") if isinstance(data, dict) else None

        if not isinstance(choices, list) or not choices:
            raise RuntimeError("llama.cpp returned no chat choices")

        choice = choices[0]
        if not isinstance(choice, dict):
            raise RuntimeError("llama.cpp returned invalid chat choice")

        if choice.get("finish_reason") == "length":
            message = choice.get("message")
            partial = message.get("content") if isinstance(message, dict) else None
            raise AnswerTooLong(partial if isinstance(partial, str) else "")

        message = choice.get("message")
        content = (
            message.get("content")
            if isinstance(message, dict)
            else None
        )

        if isinstance(content, str):
            # Some templates leave the thinking inside the content. Model 0
            # looks for the word "new", so it must only see the answer.
            content = content.rsplit("</think>", 1)[-1]

        if not isinstance(content, str) or not content.strip():
            raise RuntimeError("llama.cpp returned no chat text")

        return content.strip()

    # Without this, a streamed response carries no token counts.
    payload["stream_options"] = {"include_usage": True}

    if capture is not None:
        capture.record_request(prompt, payload)

    chunks: list[str] = []
    finished = False
    truncated = False

    async with client.stream(
        "POST",
        url,
        json=payload,
        timeout=_timeout(step.timeout_seconds),
    ) as response:
        if response.is_error:
            await response.aread()
        response.raise_for_status()

        async for line in response.aiter_lines():
            if not line.startswith("data:"):
                continue

            data = line[5:].strip()

            if data == "[DONE]":
                finished = True
                break

            if not data:
                continue

            packet = json.loads(data)
            if capture is not None:
                capture.consume_stream_packet(packet)
            choices = (
                packet.get("choices")
                if isinstance(packet, dict)
                else None
            )

            if not isinstance(choices, list):
                raise RuntimeError("llama.cpp returned invalid SSE choices")

            for choice in choices:
                if not isinstance(choice, dict):
                    raise RuntimeError("llama.cpp returned invalid SSE choice")

                reason = choice.get("finish_reason")

                if reason is not None:
                    finished = True
                if reason == "length":
                    truncated = True

                delta = choice.get("delta")
                content = (
                    delta.get("content")
                    if isinstance(delta, dict)
                    else None
                )

                if isinstance(content, str):
                    chunks.append(content)

    if truncated:
        raise AnswerTooLong("".join(chunks))

    if not finished:
        raise IncompleteInferenceResponse(
            "llama.cpp closed the chat stream without a completion marker"
        )

    return "".join(chunks)
