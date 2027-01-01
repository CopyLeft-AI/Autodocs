"""Authenticated, loopback-only export of private inference traces.

Never return private traces from the ordinary /jobs status API.
No token is shipped or generated automatically.
"""

from __future__ import annotations

import hmac
import ipaddress
import os
import re
from uuid import UUID

from fastapi import APIRouter, HTTPException, Request, Response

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
    """Register a private, read-only route bound to one JobStore."""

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

    return router
