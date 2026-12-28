"""Regression tests for the provider response capture layer."""

import json
import unittest

from inference_trace import ChatResponseCapture


class ChatResponseCaptureTests(unittest.TestCase):
    def test_model0_nonstream_answer_without_reasoning(self):
        capture = ChatResponseCapture()
        capture.consume_nonstream({
            "choices": [{
                "index": 0,
                "finish_reason": "stop",
                "message": {
                    "content": "1760000000.200 new event",
                },
            }],
            "usage": {
                "prompt_tokens": 400,
                "completion_tokens": 17,
                "total_tokens": 417,
            },
        })

        value = capture.snapshot()
        self.assertEqual(
            value["answer_text"],
            "1760000000.200 new event",
        )
        self.assertIsNone(value["reasoning_text"])
        self.assertEqual(value["finish_reason"], "stop")
        self.assertEqual(value["prompt_tokens"], 400)
        self.assertEqual(value["completion_tokens"], 17)
        self.assertIsNone(value["reasoning_tokens"])

    def test_model0_truncation_retains_reasoning_and_empty_answer(self):
        capture = ChatResponseCapture()
        capture.consume_nonstream({
            "choices": [{
                "finish_reason": "length",
                "message": {
                    "reasoning_content": "Need to inspect the context.",
                    "content": "",
                },
            }],
            "usage": {
                "completion_tokens": 32,
                "completion_tokens_details": {
                    "reasoning_tokens": 32,
                },
            },
        })

        value = capture.snapshot()
        self.assertEqual(value["reasoning_text"],
                         "Need to inspect the context.")
        self.assertEqual(value["answer_text"], "")
        self.assertEqual(value["finish_reason"], "length")
        self.assertEqual(value["reasoning_tokens"], 32)

    def test_model1_stream_separates_reasoning_from_answer(self):
        capture = ChatResponseCapture()

        capture.consume_stream_packet({
            "choices": [{
                "index": 0,
                "delta": {"reasoning_content": "Inspect "},
            }],
        })
        capture.consume_stream_packet({
            "choices": [{
                "index": 0,
                "delta": {"reasoning_content": "the command."},
            }],
        })
        capture.consume_stream_packet({
            "choices": [{
                "index": 0,
                "delta": {"content": '{"depth": 0, '},
            }],
        })
        capture.consume_stream_packet({
            "choices": [{
                "index": 0,
                "delta": {"content": '"annotation": "List files"}'},
                "finish_reason": "stop",
            }],
        })

        # Some providers send usage in a final packet without choices.
        capture.consume_stream_packet({
            "choices": [],
            "usage": {
                "prompt_tokens": 100,
                "completion_tokens": 70,
                "total_tokens": 170,
                "completion_tokens_details": {
                    "reasoning_tokens": 45,
                },
            },
        })

        value = capture.snapshot()
        self.assertEqual(
            value["reasoning_text"],
            "Inspect the command.",
        )
        self.assertEqual(
            value["answer_text"],
            '{"depth": 0, "annotation": "List files"}',
        )
        self.assertEqual(value["finish_reason"], "stop")
        self.assertEqual(value["reasoning_tokens"], 45)
        self.assertEqual(value["total_tokens"], 170)

    def test_partial_stream_remains_inspectable(self):
        capture = ChatResponseCapture()
        capture.consume_stream_packet({
            "choices": [{
                "delta": {"reasoning_content": "Partial reasoning"},
            }],
        })

        value = capture.snapshot()
        self.assertEqual(
            value["reasoning_text"],
            "Partial reasoning",
        )
        self.assertIsNone(value["answer_text"])
        self.assertIsNone(value["finish_reason"])

    def test_missing_usage_is_not_estimated(self):
        capture = ChatResponseCapture()
        capture.consume_nonstream({
            "choices": [{
                "message": {
                    "reasoning_content": "Many words here",
                    "content": "Result",
                },
            }],
        })

        value = capture.snapshot()
        for field in (
            "prompt_tokens",
            "reasoning_tokens",
            "completion_tokens",
            "total_tokens",
            "response_usage",
        ):
            self.assertIsNone(value[field])

    def test_usage_rejects_invalid_counters(self):
        capture = ChatResponseCapture()
        capture.consume_nonstream({
            "choices": [],
            "usage": {
                "prompt_tokens": True,
                "completion_tokens": -5,
                "reasoning_tokens": "12",
                "total_tokens": 20,
            },
        })

        value = capture.snapshot()
        self.assertIsNone(value["prompt_tokens"])
        self.assertIsNone(value["completion_tokens"])
        self.assertIsNone(value["reasoning_tokens"])
        self.assertEqual(value["total_tokens"], 20)

    def test_alternate_reasoning_field(self):
        capture = ChatResponseCapture()
        capture.consume_nonstream({
            "choices": [{
                "message": {
                    "reasoning": "Provider reasoning",
                    "content": "Final answer",
                },
            }],
        })

        self.assertEqual(
            capture.snapshot()["reasoning_text"],
            "Provider reasoning",
        )

    def test_does_not_duplicate_reasoning_aliases(self):
        capture = ChatResponseCapture()
        capture.consume_stream_packet({
            "choices": [{
                "delta": {
                    "reasoning_content": "Once",
                    "reasoning": "Once",
                },
            }],
        })

        self.assertEqual(
            capture.snapshot()["reasoning_text"],
            "Once",
        )

    def test_does_not_conflate_multiple_choices(self):
        capture = ChatResponseCapture()
        capture.consume_nonstream({
            "choices": [
                {
                    "index": 0,
                    "message": {"content": "Correct"},
                },
                {
                    "index": 1,
                    "message": {"content": "Alternative"},
                },
            ],
        })

        self.assertEqual(
            capture.snapshot()["answer_text"],
            "Correct",
        )

    def test_embedded_think_tags_remain_original_answer(self):
        capture = ChatResponseCapture()
        original = "<think>Text</think>Answer"
        capture.consume_nonstream({
            "choices": [{
                "message": {"content": original},
            }],
        })

        value = capture.snapshot()
        self.assertEqual(value["answer_text"], original)
        self.assertIsNone(value["reasoning_text"])

    def test_json_serializable_and_separate_attempts(self):
        first = ChatResponseCapture()
        second = ChatResponseCapture()

        first.consume_nonstream({
            "choices": [{
                "message": {"content": "First attempt"},
            }],
        })
        second.consume_nonstream({
            "choices": [{
                "message": {"content": "Second attempt"},
            }],
        })

        self.assertNotEqual(
            first.snapshot()["answer_text"],
            second.snapshot()["answer_text"],
        )
        json.dumps(first.snapshot())
        json.dumps(second.snapshot())


if __name__ == "__main__":
    unittest.main()
