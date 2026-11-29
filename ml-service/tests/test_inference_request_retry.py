"""A lost model stream retries the original request before it reaches the job runner."""
import asyncio

import httpx

import inference_retry
import model1
from config import StepConfig


def test_third_annotation_request_retries_without_replaying_previous_requests(monkeypatch):
    requests = []
    delays = []
    log = []

    async def record_delay(seconds):
        delays.append(seconds)

    async def record_event(kind, message):
        log.append((kind, message))

    async def respond(request):
        requests.append(request.content)
        if len(requests) == 3:
            return httpx.Response(200, text='data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')
        if len(requests) == 4:
            raise httpx.ReadTimeout("connection dropped on third annotation", request=request)
        return httpx.Response(
            200, text='data: {"choices":[{"delta":{"content":"summary"}}]}\n\ndata: [DONE]\n\n'
        )

    async def run():
        token = inference_retry.observer.set(record_event)
        try:
            async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
                step = StepConfig("annotate", "llamacpp", "test", "http://test.invalid")
                for prompt in ("first", "second", "third"):
                    assert await model1.generate(client, prompt, step) == "summary"
        finally:
            inference_retry.observer.reset(token)

    monkeypatch.setattr(inference_retry.asyncio, "sleep", record_delay)
    asyncio.run(run())
    assert len(set(requests[:3])) == 3
    assert requests[2:] == [requests[2]] * 3
    assert delays == [10.0, 20.0]
    retries = [message for kind, message in log if kind == "inference-retry"]
    assert "without a completion marker" in retries[0]
    assert "connection dropped on third annotation" in retries[1]


def test_exhausted_requests_schedule_recording_restart_and_keep_diagnostics(monkeypatch, tmp_path):
    from job_runner import JobRunner
    from job_store import JobStore

    delays = []

    async def record_delay(seconds):
        delays.append(seconds)

    async def scenario():
        store = JobStore(str(tmp_path))
        await store.create("retry-test", "Retry example", "recording")
        runner = JobRunner(store, max_concurrent_jobs=1)
        runner.max_network_retries = 1

        async def lose_connection():
            raise httpx.ReadTimeout("inference worker disappeared")

        async def process(job_id):
            await store.add_annotation(job_id, '{"idx": 0, "summary": "first annotation"}')

            async def record_event(kind, message):
                await store.record_inference(job_id, kind, message)

            token = inference_retry.observer.set(record_event)
            try:
                step = StepConfig("annotate", "llamacpp", "test", "http://test.invalid")
                await inference_retry.run_inference(step, lose_connection)
            finally:
                inference_retry.observer.reset(token)

        runner._run = process
        await runner._run_supervised("retry-test")
        state = await store.status("retry-test")
        assert state["status"] == "queued"
        assert state["retryCount"] == 1
        assert state["partialAnnotations"] == []
        assert [event["kind"] for event in state["inferenceErrors"]] == [
            *["inference-retry"] * 5, "inference-error",
        ]
        assert all("inference worker disappeared" in event["message"] for event in state["inferenceErrors"])

    monkeypatch.setattr(inference_retry.asyncio, "sleep", record_delay)
    asyncio.run(scenario())
    assert delays == [10.0, 20.0, 40.0, 80.0, 160.0]
