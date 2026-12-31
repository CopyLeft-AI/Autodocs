// External
import { describe, expect, test } from 'bun:test';

// Ours
import { logEntries } from '../app/components/InferenceLog';

const entry = (at: string, kind: string, message: string) => ({ at: `2026-12-31T21:${at}Z`, kind, message });

describe('the inference log', () => {
  test('shows a request that ended once, and one that runs as started', () => {
    const timeline = [
      entry('01:00', 'inference-start', 'request a · attempt 1/6'),
      entry('02:00', 'inference-success', 'request a · attempt 1/6 · completed in 60 seconds'),
      entry('02:01', 'inference-start', 'request b · attempt 1/6'),
      entry('03:00', 'inference-cut', 'request b · attempt 1/6 · stopped'),
      entry('03:01', 'inference-start', 'request c · attempt 1/6'),
    ];
    expect(logEntries({ timeline }).map((event) => event.kind)).toEqual(['inference-start', 'inference-cut', 'inference-success']);
  });

  test('shows an error that is in both lists once, and keeps old ones', () => {
    const error = entry('02:00', 'inference-error', 'request a\nReadTimeout');
    const old = entry('00:10', 'inference-error', 'request z\nReadTimeout');
    expect(logEntries({ timeline: [error], inferenceErrors: [old, error] })).toEqual([error, old]);
  });
});
