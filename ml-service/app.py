"""ml-service: local-CPU replacement for the Colab+ngrok Flask endpoint.

Implements the same contract the notebook's Flask sketch intended
(POST / -> {title, content}) but with real, verified glue between the four
pipeline stages, and calling local Ollama-served models instead of Colab.

Response contract (verified against autodocs-app/app/api/terminal-sessions/route.ts):
  {"title": <str>, "content": [<JSON string of {"idx","depth","summary","xml"}>, ...],
   "models": {"boundaries": {"backend","model"}, "annotate": {...}}}
content must be an array of JSON-encoded STRINGS, not objects -- the Next.js
route does JSON.parse() on each element itself.
"""
import json
import logging
import os
import tempfile
from contextlib import asynccontextmanager
from pathlib import Path
from uuid import UUID

import httpx
from lxml import etree
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

import config as service_config
import branches
import marks
import model0
import model1
import parser0
import restructure
from concurrency import MAX_PARALLEL_REQUESTS
from job_metrics import estimate_remaining_seconds, live_percent
from job_options import JobOptions, apply_options, models_used
from job_runner import JobRunner
from job_store import JobStore
from trace_transfer_api import build_trace_transfer_router
from resources import ResourceSampler

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("ml-service")

job_store = JobStore(os.getenv("AUTODOCS_JOB_DIRECTORY", str(Path(__file__).with_name("jobs"))))
job_runner = JobRunner(job_store)
resource_sampler = ResourceSampler()


@asynccontextmanager
async def lifespan(_: FastAPI):
    await job_runner.start()
    try:
        yield
    finally:
        await job_runner.stop()


API_DESCRIPTION = """
Analysis service of AutoDocs: turns asciinema recordings into event summaries with
local or remote language models.

It has no login of its own. In a deployment it sits behind the web app, which shows
this page at `/ml-service/docs` to administrators only.
"""

OPENAPI_TAGS = [
    {"name": "Configuration", "description": "Which model and inference source each analysis step uses."},
    {"name": "Analysis jobs", "description": "Queued background analyses that can be paused, resumed and cancelled."},
    {"name": "Legacy", "description": "Synchronous analysis kept for older clients."},
    {"name": "Health", "description": "Liveness check."},
]

app = FastAPI(title="autodocs-ml-service", version="1.0.0", description=API_DESCRIPTION, openapi_tags=OPENAPI_TAGS, lifespan=lifespan)


class RecordingRequest(BaseModel):
    title: str
    content: str
    options: JobOptions | None = None


class RecordingResponse(BaseModel):
    title: str
    content: list[str]
    models: dict


class JobRequest(RecordingRequest):
    jobId: str = Field(pattern=r"^[a-zA-Z0-9_-]{1,128}$")
    transient: bool = False
    # Parallel model requests for a remote API; ignored for local inference.
    parallelRequests: int | None = Field(default=None, ge=1, le=MAX_PARALLEL_REQUESTS)


async def with_live_fields(state: dict) -> dict:
    """Add figures that are derived at read time and never persisted."""
    live = state["status"] in ("running", "paused")
    return {
        **state,
        "percent": live_percent(state),
        "etaSeconds": estimate_remaining_seconds(state),
        "resources": await resource_sampler.sample() if live else None,
    }


# Private transfer API: unavailable without a configured server token.
# Not included in OpenAPI or the existing public job-status response.
app.include_router(build_trace_transfer_router(job_store))


@app.get("/config", tags=["Configuration"], summary="Read the settings")
async def get_config():
    """Current settings (stored and effective values; API keys are never returned)."""
    try:
        return service_config.public_view(service_config.read_file_config())
    except service_config.ConfigError as error:
        raise HTTPException(status_code=500, detail=str(error)) from error


@app.put("/config", tags=["Configuration"], summary="Change the settings")
async def update_config(body: dict):
    """Merge the given settings into the config file. Applies to jobs started afterwards."""
    try:
        return service_config.public_view(service_config.update_file_config(body))
    except service_config.ConfigError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    except OSError as error:
        raise HTTPException(status_code=500, detail=f"Could not write the config file: {error}") from error


@app.get("/health", tags=["Health"], summary="Liveness check")
async def health():
    return {"status": "ok"}


@app.post("/jobs", tags=["Analysis jobs"], summary="Queue a recording for analysis")
async def create_job(body: JobRequest):
    try:
        options = body.options.model_dump(exclude_none=True) if body.options else None
        state = await job_store.create(body.jobId, body.title, body.content, body.parallelRequests, options, transient=body.transient)
    except OSError as error:
        raise HTTPException(status_code=500, detail=f"Could not persist upload job: {error}") from error
    await job_runner.enqueue(body.jobId)
    return await with_live_fields(state)


