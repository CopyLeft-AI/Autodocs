"""Tests for per-attempt inference identity and context isolation."""

import asyncio
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import UUID

from inference_retry import (
    IncompleteInferenceResponse,
    inference_attempt,
    observer,
    run_inference,
    subject,
)


def step(retries=0):
    return SimpleNamespace(
        step="boundaries",
        backend="llamacpp",
        model="synthetic-model",
        request_retries=retries,
    )


class InferenceAttemptContextTests(
    unittest.IsolatedAsyncioTestCase
):
    async def test_success_and_context_cleanup(self):
        token = subject.set("chunk 3/7")
        try:
            async def operation():
                attempt = inference_attempt.get()
                self.assertIsNotNone(attempt)
                self.assertEqual(attempt.attempt_no, 1)
                self.assertEqual(attempt.model_step, "boundaries")
                self.assertEqual(attempt.model_backend, "llamacpp")
                self.assertEqual(attempt.model_name, "synthetic-model")
                self.assertEqual(attempt.subject, "chunk 3/7")
                UUID(attempt.request_group_id)
                return "new event"

            self.assertIsNone(inference_attempt.get())
            self.assertEqual(
                await run_inference(step(), operation),
                "new event",
            )
            self.assertIsNone(inference_attempt.get())
        finally:
            subject.reset(token)

    async def test_retry_shares_request_group(self):
        attempts = []
        timeline = []

        async def write(kind, message):
            self.assertIsNone(inference_attempt.get())
            timeline.append(kind)

        async def operation():
            attempt = inference_attempt.get()
            attempts.append(attempt)
            if attempt.attempt_no == 1:
                raise IncompleteInferenceResponse(
                    "Synthetic interrupted response"
                )
            return "old event"

        token = observer.set(write)
        try:
            with patch(
                "inference_retry.asyncio.sleep",
                new_callable=AsyncMock,
            ) as sleep:
                result = await run_inference(
                    step(retries=1), operation
                )
                sleep.assert_awaited_once_with(10.0)
        finally:
            observer.reset(token)

        self.assertEqual(result, "old event")
        self.assertEqual(
            [x.attempt_no for x in attempts],
            [1, 2],
        )
        self.assertEqual(
            attempts[0].request_group_id,
            attempts[1].request_group_id,
        )
        self.assertEqual(
            timeline,
            [
                "inference-start",
                "inference-retry",
                "inference-start",
                "inference-success",
            ],
        )
        self.assertIsNone(inference_attempt.get())

    async def test_independent_requests_have_unique_groups(self):
        async def operation():
            return inference_attempt.get()

        first = await run_inference(step(), operation)
        second = await run_inference(step(), operation)

        self.assertNotEqual(
            first.request_group_id,
            second.request_group_id,
        )
        self.assertEqual(first.attempt_no, 1)
        self.assertEqual(second.attempt_no, 1)

    async def test_parallel_requests_are_isolated(self):
        async def operation():
            before = inference_attempt.get()
            await asyncio.sleep(0)
            after = inference_attempt.get()
            self.assertEqual(before, after)
            return before

        first, second = await asyncio.gather(
            run_inference(step(), operation),
            run_inference(step(), operation),
        )

        self.assertNotEqual(
            first.request_group_id,
            second.request_group_id,
        )
        self.assertIsNone(inference_attempt.get())

    async def test_nested_request_restores_outer_context(self):
        async def inner():
            return inference_attempt.get()

        async def outer():
            before = inference_attempt.get()
            nested = await run_inference(step(), inner)
            after = inference_attempt.get()

            self.assertEqual(before, after)
            self.assertNotEqual(
                before.request_group_id,
                nested.request_group_id,
            )
            return nested

        result = await run_inference(step(), outer)

        self.assertEqual(result.attempt_no, 1)
        self.assertIsNone(inference_attempt.get())

    async def test_exception_restores_context(self):
        async def operation():
            self.assertIsNotNone(inference_attempt.get())
            raise ValueError("Synthetic error")

        with self.assertRaisesRegex(ValueError, "Synthetic"):
            await run_inference(step(), operation)

        self.assertIsNone(inference_attempt.get())

    async def test_cancellation_restores_context(self):
        async def operation():
            self.assertIsNotNone(inference_attempt.get())
            raise asyncio.CancelledError()

        with self.assertRaises(asyncio.CancelledError):
            await run_inference(step(), operation)

        self.assertIsNone(inference_attempt.get())


if __name__ == "__main__":
    unittest.main()
