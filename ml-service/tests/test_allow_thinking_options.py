"""Per-job allowThinking contract: strict, off by default, both models."""
import unittest
from pydantic import ValidationError
from config import ServiceConfig, StepConfig
from job_options import apply_options

class AllowThinkingTests(unittest.TestCase):
    def setUp(self):
        self.config = ServiceConfig(
            steps={
                'boundaries': StepConfig(
                    step='boundaries', backend='llamacpp', model='m0',
                    base_url='http://127.0.0.1:18080', max_tokens=32,
                ),
                'annotate': StepConfig(
                    step='annotate', backend='llamacpp', model='m1',
                    base_url='http://127.0.0.1:18080', max_tokens=2000,
                ),
            },
            remote_api_concurrency=2,
            max_concurrent_jobs=1,
            inference_location='local',
        )

    def test_default_is_off_for_both(self):
        a, b = apply_options(self.config, {})
        self.assertFalse(a.allow_thinking)
        self.assertFalse(b.allow_thinking)

    def test_explicit_false_is_off(self):
        a, b = apply_options(self.config, {'allowThinking': False})
        self.assertFalse(a.allow_thinking)
        self.assertFalse(b.allow_thinking)

    def test_true_reaches_both_without_changing_answer_limits(self):
        a, b = apply_options(self.config, {'allowThinking': True})
        self.assertTrue(a.allow_thinking)
        self.assertTrue(b.allow_thinking)
        self.assertEqual(a.max_tokens, 32)
        self.assertEqual(b.max_tokens, 2000)
        self.assertFalse(self.config.steps['boundaries'].allow_thinking)
        self.assertFalse(self.config.steps['annotate'].allow_thinking)

    def test_non_booleans_rejected(self):
        for invalid in ('true', 'false', 1, 0, None, [], {}):
            with self.subTest(value=invalid):
                with self.assertRaises(ValidationError):
                    apply_options(self.config, {'allowThinking': invalid})

    def test_model_choices_cannot_redirect_backend_or_address(self):
        a, b = apply_options(self.config, {
            'allowThinking': True,
            'boundaryModel': 'other-m0',
            'annotateModel': 'other-m1',
        })
        self.assertEqual(a.model, 'other-m0')
        self.assertEqual(b.model, 'other-m1')
        self.assertEqual(a.backend, 'llamacpp')
        self.assertEqual(b.backend, 'llamacpp')
        self.assertEqual(a.base_url, 'http://127.0.0.1:18080')
        self.assertEqual(b.base_url, 'http://127.0.0.1:18080')

if __name__ == '__main__':
    unittest.main()
