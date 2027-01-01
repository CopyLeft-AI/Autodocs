"""The ML service erases a trace once the web app has stored it, and no sooner."""
import asyncio
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI

from job_store import JobStore
from test_trace_transfer_api import HEADER, TOKEN, trace_record
from trace_transfer_api import TOKEN_ENV, build_trace_transfer_router


@pytest.fixture
def traces(tmp_path, monkeypatch):
    """A failed, sealed job with three traces."""
    monkeypatch.setenv(TOKEN_ENV, TOKEN)
    store, job = JobStore(str(tmp_path)), str(uuid4())

    async def prepare():
        await store.create(job, "Synthetic", "input")
        ids = [await store.write_inference_trace(job, trace_record()) for _ in range(3)]
        await store.failed(job, "Synthetic failure")
        await store.mark_trace_export_ready(job)
        return ids

    ids = asyncio.run(prepare())
    return store, job, ids, tmp_path / "_inference_traces" / job


def acknowledge(store, job, body, *, token=TOKEN, host="127.0.0.1"):
    app = FastAPI()
    app.include_router(build_trace_transfer_router(store))

    async def call():
        transport = httpx.ASGITransport(app=app, client=(host, 5000))
        async with httpx.AsyncClient(transport=transport, base_url="http://localhost") as client:
            return await client.post(
                f"/internal/jobs/{job}/inference-traces/acknowledge", json=body, headers={HEADER: token},
            )

    return asyncio.run(call()).status_code


def test_only_the_acknowledged_traces_are_erased(traces):
    store, job, ids, directory = traces
    assert acknowledge(store, job, {"ids": ids[:2]}) == 204
    assert [path.name for path in directory.iterdir()] == [f"{ids[2]}.json"]


def test_the_last_acknowledgement_also_removes_leftovers(traces):
    store, job, ids, directory = traces
    (directory / ".pending-crash").write_text("private prompt")
    assert acknowledge(store, job, {"ids": ids}) == 204
    assert not directory.exists()
    assert acknowledge(store, job, {"ids": ids}) == 204, "A repeated call is harmless"
    assert asyncio.run(store.status(job))["status"] == "failed", "The job itself stays"


@pytest.mark.parametrize("body", [{}, [], {"ids": []}, {"ids": "x"}, {"ids": ["../x"]}, {"ids": [1]}, {"ids": [str(uuid4())] * 21}])
def test_malformed_requests_erase_nothing(traces, body):
    store, job, ids, directory = traces
    assert acknowledge(store, job, body) == 422
    assert len(list(directory.iterdir())) == 3


@pytest.mark.parametrize("caller", [{"token": "wrong"}, {"host": "172.16.0.9"}])
def test_strangers_erase_nothing_and_learn_nothing(traces, caller):
    store, job, ids, directory = traces
    assert acknowledge(store, job, {"ids": ids}, **caller) == 404
    assert acknowledge(store, job, {}, **caller) == 404
    assert len(list(directory.iterdir())) == 3


def test_an_unsealed_job_keeps_its_traces(tmp_path, monkeypatch):
    monkeypatch.setenv(TOKEN_ENV, TOKEN)
    store, job = JobStore(str(tmp_path)), str(uuid4())

    async def prepare():
        await store.create(job, "Synthetic", "input")
        return await store.write_inference_trace(job, trace_record())

    trace = asyncio.run(prepare())
    assert acknowledge(store, job, {"ids": [trace]}) == 409
    assert asyncio.run(store.has_pending_inference_traces(job))