@app.get("/jobs/{job_id}", tags=["Analysis jobs"], summary="Progress and result of a job")
async def get_job(job_id: str):
    try:
        return await with_live_fields(await job_store.status(job_id))
    except KeyError as error:
        raise HTTPException(status_code=404, detail="Upload job not found.") from error


async def control_job(job_id: UUID, action):
    """Apply a pause/resume/cancel action, mapping store errors to HTTP codes."""
    try:
        return await with_live_fields(await action(str(job_id)))
    except KeyError as error:
        raise HTTPException(status_code=404, detail="Upload job not found.") from error
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error


@app.post("/jobs/{job_id}/pause", tags=["Analysis jobs"], summary="Pause a running job")
async def pause_job(job_id: UUID):
    return await control_job(job_id, job_runner.pause)


@app.post("/jobs/{job_id}/resume", tags=["Analysis jobs"], summary="Resume a paused job")
async def resume_job(job_id: UUID):
    return await control_job(job_id, job_runner.resume)


@app.post("/jobs/{job_id}/cancel", tags=["Analysis jobs"], summary="Cancel a job")
async def cancel_job(job_id: UUID):
    return await control_job(job_id, job_runner.cancel)


@app.delete("/jobs/{job_id}", tags=["Analysis jobs"], summary="Delete a finished job", responses={409: {"description": "The job is still active."}})
async def delete_inactive_job(job_id: UUID):
    try:
        await job_store.delete_inactive(str(job_id))
    except KeyError as error:
        raise HTTPException(status_code=404, detail="Upload job not found.") from error
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    return {"deleted": True}


@app.post("/", response_model=RecordingResponse, tags=["Legacy"], summary="Analyse a recording and wait for the result")
async def process_recording(body: RecordingRequest):
    title = body.title
    logger.info("processing %s (%d bytes)", title, len(body.content))

    try:
        parser0.cast_to_xml(body.content, strip_annotations=True)
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"parser0 failed: {e}") from e

    options = body.options.model_dump(exclude_none=True) if body.options else None
    boundary_step, annotate_step = apply_options(service_config.load_config(), options)
    conversation = boundary_step.prompt_style == "conversation"
    content = parser0.separate_last_rows(body.content) if conversation else body.content
    flat_xml = parser0.cast_to_xml(content, strip_annotations=True)
    programs: list[str | None] = []
    async with httpx.AsyncClient() as client:
        readable_xml = parser0.cast_to_xml(content, strip_controls=True) if conversation else flat_xml
        new_event_timestamps = await model0.find_new_event_timestamps(
            readable_xml, client, step=boundary_step,
            program=parser0.started_program(content), programs=programs,
        )
        logger.info("model0: %d new-event boundaries", len(new_event_timestamps))

        event_xml = restructure.restructure_xml_to_events(flat_xml, new_event_timestamps)

        with tempfile.NamedTemporaryFile(mode="w", suffix=".xml", delete=False) as f:
            f.write(event_xml)
            event_xml_path = f.name

        try:
            events = model1.load_events(event_xml_path)
            if readable_xml is not flat_xml:
                readable = restructure.restructure_xml_to_events(readable_xml, new_event_timestamps)
                for event, clean in zip(events, model1.events_of(etree.fromstring(readable.encode())), strict=True):
                    event.prompt_xml = clean.xml
                if len(programs) == len(events):
                    for event, program in zip(events, programs):
                        event.program = program
            preds = await model1.annotate_events(events, client, step=annotate_step)
            found = []
            if annotate_step.prompt_style == "conversation":
                try:
                    found_marks, _ = await marks.find_marks(events, client, annotate_step, first_index=len(events))
                    if found_marks:
                        found.append(marks.marks_line(len(events), found_marks))
                except (httpx.HTTPError, RuntimeError):
                    logger.exception("the marks for errors are missing; all events are kept")
                try:
                    async for branch in branches.find_branches(events, client, annotate_step):
                        found.append(branches.branch_line(branch))
                except (httpx.HTTPError, RuntimeError):
                    logger.exception("branches are incomplete; all events are kept")
        finally:
            Path(event_xml_path).unlink(missing_ok=True)

    logger.info("model1: annotated %d/%d events", len(preds), len(events))

    content = [
        model1.event_line(events[idx], v, events[idx].xml)
        for idx, v in sorted(preds.items())
    ] + found

    return RecordingResponse(title=title, content=content, models=models_used(boundary_step, annotate_step))
