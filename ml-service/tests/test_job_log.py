"""The log of a job tells each thing once, and the estimate knows how long a label takes."""

import asyncio

import pytest

import inference_retry
from concurrency import RequestLimiter
from config import StepConfig
from job_metrics import estimate_remaining_seconds, live_percent
from job_store import JobStore
from llamacpp_chat import AnswerTooLong


def run_job(tmp_path, work):
    async def scenario():
        store = JobStore(str(tmp_path))
        await store.create("log", "Log", "recording")
        await store.running("log")
        await store.stage("log", "boundaries", 938, "Checking.")
        await store.stage("log", "annotate", 0, "Waiting.")
        await work(store)
        return await store.status("log")
    return asyncio.run(scenario())


def messages(state, kind):
    return [event["message"] for event in state["timeline"] if event["kind"] == kind]


def test_a_new_guess_of_the_total_is_no_progress(tmp_path):
    async def work(store):
        for total in (190, 189, 188, 172, 171):
            await store.progress("log", "annotate", 1, total, f"1 of about {total}")
        await store.progress("log", "annotate", 2, 171, "2 of about 171")
        await store.progress("log", "annotate", 40, 171, "40 of about 171")

    assert messages(run_job(tmp_path, work), "progress") == ["1 of about 190", "40 of about 171"]


def test_an_error_is_the_same_entry_in_both_lists(tmp_path):
    state = run_job(tmp_path, lambda store: store.record_inference("log", "inference-error", "ReadTimeout"))
    assert state["inferenceErrors"] == [event for event in state["timeline"] if event["kind"] == "inference-error"]


def test_a_cut_answer_is_no_error():
    log = []

    async def write(kind, message):
        log.append((kind, message))

    async def cut():
        raise AnswerTooLong("ls: lists")

    async def scenario():
        token = inference_retry.observer.set(write)
        try:
            await inference_retry.run_inference(StepConfig("boundaries", "llamacpp", "test", "http://test.invalid", max_tokens=900), cut)
        finally:
            inference_retry.observer.reset(token)

    with pytest.raises(AnswerTooLong):
        asyncio.run(scenario())
    assert [kind for kind, _ in log] == ["inference-start", "inference-cut"]
    assert log[1][1].startswith(log[0][1]) and "limit of 900 tokens" in log[1][1]


def test_the_estimate_uses_the_speed_of_each_step(tmp_path):
    """Three slow labels of 212, while most of the recording is already split."""
    async def work(store):
        await store.progress("log", "boundaries", 750, 938, "750 of 938", seconds=1000)
        await store.progress("log", "annotate", 3, 212, "3 of about 212", estimated=True, seconds=600)

    state = run_job(tmp_path, work)
    assert estimate_remaining_seconds(state) == round(1000 / 750 * 188 + 200 * 209)
    assert live_percent(state) == 3 and state["percent"] > 30


def test_no_estimate_before_the_first_label(tmp_path):
    async def work(store):
        await store.progress("log", "boundaries", 94, 938, "94 of 938", seconds=100)
        await store.progress("log", "annotate", 0, 212, "0 of about 212", seconds=0)

    state = run_job(tmp_path, work)
    assert estimate_remaining_seconds(state) is None
    assert live_percent(state) == state["percent"]


def test_the_limiter_measures_each_step_without_the_waiting():
    async def scenario():
        limiter = RequestLimiter(1)

        async def hold(priority, seconds):
            async with limiter.slot(priority):
                await asyncio.sleep(seconds)

        await asyncio.gather(hold(RequestLimiter.BOUNDARY_PRIORITY, 0.05), hold(RequestLimiter.SUMMARY_PRIORITY, 0.1))
        return limiter.seconds

    seconds = asyncio.run(scenario())
    assert 0.04 < seconds[RequestLimiter.BOUNDARY_PRIORITY] < 0.09
    assert 0.09 < seconds[RequestLimiter.SUMMARY_PRIORITY] < 0.2
