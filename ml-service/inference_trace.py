"""Collect provider-supplied chat output without guessing missing data.

The collector does not persist data, log prompts, or perform inference.
It can be used for completed responses and partial streaming responses.

Thinking text is provider-supplied output, not a guaranteed explanation of
the model's decision. Token counts are recorded only when supplied.
"""

from __future__ import annotations

from contextvars import ContextVar


def _counter(value: object) -> int | None:
    """Return a non-negative integer counter, never coercing other types."""
    if type(value) is int and value >= 0:
        return value
    return None


class ChatResponseCapture:
    """Collect answer, reasoning, finish reason and usage from llama.cpp.

    One instance represents exactly one provider attempt. Never reuse an
    instance across retries or independent model requests.
    """

    def __init__(self) -> None:
        self._answer_parts: list[str] = []
        self._reasoning_parts: list[str] = []
        self._answer_seen = False
        self._reasoning_seen = False
        self._finish_reason: str | None = None
        self._usage: dict | None = None
        self.prompt_text: str | None = None
        self.request_settings: dict[str, object] = {}
        self.thinking_enabled = False

    def record_request(
        self,
        prompt: str,
        payload: dict[str, object],
    ) -> None:
        """Record the exact user-message content sent to llama.cpp.

        Retain generation settings, never request headers, credentials,
        URLs or duplicate message bodies.
        """
        if self.prompt_text is not None:
            raise RuntimeError(
                "One capture cannot contain multiple provider requests"
            )

        self.prompt_text = prompt

        allowed = (
            "model",
            "stream",
            "temperature",
            "max_tokens",
            "repeat_penalty",
            "reasoning_effort",
            "chat_template_kwargs",
            "reasoning_budget_tokens",
            "thinking_budget_tokens",
            "top_k",
            "top_p",
        )

        self.request_settings = {
            key: payload[key]
            for key in allowed
            if key in payload
        }

        kwargs = payload.get("chat_template_kwargs")
        self.thinking_enabled = (
            isinstance(kwargs, dict)
            and kwargs.get("enable_thinking") is True
        )

    def _record_message(self, message: object) -> None:
        if not isinstance(message, dict):
            return

        answer = message.get("content")
        if isinstance(answer, str):
            self._answer_seen = True
            self._answer_parts.append(answer)

        # Supported response conventions. Use at most one reasoning field
        # per message, so aliases never duplicate the same text.
        for key in ("reasoning_content", "reasoning", "thinking"):
            reasoning = message.get(key)
            if isinstance(reasoning, str):
                self._reasoning_seen = True
                self._reasoning_parts.append(reasoning)
                break

    def _consume(self, packet: object, message_key: str) -> None:
        if not isinstance(packet, dict):
            return

        usage = packet.get("usage")
        if isinstance(usage, dict):
            self._usage = dict(usage)

        choices = packet.get("choices")
        if not isinstance(choices, list):
            return

        # Existing llama.cpp requests expect one choice.
        # Do not accidentally concatenate independent alternatives.
        for choice in choices:
            if not isinstance(choice, dict):
                continue

            index = choice.get("index", 0)
            if index != 0:
                continue

            finish = choice.get("finish_reason")
            if isinstance(finish, str):
                self._finish_reason = finish

            self._record_message(choice.get(message_key))

    def consume_nonstream(self, response: object) -> None:
        """Consume a regular /v1/chat/completions JSON response."""
        self._consume(response, "message")

    def consume_stream_packet(self, packet: object) -> None:
        """Consume one decoded SSE data packet, not the [DONE] marker."""
        self._consume(packet, "delta")

    def snapshot(self) -> dict[str, object]:
        """Produce JSON-compatible fields for an inference trace.

        Missing values remain None. No token counts are estimated from text.
        """
        usage = self._usage

        prompt_tokens = None
        reasoning_tokens = None
        completion_tokens = None
        total_tokens = None

        if usage is not None:
            prompt_tokens = _counter(usage.get("prompt_tokens"))
            completion_tokens = _counter(
                usage.get("completion_tokens")
            )
            total_tokens = _counter(usage.get("total_tokens"))
            reasoning_tokens = _counter(
                usage.get("reasoning_tokens")
            )

            details = usage.get("completion_tokens_details")
            if reasoning_tokens is None and isinstance(details, dict):
                reasoning_tokens = _counter(
                    details.get("reasoning_tokens")
                )

        return {
            "reasoning_text": (
                "".join(self._reasoning_parts)
                if self._reasoning_seen else None
            ),
            "answer_text": (
                "".join(self._answer_parts)
                if self._answer_seen else None
            ),
            "finish_reason": self._finish_reason,
            "prompt_tokens": prompt_tokens,
            "reasoning_tokens": reasoning_tokens,
            "completion_tokens": completion_tokens,
            "total_tokens": total_tokens,
            "response_usage": dict(usage) if usage is not None else None,
        }


# The job runner will enable capture only when trace recording is ready.
# Defaults remain off to preserve current inference behavior.
capture_enabled: ContextVar[bool] = ContextVar(
    "inference_capture_enabled", default=False
)

# A distinct ChatResponseCapture is allocated for each provider attempt.
inference_capture: ContextVar[ChatResponseCapture | None] = ContextVar(
    "inference_response_capture", default=None
)
