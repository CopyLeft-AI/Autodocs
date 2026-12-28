"""What llama.cpp is asked for when a job allows thinking, and when it does not."""
import asyncio
import json
from dataclasses import replace
from uuid import uuid4

import httpx
import pytest

import model1
from config import StepConfig, empty_file_config, resolve
from inference_retry import InferenceTarget, inference_target, run_inference
from inference_trace import ChatResponseCapture, inference_capture
from job_runner import JobRunner
from job_store import JobStore
from job_trace_context import record_job_inference
from llamacpp_chat import chat_completion
from model1 import build_instruction


def run(step_name, allow, *, stream, content="1.0 old event"):
    sent = {}

    def handler(request):
        sent.update(json.loads(request.content))
        if stream:
            packets = [
                {"choices": [{"delta": {"reasoning_content": "hidden"}}]},
                {"choices": [{"delta": {"content": content}, "finish_reason": "stop"}]},
            ]
            return httpx.Response(200, text="".join(f"data: {json.dumps(p)}\n\n" for p in packets) + "data: [DONE]\n\n")
        return httpx.Response(200, json={"choices": [{"message": {"content": content, "reasoning_content": "hidden"}, "finish_reason": "stop"}]})

    step = StepConfig(
        step=step_name, backend="llamacpp", model="m", base_url="http://llama.test",
        max_tokens=32 if step_name == "boundaries" else 2000, allow_thinking=allow,
    )

    async def call():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await chat_completion(client, "prompt", step, stream=stream)

    return asyncio.run(call()), sent


@pytest.mark.parametrize("name, stream, answer, budget", [("boundaries", False, 32, 1000), ("annotate", True, 2000, 800)])
def test_thinking_gets_its_own_budget_on_top_of_the_answer(name, stream, answer, budget):
    result, sent = run(name, True, stream=stream)
    assert result == "1.0 old event"
    assert sent["max_tokens"] == answer + budget
    assert sent["reasoning_budget_tokens"] == sent["thinking_budget_tokens"] == budget
    assert sent["chat_template_kwargs"] == {"enable_thinking": True}
    assert "reasoning_effort" not in sent


@pytest.mark.parametrize("name, stream, answer", [("boundaries", False, 32), ("annotate", True, 2000)])
def test_thinking_off_is_requested_explicitly(name, stream, answer):
    _, sent = run(name, False, stream=stream)
    assert sent["max_tokens"] == answer
    assert sent["chat_template_kwargs"] == {"enable_thinking": False}
    assert sent["reasoning_effort"] == "none"
    assert "thinking_budget_tokens" not in sent and "reasoning_budget_tokens" not in sent


def test_model0_never_classifies_on_the_thinking_text():
    result, _ = run("boundaries", True, stream=False, content="<think>Is this a new event? No.</think>1.0 old event")
    assert result == "1.0 old event"


def test_the_thinking_limit_comes_from_the_file_then_the_environment(monkeypatch):
    stored = empty_file_config()
    stored["steps"]["annotate"] = {"backend": "llamacpp", "baseUrl": "http://llama.test"}
    monkeypatch.setenv("LLAMACPP_MODEL1_THINKING_TOKENS", "1200")
    step = resolve(stored).steps["annotate"]
    assert step.thinking_budget == 0, "Thinking stays off until a job allows it"
    assert replace(step, allow_thinking=True).thinking_budget == 1200

    stored["steps"]["annotate"]["thinkingTokens"] = 300
    assert replace(resolve(stored).steps["annotate"], allow_thinking=True).thinking_budget == 300


def test_model1_prompt_only_asks_for_thinking_when_it_is_allowed():
    package = {"target_idxs": [0], "target_events": ["<e/>"], "neighbor_info": [], "currDepth": 0}
    assert "<think>" in build_instruction(package)
    assert "think" not in build_instruction(package, 50, thinking=False)


@pytest.mark.parametrize("backend, allow, asks", [
    ("llamacpp", False, False), ("llamacpp", True, True), ("ollama", False, True),
])
def test_annotate_one_builds_the_prompt_the_job_chose(monkeypatch, backend, allow, asks):
    prompts = []

    async def fake_generate(client, instruction, step, **options):
        prompts.append(instruction)
        return '{"annotation": "List files", "depth": 0}'

    monkeypatch.setattr(model1, "generate", fake_generate)
    step = StepConfig(step="annotate", backend=backend, model="m", base_url="http://m", max_tokens=2000, allow_thinking=allow)
    events = [model1.Event(idx=0, xml="<e/>")]
    asyncio.run(model1.annotate_one(events, 0, None, step))
    assert ["<think>" in prompt for prompt in prompts] == [asks]


def test_deleting_a_job_during_inference_leaves_no_trace(tmp_path):
    async def scenario():
        store = JobStore(str(tmp_path))
        job, started, release = str(uuid4()), asyncio.Event(), asyncio.Event()
        await store.create(job, "First", "input")
        runner = JobRunner(store, max_concurrent_jobs=1)

        async def operation():
            inference_capture.get().record_request("private prompt", {"model": "m"})
            started.set()
            try:
                await asyncio.sleep(3600)
            except asyncio.CancelledError:
                await release.wait()
                raise

        async def process(job_id):
            step = StepConfig(step="boundaries", backend="llamacpp", model="m", base_url="http://m")
            token = inference_target.set(InferenceTarget(chunk_index=0))
            try:
                async with record_job_inference(store, job_id):
                    await run_inference(step, operation)
            finally:
                inference_target.reset(token)

        runner._run = process
        await runner.start()
        try:
            await asyncio.wait_for(started.wait(), timeout=2)
            await runner.cancel(job)
            await store.delete_inactive(job)
            release.set()
            await asyncio.wait_for(runner.queue.join(), timeout=2)
            assert not runner.worker_tasks[0].done()
        finally:
            release.set()
            await runner.stop()

    asyncio.run(scenario())
    assert [path for path in tmp_path.rglob("*") if path.is_file()] == []


def test_only_streamed_requests_must_ask_for_token_counts():
    _, streamed = run("annotate", True, stream=True)
    _, single = run("boundaries", True, stream=False)
    assert streamed["stream_options"] == {"include_usage": True}
    assert "stream_options" not in single


def test_token_counts_of_a_streamed_answer_are_captured():
    def handler(request):
        packets = [
            {"choices": [{"delta": {"content": "answer"}, "finish_reason": "stop"}]},
            {"choices": [], "usage": {"prompt_tokens": 1500, "completion_tokens": 200, "total_tokens": 1700}},
        ]
        return httpx.Response(200, text="".join(f"data: {json.dumps(p)}\n\n" for p in packets) + "data: [DONE]\n\n")

    capture = ChatResponseCapture()
    step = StepConfig(step="annotate", backend="llamacpp", model="m", base_url="http://llama.test", max_tokens=2000)

    async def call():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await chat_completion(client, "prompt", step, stream=True, capture=capture)

    assert asyncio.run(call()) == "answer"
    seen = capture.snapshot()
    assert (seen["prompt_tokens"], seen["completion_tokens"], seen["total_tokens"]) == (1500, 200, 1700)
    assert "stream_options" not in capture.request_settings, "The web app only accepts known settings"
