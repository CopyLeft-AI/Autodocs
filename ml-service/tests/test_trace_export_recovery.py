"""Recovery and grouped-error safeguards for inference export."""

import asyncio
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from job_runner import JobRunner
from job_store import JobStore, TraceExportNotReady
from job_trace_context import (
    TracePersistenceError,
    contains_trace_persistence_error,
)


class TraceExportRecoveryTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temporary = tempfile.TemporaryDirectory(
            prefix="autodocs-trace-recovery-"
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

    async def test_recursive_detection_of_persistence_errors(self):
        direct = TracePersistenceError("Synthetic failure")
        nested = ExceptionGroup(
            "outer",
            [
                ValueError("Unrelated failure"),
                ExceptionGroup("inner", [direct]),
            ],
        )

        self.assertTrue(
            contains_trace_persistence_error(direct)
        )

        self.assertTrue(
            contains_trace_persistence_error(nested)
        )

        self.assertFalse(
            contains_trace_persistence_error(
                ExceptionGroup(
                    "ordinary errors",
                    [
                        ValueError("First"),
                        RuntimeError("Second"),
                    ],
                )
            )
        )

    async def test_nested_persistence_error_does_not_seal(self):
        runner = JobRunner(self.store)

        async def synthetic_run(job_id):
            raise ExceptionGroup(
                "Synthetic concurrent inference errors",
                [
                    RuntimeError("Another model failed"),
                    ExceptionGroup(
                        "Nested model errors",
                        [
                            TracePersistenceError(
                                "Could not persist trace"
                            )
                        ],
                    ),
                ],
            )

        with (
            patch.object(runner, "_run", synthetic_run),
            patch("job_runner.logger.exception"),
        ):
            await runner._run_supervised(self.job)

        state = await self.store.status(self.job)

        self.assertEqual(state["status"], "failed")
        self.assertIs(state["traceExportReady"], False)

        with self.assertRaises(TraceExportNotReady):
            await self.store.read_finalized_inference_trace_batch(
                self.job
            )

    async def test_actual_taskgroup_storage_failure_does_not_seal(self):
        runner = JobRunner(self.store)

        async def fail_from_model0():
            raise TracePersistenceError(
                "Synthetic Model-0 storage failure"
            )

        async def synthetic_run(job_id):
            async with asyncio.TaskGroup() as group:
                group.create_task(fail_from_model0())

        with (
            patch.object(runner, "_run", synthetic_run),
            patch("job_runner.logger.exception"),
        ):
            await runner._run_supervised(self.job)

        state = await self.store.status(self.job)

        self.assertEqual(state["status"], "failed")
        self.assertFalse(state["traceExportReady"])

    async def test_ordinary_failure_can_finalize(self):
        runner = JobRunner(self.store)

        async def synthetic_run(job_id):
            raise ValueError(
                "Synthetic processing failure without trace loss"
            )

        with (
            patch.object(runner, "_run", synthetic_run),
            patch("job_runner.logger.exception"),
        ):
            await runner._run_supervised(self.job)

        state = await self.store.status(self.job)

        self.assertEqual(state["status"], "failed")
        self.assertTrue(state["traceExportReady"])

    async def test_restart_after_completed_but_unsealed_is_blocked(self):
        self.assertTrue(await self.store.running(self.job))

        # Simulates process exit between storing the result and
        # marking the private trace export finalized.
        await self.store.completed(
            self.job,
            {"models": {}, "content": []},
        )

        restarted = JobStore(str(self.root))
        state = await restarted.status(self.job)

        self.assertEqual(state["status"], "completed")
        self.assertFalse(state["traceExportReady"])

        with self.assertRaises(TraceExportNotReady):
            await restarted.read_finalized_inference_trace_batch(
                self.job
            )

        # A fresh worker must not silently auto-seal the state.
        self.assertFalse(
            (await restarted.status(self.job))[
                "traceExportReady"
            ]
        )

    async def test_restart_after_cancel_but_before_cleanup_is_blocked(
        self,
    ):
        # JobStore.cancel() persists the cancellation first.
        # The worker may still be writing a trace at this point.
        await self.store.cancel(self.job)

        restarted = JobStore(str(self.root))
        state = await restarted.status(self.job)

        self.assertEqual(state["status"], "cancelled")
        self.assertFalse(state["traceExportReady"])

        with self.assertRaises(TraceExportNotReady):
            await restarted.read_finalized_inference_trace_batch(
                self.job
            )

        with self.assertRaisesRegex(
            ValueError,
            "before trace export is finalized",
        ):
            await restarted.delete_inactive(self.job)

    async def test_network_retry_then_success_finalizes(self):
        self.assertTrue(await self.store.running(self.job))

        self.assertTrue(
            await self.store.defer_network_retry(
                self.job, 1, 0.0
            )
        )

        state = await self.store.status(self.job)

        self.assertEqual(state["status"], "queued")
        self.assertFalse(state["traceExportReady"])

        # A new JobStore simulates a restarted service.
        restarted = JobStore(str(self.root))
        runner = JobRunner(restarted)

        async def synthetic_run(job_id):
            await restarted.completed(
                job_id,
                {"models": {}, "content": []},
            )

        with patch.object(runner, "_run", synthetic_run):
            await runner._run_supervised(self.job)

        completed = await restarted.status(self.job)

        self.assertEqual(completed["status"], "completed")
        self.assertTrue(completed["traceExportReady"])

        batch = await restarted.read_finalized_inference_trace_batch(
            self.job
        )

        self.assertEqual(batch["records"], [])


if __name__ == "__main__":
    unittest.main()
