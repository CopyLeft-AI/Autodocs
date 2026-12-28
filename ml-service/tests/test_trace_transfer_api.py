"""Synthetic HTTP tests for private inference transfer authentication."""

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import httpx
from fastapi import FastAPI

from job_store import JobStore
from trace_transfer_api import (
    TOKEN_ENV,
    build_trace_transfer_router,
)


# Synthetic test-only token; NOT a deployment credential.
TOKEN = "T" * 43
HEADER = "X-Autodocs-Trace-Token"


def trace_record():
    return {
        "request_group_id": str(uuid4()),
        "attempt_no": 1,
        "model_step": "annotate",
        "model_backend": "llamacpp",
        "model_name": "synthetic-model",
        "chunk_index": None,
        "event_index": 37,
        "prompt_text": "Private terminal input\n$ ls",
        "request_settings": {
            "model": "synthetic-model",
            "stream": True,
            "max_tokens": 2000,
        },
        "thinking_enabled": False,
        "status": "completed",
        "error_text": None,
        "started_at": "2026-01-01T10:00:00+00:00",
        "finished_at": "2026-01-01T10:00:01+00:00",
        "reasoning_text": "Private model reasoning",
        "answer_text": "Exact model answer",
        "finish_reason": "stop",
        "prompt_tokens": 10,
        "reasoning_tokens": 5,
        "completion_tokens": 20,
        "total_tokens": 30,
        "response_usage": {"total_tokens": 30},
    }


class TraceTransferApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temporary = tempfile.TemporaryDirectory(
            prefix="autodocs-authenticated-transfer-"
        )
        self.addCleanup(temporary.cleanup)

        self.root = Path(temporary.name)
        self.store = JobStore(str(self.root))
        self.job = str(uuid4())

        await self.store.create(
            self.job,
            "Synthetic recording",
            "Synthetic input",
        )

        self.app = FastAPI()
        self.app.include_router(
            build_trace_transfer_router(self.store)
        )

        self.url = (
            f"/internal/jobs/{self.job}/inference-traces"
        )

    async def get(
        self,
        *,
        token=None,
        host="127.0.0.1",
        url=None,
        params=None,
        headers=None,
    ):
        supplied_headers = (
            headers if headers is not None
            else ({HEADER: token} if token is not None else {})
        )

        transport = httpx.ASGITransport(
            app=self.app,
            client=(host, 54321),
        )

        async with httpx.AsyncClient(
            transport=transport,
            base_url="http://localhost",
        ) as client:
            return await client.get(
                url or self.url,
                params=params,
                headers=supplied_headers,
            )

    async def test_running_job_can_be_looked_at(self):
        for event, second in ((4, "03"), (3, "02"), (3, "01")):
            await self.store.write_inference_trace(self.job, {
                **trace_record(), "event_index": event,
                "answer_text": f"{event} at {second}",
                "started_at": f"2026-01-01T10:00:{second}+00:00",
                "finished_at": "2026-01-01T10:01:00+00:00",
            })
        url = f"{self.url}/live"

        async def answers(**params):
            response = await self.get(token=TOKEN, url=url, params=params)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.headers["cache-control"], "no-store")
            body = response.json()
            return [entry["trace"]["answer_text"] for entry in body["records"]], body["has_more"]

        with patch.dict(os.environ, {TOKEN_ENV: TOKEN}):
            self.assertEqual(
                await answers(step="annotate", index=3),
                (["3 at 01", "3 at 02"], False),
            )
            self.assertEqual(await answers(step="annotate", limit=2), (["3 at 01", "3 at 02"], True))
            self.assertEqual(await answers(step="annotate", limit=2, offset=2), (["4 at 03"], False))
            self.assertEqual(await answers(step="boundaries"), ([], False))
            # What is written later is found too, and looking removes nothing.
            await self.store.write_inference_trace(self.job, {
                **trace_record(), "event_index": 5, "answer_text": "5",
            })
            self.assertEqual(await answers(step="annotate", index=5), (["5"], False))
            self.assertTrue(await self.store.has_pending_inference_traces(self.job))
            invalid = await self.get(token=TOKEN, url=url, params={"step": "other"})
            remote = await self.get(token=TOKEN, url=url, params={"step": "annotate"}, host="192.0.2.1")
            wrong = await self.get(token="W" * 43, url=url, params={"step": "annotate"})

        self.assertEqual(invalid.status_code, 422)
        self.assertEqual((remote.status_code, wrong.status_code), (404, 404))

    async def test_no_secret_is_fail_closed(self):
        await self.store.write_inference_trace(
            self.job, trace_record()
        )

        with patch.dict(
            os.environ, {TOKEN_ENV: ""}
        ):
            response = await self.get(token=TOKEN)

        self.assertEqual(response.status_code, 404)
        self.assertNotIn(
            "Private terminal input", response.text
        )

    async def test_weak_secret_is_fail_closed(self):
        with patch.dict(
            os.environ,
            {TOKEN_ENV: "too-short"},
        ):
            response = await self.get(token="too-short")

        self.assertEqual(response.status_code, 404)

    async def test_missing_and_wrong_tokens_denied(self):
        with patch.dict(
            os.environ, {TOKEN_ENV: TOKEN}
        ):
            missing = await self.get()
            wrong = await self.get(token="W" * 43)

        self.assertEqual(missing.status_code, 404)
        self.assertEqual(wrong.status_code, 404)

    async def test_duplicate_token_headers_denied(self):
        with patch.dict(
            os.environ, {TOKEN_ENV: TOKEN}
        ):
            response = await self.get(
                headers=[
                    (HEADER, TOKEN),
                    (HEADER, TOKEN),
                ],
            )

        self.assertEqual(response.status_code, 404)

    async def test_non_loopback_connection_denied(self):
        await self.store.write_inference_trace(
            self.job, trace_record()
        )

        with patch.dict(
            os.environ, {TOKEN_ENV: TOKEN}
        ):
            response = await self.get(
                token=TOKEN,
                host="203.0.113.9",
            )

        self.assertEqual(response.status_code, 404)
        self.assertNotIn(
            "Private terminal input", response.text
        )

    async def test_authorized_read_only_export(self):
        original = trace_record()
        await self.store.write_inference_trace(
            self.job, original
        )

        await self.store.failed(
            self.job, "Synthetic finished job"
        )
        await self.store.mark_trace_export_ready(self.job)

        before = await self.store.status(self.job)

        with patch.dict(
            os.environ, {TOKEN_ENV: TOKEN}
        ):
            response = await self.get(
                token=TOKEN,
                params={"limit": 1},
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.headers["cache-control"],
            "no-store",
        )
        self.assertEqual(
            response.headers["x-content-type-options"],
            "nosniff",
        )

        payload = response.json()

        self.assertEqual(len(payload["records"]), 1)
        self.assertFalse(payload["has_more"])

        entry = payload["records"][0]
        self.assertEqual(len(entry["sha256"]), 64)

        saved = entry["trace"]
        self.assertEqual(saved["job_id"], self.job)
        self.assertEqual(
            saved["prompt_text"],
            original["prompt_text"],
        )
        self.assertEqual(
            saved["reasoning_text"],
            original["reasoning_text"],
        )
        self.assertEqual(
            saved["event_index"], 37
        )

        after = await self.store.status(self.job)
        self.assertEqual(before, after)

        status_json = json.dumps(after)
        self.assertNotIn(
            original["prompt_text"],
            status_json,
        )
        self.assertNotIn(
            original["reasoning_text"],
            status_json,
        )

        self.assertTrue(
            await self.store.has_pending_inference_traces(
                self.job
            )
        )

    async def test_unknown_job_and_bad_limit(self):
        with patch.dict(
            os.environ, {TOKEN_ENV: TOKEN}
        ):
            missing = await self.get(
                token=TOKEN,
                url=(
                    "/internal/jobs/"
                    f"{uuid4()}/inference-traces"
                ),
            )
            bad_limit = await self.get(
                token=TOKEN,
                params={"limit": 21},
            )

        self.assertEqual(missing.status_code, 404)
        self.assertEqual(bad_limit.status_code, 422)

    async def test_authorized_export_waits_for_worker_finish(self):
        await self.store.write_inference_trace(
            self.job, trace_record()
        )

        with patch.dict(os.environ, {TOKEN_ENV: TOKEN}):
            running = await self.get(token=TOKEN)

        self.assertEqual(running.status_code, 409)
        self.assertNotIn(
            "Private terminal input", running.text
        )

        await self.store.failed(
            self.job, "Synthetic job failure"
        )

        with patch.dict(os.environ, {TOKEN_ENV: TOKEN}):
            unfinished = await self.get(token=TOKEN)

        self.assertEqual(unfinished.status_code, 409)

        await self.store.mark_trace_export_ready(self.job)

        with patch.dict(os.environ, {TOKEN_ENV: TOKEN}):
            ready = await self.get(token=TOKEN)

        self.assertEqual(ready.status_code, 200)
        self.assertEqual(
            len(ready.json()["records"]), 1
        )

    async def test_private_route_hidden_from_openapi(self):
        transport = httpx.ASGITransport(
            app=self.app,
            client=("127.0.0.1", 54321),
        )

        async with httpx.AsyncClient(
            transport=transport,
            base_url="http://localhost",
        ) as client:
            response = await client.get("/openapi.json")

        self.assertEqual(response.status_code, 200)
        self.assertNotIn(
            "/internal/jobs/",
            response.text,
        )


if __name__ == "__main__":
    unittest.main()
