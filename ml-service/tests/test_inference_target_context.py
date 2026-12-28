"""Source-index provenance across models, retries and concurrency."""

import asyncio
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from config import StepConfig
import model0
import model1

from inference_retry import (
    IncompleteInferenceResponse,
    InferenceTarget,
    inference_attempt,
    inference_target,
    run_inference,
)


def step(name="boundaries", retries=0):
    return StepConfig(
        base_url="http://llama.invalid:18080",
        step=name,
        backend="llamacpp",
        model="synthetic-model",
        request_retries=retries,
        summary_word_limit=50,
        max_tokens=200,
    )


class InferenceTargetValidationTests(unittest.TestCase):
    def test_exactly_one_index_required(self):
        for kwargs in (
            {},
            {"chunk_index": 1, "event_index": 2},
            {"chunk_index": -1},
            {"event_index": -1},
            {"chunk_index": True},
            {"event_index": "3"},
        ):
            with self.subTest(kwargs=kwargs):
                with self.assertRaises(ValueError):
                    InferenceTarget(**kwargs)

    def test_zero_and_noncontiguous_indexes_are_valid(self):
        self.assertEqual(
            InferenceTarget(chunk_index=0).chunk_index, 0
        )
        self.assertEqual(
            InferenceTarget(event_index=37).event_index, 37
        )


class InferenceTargetContextTests(unittest.IsolatedAsyncioTestCase):
    async def test_model0_uses_original_chunk_index(self):
        seen = []
        chunks = [
            SimpleNamespace(ts=i, text="synthetic")
            for i in range(3)
        ]

        async def fake_classify(client, prompt, config, **kwargs):
            async def operation():
                attempt = inference_attempt.get()
                target = inference_target.get()

                self.assertIsNotNone(attempt)
                self.assertIsNotNone(target)

                seen.append((
                    attempt.chunk_index,
                    attempt.event_index,
                    target.chunk_index,
                ))

                return "new"

            return await run_inference(config, operation)

        with (
            patch.object(
                model0, "plan_decisions",
                return_value=[True, None, True],
            ),
            patch.object(
                model0, "history_enabled",
                return_value=True,
            ),
            patch.object(
                model0, "build_prompt",
                return_value="Synthetic prompt",
            ),
            patch.object(
                model0, "classify_chunk",
                new=fake_classify,
            ),
        ):
            results = [
                (index, verdict)
                async for index, _, verdict
                in model0.stream_boundary_decisions(
                    chunks, None, step=step()
                )
            ]

        self.assertEqual(results, [
            (0, True),
            (1, True),
            (2, True),
        ])

        # Only chunk 1 needed a model call.
        self.assertEqual(seen, [(1, None, 1)])
        self.assertIsNone(inference_target.get())
        self.assertIsNone(inference_attempt.get())

    async def test_model1_uses_event_idx_not_list_position(self):
        # The source ID is deliberately not the list position.
        events = [
            model1.Event(idx=37, xml="<event>synthetic</event>")
        ]

        seen = []

        async def fake_generate(client, instruction, config, **kwargs):
            async def operation():
                attempt = inference_attempt.get()
                target = inference_target.get()

                self.assertIsNotNone(attempt)
                self.assertIsNotNone(target)

                seen.append((
                    attempt.event_index,
                    attempt.chunk_index,
                    target.event_index,
                ))

                return '{"depth": 2, "annotation": "Synthetic"}'

            return await run_inference(config, operation)

        with (
            patch.object(
                model1, "make_flush_package",
                return_value={"target_idxs": [0]},
            ),
            patch.object(
                model1, "build_instruction",
                return_value="Synthetic instruction",
            ),
            patch.object(
                model1, "estimate_tokens",
                return_value=10,
            ),
            patch.object(
                model1, "history_budget",
                return_value=0,
            ),
            patch.object(
                model1, "generate",
                new=fake_generate,
            ),
        ):
            result = await model1.annotate_one(
                events,
                0,
                None,
                step=step("annotate"),
            )

        self.assertEqual(
            seen,
            [(37, None, 37)],
        )
        self.assertEqual(
            result,
            {"depth": 2, "summary": "Synthetic"},
        )
        self.assertEqual(events[0].summary_xml, "Synthetic")
        self.assertIsNone(inference_target.get())
        self.assertIsNone(inference_attempt.get())

    async def test_retry_preserves_target_index(self):
        attempts = []
        token = inference_target.set(
            InferenceTarget(chunk_index=5)
        )

        async def operation():
            attempt = inference_attempt.get()

            attempts.append((
                attempt.request_group_id,
                attempt.attempt_no,
                attempt.chunk_index,
                attempt.event_index,
            ))

            if attempt.attempt_no == 1:
                raise IncompleteInferenceResponse(
                    "Synthetic stream interruption"
                )

            return "completed"

        try:
            with patch(
                "inference_retry.asyncio.sleep",
                new_callable=AsyncMock,
            ):
                result = await run_inference(
                    step(retries=1), operation
                )
        finally:
            inference_target.reset(token)

        self.assertEqual(result, "completed")
        self.assertEqual(
            [x[1:] for x in attempts],
            [(1, 5, None), (2, 5, None)],
        )
        self.assertEqual(attempts[0][0], attempts[1][0])
        self.assertIsNone(inference_target.get())

    async def test_parallel_targets_are_isolated(self):
        async def work(index):
            token = inference_target.set(
                InferenceTarget(event_index=index)
            )

            try:
                async def operation():
                    before = inference_attempt.get()
                    await asyncio.sleep(0)
                    after = inference_attempt.get()

                    self.assertEqual(before, after)
                    self.assertEqual(
                        inference_target.get().event_index,
                        index,
                    )

                    return before

                return await run_inference(
                    step("annotate"), operation
                )
            finally:
                inference_target.reset(token)

        first, second = await asyncio.gather(
            work(2),
            work(17),
        )

        self.assertEqual(
            (first.event_index, second.event_index),
            (2, 17),
        )
        self.assertNotEqual(
            first.request_group_id,
            second.request_group_id,
        )
        self.assertIsNone(inference_target.get())

    async def test_exception_restores_target(self):
        async def broken_classifier(client, prompt, config, **kwargs):
            self.assertEqual(
                inference_target.get().chunk_index,
                0,
            )
            raise ValueError("Synthetic classification error")

        chunks = [SimpleNamespace(ts=0, text="synthetic")]

        with (
            patch.object(
                model0, "plan_decisions",
                return_value=[None],
            ),
            patch.object(
                model0, "history_enabled",
                return_value=True,
            ),
            patch.object(
                model0, "build_prompt",
                return_value="Synthetic prompt",
            ),
            patch.object(
                model0, "classify_chunk",
                new=broken_classifier,
            ),
        ):
            with self.assertRaisesRegex(
                ValueError,
                "Synthetic classification error",
            ):
                async for _ in model0.stream_boundary_decisions(
                    chunks, None, step=step()
                ):
                    pass

        self.assertIsNone(inference_target.get())


if __name__ == "__main__":
    unittest.main()
