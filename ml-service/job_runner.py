"""One serialized worker that turns persisted AutoDocs jobs into model results."""

import asyncio
import contextlib
import json
import logging
import os
import random
from datetime import datetime, timezone
from typing import Awaitable, Callable

import httpx

from cloudtemple import parse_retry_after_seconds
import branches
import marks
import model0
import model1
import outcomes
import parser0
from concurrency import RequestLimiter, effective_concurrency
from config import ServiceConfig, StepConfig, load_config
from event_stream import EventSplitter
from inference_retry import IncompleteInferenceResponse, can_retry, checkpoint, error_detail, observer
from job_control import JobControl
from job_options import apply_options, models_used
from job_trace_context import contains_trace_persistence_error, record_job_inference
from job_store import JobStore
from resources import is_local_inference


logger = logging.getLogger("ml-service.jobs")


class JobRunner:
    """Run queued jobs on a bounded pool of workers, with pause and cancel.

    Several jobs may run at once (AUTODOCS_MAX_CONCURRENT_JOBS, default 2);
    further uploads wait in the queue. Local inference shares the same CPUs and
    GPUs, so the pool is bounded rather than one task per upload.
    """

    def __init__(self, store: JobStore, max_concurrent_jobs: int | None = None) -> None:
        self.store = store
        self.max_concurrent_jobs = max_concurrent_jobs or load_config().max_concurrent_jobs
        self.queue: asyncio.Queue[str] = asyncio.Queue()
        self.worker_tasks: list[asyncio.Task[None]] = []
        self.controls: dict[str, JobControl] = {}
        self.job_tasks: dict[str, asyncio.Task[None]] = {}
        self.retry_tasks: dict[str, asyncio.Task[None]] = {}
        self.max_network_retries = int(
            os.getenv("AUTODOCS_NETWORK_RETRY_MAX", "12")
        )
        if not 0 <= self.max_network_retries <= 48:
            raise ValueError("AUTODOCS_NETWORK_RETRY_MAX must be 0..48")

    async def start(self) -> None:
        for job_id in await self.store.pending_job_ids():
            await self.queue.put(job_id)
        self.worker_tasks = [
            asyncio.create_task(self._work(), name=f"autodocs-job-worker-{index}")
            for index in range(max(1, self.max_concurrent_jobs))
        ]

    async def stop(self) -> None:
        # Workers can schedule new retry timers. Stop them first so the
        # timer snapshot below includes every remaining scheduled retry.
        for task in self.worker_tasks:
            task.cancel()
        await asyncio.gather(*self.worker_tasks, return_exceptions=True)

        timers = list(self.retry_tasks.values())
        for task in timers:
            task.cancel()
        await asyncio.gather(*timers, return_exceptions=True)

    async def enqueue(self, job_id: str) -> None:
        await self.queue.put(job_id)

    async def pause(self, job_id: str) -> dict:
        state = await self.store.pause(job_id)
        self._control(job_id).pause()
        # A scheduled retry must not wake up while its job is paused.
        timer = self.retry_tasks.pop(job_id, None)
        if timer is not None:
            timer.cancel()
        return state

    async def resume(self, job_id: str) -> dict:
        state = await self.store.resume(job_id)
        self._control(job_id).resume()
        if state["status"] == "queued":
            await self.queue.put(job_id)
        return state

    async def cancel(self, job_id: str) -> dict:
        state = await self.store.cancel(job_id)
        timer = self.retry_tasks.pop(job_id, None)
        if timer:
            timer.cancel()
        task = self.job_tasks.get(job_id)
        if task is not None:
            # The supervisor removes the control in its finally block.
            task.cancel()
        else:
            # Queued jobs and retry-waiting jobs have no active
            # inference task to finish.
            self.controls.pop(job_id, None)
            await self.store.mark_trace_export_ready(job_id)
            state = await self.store.status(job_id)
        return state

    def _control(self, job_id: str) -> JobControl:
        return self.controls.setdefault(job_id, JobControl())

    async def _requeue_after(self, job_id: str, delay: float) -> None:
        try:
            await asyncio.sleep(delay)
            await self.queue.put(job_id)
        finally:
            if self.retry_tasks.get(job_id) is asyncio.current_task():
                self.retry_tasks.pop(job_id, None)

    async def _work(self) -> None:
        while True:
            job_id = await self.queue.get()
            try:
                try:
                    state = await self.store.status(job_id)
                except KeyError:
                    continue

                if state["status"] == "queued" and state.get("nextRetryAt"):
                    deadline = datetime.fromisoformat(state["nextRetryAt"])
                    delay = max(
                        0.0,
                        (deadline - datetime.now(timezone.utc)).total_seconds(),
                    )
                    if delay > 0:
                        if job_id not in self.retry_tasks:
                            self.retry_tasks[job_id] = asyncio.create_task(
                                self._requeue_after(job_id, delay)
                            )
                        continue

                try:
                    await self._run_supervised(job_id)
                except KeyError:
                    try:
                        await self.store.status(job_id)
                    except KeyError:
                        logger.info("Job %s was deleted during processing", job_id)
                    else:
                        raise
            finally:
                self.queue.task_done()

    async def _run_supervised(self, job_id: str) -> None:
        """Run one job as its own task so cancel() can interrupt it mid-request."""
        trace_write_failed = False
        try:
            if not await self.store.running(job_id):
                return  # Cancelled while it waited in the queue.
        except KeyError:
            return  # Job was deleted before processing could start.
        task = asyncio.create_task(self._run(job_id), name=f"autodocs-job-{job_id}")
        self.job_tasks[job_id] = task
        try:
            await task
        except asyncio.CancelledError:
            if not task.cancelled() or asyncio.current_task().cancelling():
                raise  # The worker itself is shutting down, not a job cancel.
        except (httpx.NetworkError, httpx.TimeoutException, httpx.RemoteProtocolError, httpx.HTTPStatusError, IncompleteInferenceResponse) as error:
            if not can_retry(error):
                try:
                    await self.store.failed(job_id, error_detail(error))
                except KeyError:
                    logger.info("Job %s was deleted before its failure could be saved", job_id)
                return
            try:
                state = await self.store.status(job_id)
            except KeyError:
                logger.info("Job %s was deleted before its network failure could be handled", job_id)
                return
            retry_number = int(state.get("retryCount", 0)) + 1

            if retry_number <= self.max_network_retries:
                base_delay = min(300.0, 2.0 ** min(retry_number, 9))
                delay = min(300.0, base_delay * random.uniform(0.8, 1.2))
                if isinstance(error, httpx.HTTPStatusError):
                    provider_delay = parse_retry_after_seconds(
                        error.response.headers.get("Retry-After")
                    )
                    if provider_delay is not None:
                        delay = max(delay, provider_delay)

                if await self.store.defer_network_retry(
                    job_id, retry_number, delay
                ):
                    logger.warning(
                        "Job %s: connection retry %s scheduled",
                        job_id, retry_number,
                    )
                    if (await self.store.status(job_id))["status"] == "queued":
                        await self.queue.put(job_id)
            elif state["status"] in ("running", "paused"):
                await self.store.failed(
                    job_id,
                    "Model connection unavailable after "
                    f"{self.max_network_retries} scheduled retries.\n{error_detail(error)}",
                )
        except Exception as error:
            if contains_trace_persistence_error(error):
                trace_write_failed = True
            logger.exception("job %s failed", job_id)
            try:
                await self.store.failed(job_id, error_detail(error))
            except KeyError:
                logger.info("Job %s was deleted before its failure could be saved", job_id)
        finally:
            try:
                current = asyncio.current_task()
                shutting_down = (
                    current is not None
                    and current.cancelling() > 0
                )

                if not trace_write_failed and not shutting_down:
                    try:
                        await self.store.mark_trace_export_ready(
                            job_id
                        )
                    except KeyError:
                        logger.info(
                            "Job %s was deleted before trace finalization",
                            job_id,
                        )
            finally:
                self.job_tasks.pop(job_id, None)
                self.controls.pop(job_id, None)

    async def _run(self, job_id: str, config: ServiceConfig | None = None) -> None:
        control = self._control(job_id)
        state = await self.store.status(job_id)
        if state["status"] == "cancelled":
            return  # Cancelled in the instant between starting and being tracked.
        content = await self.store.input_content(job_id)
        await self.store.stage(job_id, "parse", 1, "Reading and validating the asciinema recording.")
        # Settings are read once per job, so editing the configuration never
        # changes a job that is already running.
        config = config or load_config()
        boundary_step, annotate_step = apply_options(config, state.get("options"))
        conversation = boundary_step.prompt_style == "conversation"
        if conversation:
            content = parser0.separate_last_rows(content)
        flat_xml = parser0.cast_to_xml(content, strip_annotations=True)
        await self.store.progress(job_id, "parse", 1, 1, "Terminal recording parsed into model input.")
        await self.store.complete_stage(job_id, "parse", "Terminal recording parsed successfully.")

        # "conversation": the models read the recording without control codes. The
        # stored events keep them, and both versions have the same lines.
        readable_xml = parser0.cast_to_xml(content, strip_controls=True) if conversation else None
        # Passed only when known, so the plain call stays the one that callers and tests know.
        started = parser0.started_program(content) if conversation else None
        begins_with = {"program": started} if started else {}
        chunks = model0.extract_chunks(readable_xml or flat_xml)
        total_chunks = len(chunks)
        parallel = model0.boundary_concurrency(state.get("requestedConcurrency"), boundary_step, config)
        await self.store.set_parallel_requests(job_id, parallel)
        mode = f" ({parallel} requests in parallel)" if parallel > 1 else ""
        await self.store.stage(job_id, "boundaries", total_chunks, f"Checking 0 of {total_chunks} terminal chunks for event boundaries{mode}.")
        await self.store.stage(job_id, "annotate", 0, "Waiting for the first event to be delimited.")

        # Boundaries are found in chunk order. As soon as one closes an event,
        # that event goes to the annotator while later chunks are still checked.
        events: list[model1.Event] = []
        predictions: list[str] = []
        ready: asyncio.Queue[model1.Event | None] = asyncio.Queue()
        progress = {"chunks_done": 0, "boundaries": 0}
        # Local inference: one request at a time across both models (they share the machine).
        # A remote API bounds boundary requests by `parallel`; annotation adds one more.
        limiter = RequestLimiter(1) if is_local_inference(config) else None

        def expected_events() -> tuple[int, bool]:
            """Best known number of events, and whether it is final."""
            if progress["chunks_done"] >= total_chunks:
                return len(events), True
            if not events:
                return 0, False
            # Extrapolate the event rate seen so far over the chunks left.
            return max(len(events) + 1, round(len(events) * total_chunks / max(progress["chunks_done"], 1))), False

        def model_seconds(priority: int) -> float | None:
            """How long the model worked for one step; only known when it does one thing at a time."""
            return limiter.seconds.get(priority, 0.0) if limiter is not None else None

        async def report_annotations() -> None:
            total, final = expected_events()
            label = f"{total}" if final else f"about {total}"
            await self.store.progress(
                job_id, "annotate", len(predictions), total,
                f"Generated {len(predictions)} of {label} event summaries.", estimated=not final,
                seconds=model_seconds(RequestLimiter.SUMMARY_PRIORITY),
            )

        async def find_boundaries(client: httpx.AsyncClient) -> None:
            splitter = EventSplitter(flat_xml)
            readable = EventSplitter(readable_xml) if readable_xml else None
            program: str | None = None  # Of the event that is still open.

            def hand_over(event_xml: str | None, prompt_xml: str | None = None) -> None:
                if event_xml is not None:
                    event = model1.Event(idx=len(events), xml=event_xml, prompt_xml=prompt_xml, program=program)
                    events.append(event)
                    ready.put_nowait(event)

            try:
                async for _, chunk, is_new in model0.stream_boundary_decisions(chunks, client, parallel, control.checkpoint, boundary_step, defer_long_retries=True, limiter=limiter, **begins_with):
                    progress["chunks_done"] += 1
                    progress["boundaries"] += int(is_new)
                    hand_over(
                        splitter.advance(chunk.ts, is_new),
                        readable.advance(chunk.ts, is_new) if readable else None,
                    )
                    program = getattr(chunk, "program", None) or program
                    await self.store.progress(
                        job_id, "boundaries", progress["chunks_done"], total_chunks,
                        f"Checked {progress['chunks_done']} of {total_chunks} chunks; found {progress['boundaries']} event boundaries{mode}.",
                        seconds=model_seconds(RequestLimiter.BOUNDARY_PRIORITY),
                    )
                    await report_annotations()
                    await control.checkpoint()
                hand_over(splitter.finish(), readable.finish() if readable else None)
            finally:
                ready.put_nowait(None)  # Always release the annotator.
            await self.store.complete_stage(job_id, "boundaries", f"Detected {progress['boundaries']} event boundaries across {total_chunks} chunks.")

        async def annotate_events_as_ready(client: httpx.AsyncClient) -> None:
            while (event := await ready.get()) is not None:
                # A pause can arrive while waiting for an event; do not start a request through it.
                await control.checkpoint()
                async with limiter.slot(RequestLimiter.SUMMARY_PRIORITY) if limiter is not None else contextlib.nullcontext():
                    result = await model1.annotate_one(events, event.idx, client, annotate_step, defer_long_retries=True)
                if result is not None:
                    line = model1.event_line(event, result, event.xml)
                    predictions.append(line)
                    await self.store.add_annotation(job_id, line)
                await report_annotations()
                await control.checkpoint()

        async with httpx.AsyncClient() as client:
            async def report_inference(kind: str, detail: str) -> None:
                await self.store.record_inference(job_id, kind, detail)

            observer_token = observer.set(report_inference)
            checkpoint_token = checkpoint.set(control.checkpoint)
            try:
                async with record_job_inference(self.store, job_id):
                    await run_together(
                        find_boundaries(client),
                        annotate_events_as_ready(client),
                    )
            finally:
                checkpoint.reset(checkpoint_token)
                observer.reset(observer_token)

        await self.store.complete_stage(job_id, "annotate", f"Generated {len(predictions)} event summaries.")
        await self.store.stage(job_id, "finalize", 1, "Formatting results for the AutoDocs application.")
        outcome = "Analysis results are ready to save."
        if annotate_step.prompt_style == "conversation":
            outcome = await self._look_back(job_id, control, events, predictions, annotate_step)
        result = {
            "models": models_used(boundary_step, annotate_step),
            "content": predictions,
        }
        await self.store.progress(job_id, "finalize", 1, 1, "Analysis results formatted successfully.")
        await self.store.complete_stage(job_id, "finalize", outcome)
        await self.store.completed(job_id, result)

    async def _look_back(self, job_id: str, control: JobControl, events: list[model1.Event], predictions: list[str], step: StepConfig) -> str:
        """Ask Model 1 about all events together: what went wrong, what worked, and which belong together.

        The events took hours to describe; they are kept when one of this fails.
        """
        found = ""

        async def report(purpose: str) -> None:
            await self.store.progress(job_id, "finalize", 0, 1, f"{purpose}{found}.")

        async def report_inference(kind: str, detail: str) -> None:
            await self.store.record_inference(job_id, kind, detail)

        async def add(line: str) -> None:
            predictions.append(line)
            await self.store.add_annotation(job_id, line)

        async def attempt(name: str, work: Callable[[], Awaitable[str]]) -> str:
            try:
                return await work()
            except (httpx.HTTPError, RuntimeError) as error:
                if contains_trace_persistence_error(error):
                    raise
                logger.exception("job %s: the %s are incomplete", job_id, name)
                return f"The {name} are incomplete ({type(error).__name__}). All events are kept."

        observer_token = observer.set(report_inference)
        checkpoint_token = checkpoint.set(control.checkpoint)
        try:
            async with httpx.AsyncClient() as client, record_job_inference(self.store, job_id):
                options = dict(before_request=control.checkpoint, on_request=report, defer_long_retries=True)
                next_index = len(events)

                async def mark() -> str:
                    nonlocal next_index
                    # Numbers of requests that failed are not used again.
                    first_index, next_index = next_index, next_index + len(events) + 1
                    found_marks, requests = await marks.find_marks(events, client, step, first_index=first_index, **options)
                    next_index = first_index + requests
                    if found_marks:
                        await add(marks.marks_line(first_index, found_marks))
                    count = list(found_marks.values()).count(marks.ERROR)
                    return f"Marked {count} error{'' if count == 1 else 's'}."

                event_outcomes: dict[int, str] = {}

                async def judge() -> str:
                    nonlocal next_index
                    first_index, next_index = next_index, next_index + 2 * len(events) + 2
                    found_outcomes, requests = await outcomes.find_outcomes(events, client, step, first_index=first_index, **options)
                    next_index = first_index + requests
                    event_outcomes.update(found_outcomes)
                    if found_outcomes:
                        await add(outcomes.outcomes_line(first_index, found_outcomes))
                    return f"{list(found_outcomes.values()).count('failure')} of {len(found_outcomes)} steps failed."

                async def group() -> str:
                    nonlocal found
                    count = 0
                    async for branch in branches.find_branches(events, client, step, first_index=next_index, outcomes=event_outcomes, **options):
                        count += 1
                        found = f"; found {count} branches so far"
                        await add(branches.branch_line(branch))
                    return f"Grouped the annotations into {count} branches."

                return f"{await attempt('marks for errors', mark)} {await attempt('outcomes', judge)} {await attempt('branches', group)}"
        finally:
            checkpoint.reset(checkpoint_token)
            observer.reset(observer_token)


async def run_together(*coroutines) -> None:
    """Run coroutines side by side; the first failure cancels the others and is raised."""
    tasks = [asyncio.create_task(coroutine) for coroutine in coroutines]
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_EXCEPTION)
        for task in done:
            task.result()  # Re-raises the first failure.
        await asyncio.gather(*tasks)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
