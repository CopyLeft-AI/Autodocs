"""Retry one provider operation, including reading its response."""
import asyncio
from collections.abc import Awaitable, Callable
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import datetime, timezone
from time import monotonic
from typing import TypeVar
from uuid import uuid4

import httpx

from cloudtemple import parse_retry_after_seconds
from config import StepConfig
from inference_trace import (
    ChatResponseCapture,
    capture_enabled,
    inference_capture,
)

T = TypeVar("T")
TRANSIENT_STATUS = (429, 500, 502, 503, 504)
Observer = Callable[[str, str], Awaitable[None]]
observer: ContextVar[Observer | None] = ContextVar("inference_observer", default=None)
subject: ContextVar[str] = ContextVar("inference_subject", default="")


@dataclass(frozen=True, slots=True)
class InferenceTarget:
    """One zero-based source index for an inference operation."""

    chunk_index: int | None = None
    event_index: int | None = None

    def __post_init__(self) -> None:
        chunk = self.chunk_index
        event = self.event_index

        if (chunk is None) == (event is None):
            raise ValueError(
                "Exactly one inference target index is required"
            )

        value = chunk if chunk is not None else event

        if type(value) is not int or value < 0:
            raise ValueError(
                "Inference target index must be a non-negative integer"
            )


inference_target: ContextVar[InferenceTarget | None] = ContextVar(
    "inference_target", default=None
)


@dataclass(frozen=True, slots=True)
class InferenceAttempt:
    """Identity of one provider attempt within a logical request.

    Metadata only: prompts and responses must not enter job timeline logs.
    """

    request_group_id: str
    attempt_no: int
    model_step: str
    model_backend: str
    model_name: str
    subject: str
    chunk_index: int | None = None
    event_index: int | None = None


inference_attempt: ContextVar[InferenceAttempt | None] = ContextVar(
    "inference_attempt", default=None
)

# A future job-owned sink will persist records in PostgreSQL.
# By default no records are dispatched or stored.
TraceWriter = Callable[[dict[str, object]], Awaitable[None]]
trace_writer: ContextVar[TraceWriter | None] = ContextVar(
    "inference_trace_writer", default=None
)

checkpoint: ContextVar[Callable[[], Awaitable[None]] | None] = ContextVar(
    "inference_checkpoint", default=None
)


class AnswerCutOff(RuntimeError):
    """The model wrote until its limit. The caller uses what is there, or asks again."""


class IncompleteInferenceResponse(RuntimeError):
    """A provider connection ended before producing a complete response."""


def can_retry(error: Exception) -> bool:
    if isinstance(error, httpx.HTTPStatusError):
        return error.response.status_code in TRANSIENT_STATUS
    return isinstance(error, (
        httpx.NetworkError, httpx.TimeoutException, httpx.RemoteProtocolError,
        IncompleteInferenceResponse,
    ))


def error_detail(error: Exception) -> str:
    message = f"{type(error).__name__}: {error}"
    if isinstance(error, httpx.HTTPStatusError) and error.response.text:
        message += f"\nProvider response:\n{error.response.text}"
    return message


async def run_inference(step: StepConfig, operation: Callable[[], Awaitable[T]]) -> T:
    write = observer.get()
    wait_until_running = checkpoint.get()
    request_group_id = str(uuid4())
    request = f"{step.step} · {step.backend} · {step.model} · request {request_group_id[:8]}"
    if target := subject.get():
        request = f"{request} · {target}"
    total_attempts = 1 + step.request_retries
    for attempt in range(1, total_attempts + 1):
        if wait_until_running is not None:
            await wait_until_running()
        label = f"{request} · attempt {attempt}/{total_attempts}"
        if write is not None:
            await write("inference-start", label)
        started = monotonic()
        target = inference_target.get()
        attempt_token = inference_attempt.set(
            InferenceAttempt(
                request_group_id=request_group_id,
                attempt_no=attempt,
                model_step=step.step,
                model_backend=step.backend,
                model_name=step.model,
                subject=subject.get(),
                chunk_index=(
                    target.chunk_index if target is not None else None
                ),
                event_index=(
                    target.event_index if target is not None else None
                ),
            )
        )
        capture = (
            ChatResponseCapture() if capture_enabled.get() else None
        )
        capture_token = inference_capture.set(capture)
        started_at = datetime.now(timezone.utc).isoformat()
        status = "failed"
        attempt_error: BaseException | None = None

        try:
            try:
                result = await operation()
            except BaseException as caught:
                attempt_error = caught
                status = (
                    "cancelled"
                    if isinstance(caught, asyncio.CancelledError)
                    else "failed"
                )
                raise
            else:
                status = "completed"
            finally:
                inference_capture.reset(capture_token)
                inference_attempt.reset(attempt_token)

                writer = trace_writer.get()
                if writer is not None:
                    if capture is None:
                        raise RuntimeError(
                            "Trace writer requires capture_enabled"
                        )

                    # No provider request was started if no prompt was
                    # recorded. Do not invent a provider response.
                    if capture.prompt_text is not None:
                        record: dict[str, object] = {
                            "request_group_id": request_group_id,
                            "attempt_no": attempt,
                            "model_step": step.step,
                            "model_backend": step.backend,
                            "model_name": step.model,
                            "chunk_index": (
                                target.chunk_index
                                if target is not None else None
                            ),
                            "event_index": (
                                target.event_index
                                if target is not None else None
                            ),
                            "prompt_text": capture.prompt_text,
                            "request_settings": capture.request_settings,
                            "thinking_enabled": capture.thinking_enabled,
                            "status": status,
                            "error_text": (
                                f"{type(attempt_error).__name__}: "
                                f"{attempt_error}"
                                if attempt_error is not None else None
                            ),
                            "started_at": started_at,
                            "finished_at": (
                                datetime.now(timezone.utc).isoformat()
                            ),
                            **capture.snapshot(),
                        }

                        # A sink error must not silently discard the trace.
                        await writer(record)
        except AnswerCutOff:
            # Part of the normal work: if nothing can be done with it, the job itself says so.
            if write is not None:
                await write("inference-cut", (
                    f"{label} · stopped after {monotonic() - started:.2f} seconds at the limit of {step.output_tokens} tokens. "
                    "Its complete lines are used; what is missing is asked again."
                ))
            raise
        except Exception as error:
            detail = error_detail(error)
            if not can_retry(error) or attempt == total_attempts:
                if write is not None:
                    await write("inference-error", f"{label}\n{detail}")
                raise
            delay = 10.0 * 2 ** (attempt - 1)
            if isinstance(error, httpx.HTTPStatusError):
                delay = max(delay, parse_retry_after_seconds(
                    error.response.headers.get("Retry-After")
                ) or 0)
            if write is not None:
                await write("inference-retry", f"{label} · retry in {delay:g} seconds\n{detail}")
            await asyncio.sleep(delay)
        else:
            if write is not None:
                await write("inference-success", f"{label} · completed in {monotonic() - started:.2f} seconds")
            return result
    raise AssertionError("Inference attempt count must be positive")
