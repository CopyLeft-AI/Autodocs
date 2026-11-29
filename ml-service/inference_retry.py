"""Retry one provider operation, including reading its response."""
import asyncio
from collections.abc import Awaitable, Callable
from contextvars import ContextVar
from time import monotonic
from typing import TypeVar
from uuid import uuid4

import httpx

from cloudtemple import parse_retry_after_seconds
from config import StepConfig

T = TypeVar("T")
TRANSIENT_STATUS = (429, 500, 502, 503, 504)
Observer = Callable[[str, str], Awaitable[None]]
observer: ContextVar[Observer | None] = ContextVar("inference_observer", default=None)
subject: ContextVar[str] = ContextVar("inference_subject", default="")
checkpoint: ContextVar[Callable[[], Awaitable[None]] | None] = ContextVar(
    "inference_checkpoint", default=None
)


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
    request = f"{step.step} · {step.backend} · {step.model} · request {uuid4().hex[:8]}"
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
        try:
            result = await operation()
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
