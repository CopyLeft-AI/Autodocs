"""Job-scoped inference trace dispatch, isolated by ContextVar.

Only private JobStore files receive complete prompts and responses.
The normal job status and timeline remain unchanged.
"""

from contextlib import asynccontextmanager
from typing import AsyncIterator

from inference_retry import trace_writer
from inference_trace import capture_enabled
from job_store import JobStore


class TracePersistenceError(RuntimeError):
    """An inference attempt could not be durably stored."""


def contains_trace_persistence_error(error: BaseException) -> bool:
    """Find storage failures also inside nested ExceptionGroups.

    Concurrent model operations can propagate errors as an
    ExceptionGroup rather than as a direct exception.
    Such failures must never permit trace export finalization.
    """
    if isinstance(error, TracePersistenceError):
        return True

    if isinstance(error, BaseExceptionGroup):
        return any(
            contains_trace_persistence_error(child)
            for child in error.exceptions
        )

    return False


@asynccontextmanager
async def record_job_inference(
    store: JobStore,
    job_id: str,
) -> AsyncIterator[None]:
    """Record all llama.cpp attempts started within this job context.

    Each model attempt writes independently via run_inference().
    Concurrent jobs have distinct writers because ContextVars follow
    their respective asyncio task contexts.
    """

    async def write_trace(record: dict[str, object]) -> None:
        try:
            await store.write_inference_trace(job_id, record)
        except (OSError, ValueError) as error:
            raise TracePersistenceError(
                "Could not persist private inference trace"
            ) from error

    writer_token = trace_writer.set(write_trace)
    capture_token = capture_enabled.set(True)

    try:
        yield
    finally:
        capture_enabled.reset(capture_token)
        trace_writer.reset(writer_token)
