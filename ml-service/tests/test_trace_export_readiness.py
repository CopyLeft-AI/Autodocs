"""Finalized ML inference trace export tests."""

import asyncio
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from job_runner import JobRunner
from job_store import JobStore, TraceExportNotReady
from job_trace_context import TracePersistenceError


class TraceExportReadinessTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temporary = tempfile.TemporaryDirectory(
            prefix="autodocs-export-readiness-"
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

    async def test_new_job_has_no_export_permission(self):
        state = await self.store.status(self.job)

        self.assertIs(
            state["traceExportReady"],
            False,
        )

        with self.assertRaises(TraceExportNotReady):
            await self.store.read_finalized_inference_trace_batch(
                self.job
            )

        self.assertFalse(
            await self.store.mark_trace_export_ready(
                self.job
            )
        )

    async def test_failed_job_requires_finalization(self):
        await self.store.failed(
            self.job,
            "Synthetic failure",
        )

        with self.assertRaises(TraceExportNotReady):
            await self.store.read_finalized_inference_trace_batch(
                self.job
            )

        # KORRIGIERT:
        # Dieser Ausdruck entspricht der tatsächlichen Fehlermeldung.
        with self.assertRaisesRegex(
            ValueError,
            "before trace export is finalized",
        ):
            await self.store.delete_inactive(
                self.job
            )

        self.assertTrue(
            await self.store.mark_trace_export_ready(
                self.job
            )
        )

        self.assertTrue(
            await self.store.mark_trace_export_ready(
                self.job
            )
        )

        result = await self.store.read_finalized_inference_trace_batch(
            self.job
        )

        self.assertEqual(
            result["records"],
            [],
        )

        restarted = JobStore(str(self.root))

        self.assertTrue(
            (await restarted.status(self.job))[
                "traceExportReady"
            ]
        )

        with self.assertRaisesRegex(
            ValueError,
            "export finalized",
        ):
            await restarted.write_inference_trace(
                self.job,
                {},
            )

        await restarted.delete_inactive(self.job)

        with self.assertRaises(KeyError):
            await restarted.status(self.job)

    async def test_cancel_queued_job_seals_without_worker(self):
        runner = JobRunner(self.store)

        state = await runner.cancel(self.job)

        self.assertEqual(
            state["status"],
            "cancelled",
        )

        self.assertTrue(
            state["traceExportReady"]
        )

        batch = await self.store.read_finalized_inference_trace_batch(
            self.job
        )

        self.assertEqual(
            batch["records"],
            [],
        )

    async def test_active_cancel_waits_for_task_cleanup(self):
        runner = JobRunner(self.store)

        started = asyncio.Event()
        cleaned_up = asyncio.Event()

        async def synthetic_run(job_id):
            started.set()

            try:
                await asyncio.Event().wait()

            except asyncio.CancelledError:
                await asyncio.sleep(0.02)
                cleaned_up.set()
                raise

        with patch.object(
            runner,
            "_run",
            synthetic_run,
        ):
            supervisor = asyncio.create_task(
                runner._run_supervised(self.job)
            )

            await asyncio.wait_for(
                started.wait(),
                3,
            )

            immediate = await runner.cancel(
                self.job
            )

            self.assertEqual(
                immediate["status"],
                "cancelled",
            )

            self.assertFalse(
                immediate["traceExportReady"]
            )

            with self.assertRaises(TraceExportNotReady):
                await self.store.read_finalized_inference_trace_batch(
                    self.job
                )

            await asyncio.wait_for(
                supervisor,
                3,
            )

        self.assertTrue(
            cleaned_up.is_set()
        )

        self.assertTrue(
            (await self.store.status(self.job))[
                "traceExportReady"
            ]
        )

    async def test_successful_supervisor_finalizes(self):
        runner = JobRunner(self.store)

        async def synthetic_run(job_id):
            await self.store.completed(
                job_id,
                {
                    "models": {},
                    "content": [],
                },
            )

        with patch.object(
            runner,
            "_run",
            synthetic_run,
        ):
            await runner._run_supervised(
                self.job
            )

        state = await self.store.status(self.job)

        self.assertEqual(
            state["status"],
            "completed",
        )

        self.assertTrue(
            state["traceExportReady"]
        )

    async def test_trace_persistence_failure_prevents_seal(self):
        runner = JobRunner(self.store)

        async def synthetic_run(job_id):
            raise TracePersistenceError(
                "Synthetic trace persistence failure"
            )

        with patch.object(
            runner,
            "_run",
            synthetic_run,
        ):
            await runner._run_supervised(
                self.job
            )

        state = await self.store.status(self.job)

        self.assertEqual(
            state["status"],
            "failed",
        )

        self.assertFalse(
            state["traceExportReady"]
        )

        with self.assertRaises(TraceExportNotReady):
            await self.store.read_finalized_inference_trace_batch(
                self.job
            )

    async def test_scheduled_retry_cannot_be_finalized(self):
        self.assertTrue(
            await self.store.running(
                self.job
            )
        )

        self.assertTrue(
            await self.store.defer_network_retry(
                self.job,
                1,
                1.0,
            )
        )

        self.assertEqual(
            (await self.store.status(self.job))[
                "status"
            ],
            "queued",
        )

        self.assertFalse(
            await self.store.mark_trace_export_ready(
                self.job
            )
        )

    async def test_restart_recovery_keeps_export_blocked(self):
        await self.store.running(self.job)

        queued = await self.store.pending_job_ids()

        self.assertIn(
            self.job,
            queued,
        )

        self.assertFalse(
            (await self.store.status(self.job))[
                "traceExportReady"
            ]
        )


if __name__ == "__main__":
    unittest.main()
