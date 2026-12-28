"""Authenticated, loopback-only export of private inference traces.

Never return private traces from the ordinary /jobs status API.
No token is shipped or generated automatically.
"""

from __future__ import annotations

import hmac
import ipaddress
import os
import re
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Request, Response

from job_store import JobStore, TraceExportNotReady
from private_trace_store import MAX_TRANSFER_BATCH


TOKEN_ENV = "AUTODOCS_TRACE_TRANSFER_TOKEN"
TOKEN_HEADER = "x-autodocs-trace-token"


def _authorized(request: Request) -> bool:
    """Fail closed unless the request is local and has a strong token."""
    try:
        if request.client is None:
            return False

        address = ipaddress.ip_address(
            request.client.host
        )

        if not address.is_loopback:
            return False

    except ValueError:
        return False

    configured = os.environ.get(TOKEN_ENV, "")

    # Intended format: secrets.token_urlsafe(32), normally 43 chars.
    if re.fullmatch(r"[A-Za-z0-9_-]{43,128}", configured) is None:
        return False

    values = request.headers.getlist(TOKEN_HEADER)

    # Reject duplicate headers instead of accepting an ambiguous token.
    if len(values) != 1:
        return False

    supplied = values[0]

    if not supplied or len(supplied) > 128:
        return False

    return hmac.compare_digest(
        configured.encode("ascii"),
        supplied.encode("utf-8"),
    )


def build_trace_transfer_router(
    store: JobStore,
) -> APIRouter:
    """Register the private read and acknowledge routes of one JobStore."""

    router = APIRouter(include_in_schema=False)

    @router.get(
        "/internal/jobs/{job_id}/inference-traces",
        include_in_schema=False,
    )
    async def read_inference_traces(
        job_id: UUID,
        request: Request,
        response: Response,
        after: UUID | None = None,
        limit: int = MAX_TRANSFER_BATCH,
    ) -> dict[str, object]:
        if not _authorized(request):
            # Conceal the existence of the internal endpoint.
            raise HTTPException(
                status_code=404,
                detail="Not found",
            )

        if type(limit) is not int or not (
            1 <= limit <= MAX_TRANSFER_BATCH
        ):
            raise HTTPException(
                status_code=422,
                detail="Invalid batch limit",
            )

        try:
            batch = await store.read_finalized_inference_trace_batch(
                str(job_id),
                after=str(after) if after is not None else None,
                limit=limit,
            )
        except KeyError as error:
            raise HTTPException(
                status_code=404,
                detail="Not found",
            ) from error
        except TraceExportNotReady as error:
            raise HTTPException(
                status_code=409,
                detail="Inference trace export is not finalized",
            ) from error
        except (OSError, ValueError) as error:
            # Do not expose filenames, stored prompts or validation
            # details in HTTP error responses.
            raise HTTPException(
                status_code=500,
                detail="Private trace export failed",
            ) from error

        response.headers["Cache-Control"] = "no-store"
        response.headers["Pragma"] = "no-cache"
        response.headers["X-Content-Type-Options"] = "nosniff"

        return batch

    @router.get(
        "/internal/jobs/{job_id}/inference-traces/live",
        include_in_schema=False,
    )
    async def look_at_inference_traces(
        job_id: UUID,
        request: Request,
        response: Response,
        step: Literal["boundaries", "annotate"],
        index: Annotated[int | None, Query(ge=0)] = None,
        offset: Annotated[int, Query(ge=0, le=100_000)] = 0,
        limit: Annotated[int, Query(ge=1, le=MAX_TRANSFER_BATCH)] = 5,
    ) -> dict[str, object]:
        """Show attempts of a running job; they stay here until the transfer."""
        if not _authorized(request):
            raise HTTPException(status_code=404, detail="Not found")
        try:
            found = await store.find_inference_traces(
                str(job_id), step=step, index=index, offset=offset, limit=limit
            )
        except KeyError as error:
            raise HTTPException(status_code=404, detail="Not found") from error
        except (OSError, ValueError) as error:
            raise HTTPException(
                status_code=500, detail="Private trace export failed"
            ) from error
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        return found

    @router.post(
        "/internal/jobs/{job_id}/inference-traces/acknowledge",
        include_in_schema=False,
        status_code=204,
    )
    async def acknowledge_inference_traces(
        job_id: UUID,
        request: Request,
    ) -> Response:
        """Erase traces the web app has committed to its database."""
        if not _authorized(request):
            raise HTTPException(status_code=404, detail="Not found")

        # Read the body only after the token check, so that a validation error
        # does not reveal the endpoint.
        try:
            body = await request.json()
            trace_ids = [str(UUID(value)) for value in body["ids"]]
        except (ValueError, TypeError, KeyError, AttributeError) as error:
            raise HTTPException(
                status_code=422, detail="Invalid acknowledgement"
            ) from error
        if not 1 <= len(trace_ids) <= MAX_TRANSFER_BATCH:
            raise HTTPException(
                status_code=422, detail="Invalid acknowledgement"
            )

        try:
            await store.acknowledge_inference_traces(str(job_id), trace_ids)
        except KeyError as error:
            raise HTTPException(status_code=404, detail="Not found") from error
        except TraceExportNotReady as error:
            raise HTTPException(
                status_code=409,
                detail="Inference trace export is not finalized",
            ) from error
        except (OSError, ValueError) as error:
            raise HTTPException(
                status_code=500, detail="Private trace removal failed"
            ) from error

        return Response(
            status_code=204, headers={"Cache-Control": "no-store"}
        )

    return router
