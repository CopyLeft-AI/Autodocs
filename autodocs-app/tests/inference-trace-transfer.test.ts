import assert from 'node:assert/strict';
import test from 'node:test';

import {
  traceIdFor,
  validateLiveTraces,
  validateTraceBatch,
} from '../app/lib/server/recordings/trace-transfer-validate.ts';

const job = '47b75ca0-68b4-4b6c-8e7c-5f19e337767d';
const group = 'f8b9841b-83d6-4f37-8b84-e7c3626de1a6';
const id = traceIdFor(job, group, 1);

function good() {
  return {
    records: [{
      sha256: 'a'.repeat(64),
      trace: {
        id,
        job_id: job,
        request_group_id: group,
        attempt_no: 1,
        model_step: 'annotate',
        model_backend: 'llamacpp',
        model_name: 'test-model',
        chunk_index: null,
        event_index: 37,
        prompt_text: 'private prompt',
        request_settings: {
          model: 'test-model',
          max_tokens: 2000,
          stream: true,
        },
        thinking_enabled: false,
        status: 'completed',
        error_text: null,
        started_at: '2026-01-01T10:00:00+00:00',
        finished_at: '2026-01-01T10:00:01+00:00',
        reasoning_text: 'secret thinking',
        answer_text: 'answer',
        finish_reason: 'stop',
        prompt_tokens: 10,
        reasoning_tokens: null,
        completion_tokens: 6,
        total_tokens: 16,
        response_usage: { total_tokens: 16 },
      },
    }],
    has_more: false,
    next_cursor: null as string | null,
  };
}

test('UUIDv5 matches Python uuid.NAMESPACE_URL', () => {
  assert.equal(
    id,
    'beb98441-3493-5ddd-9ae7-4fb6cb835309',
  );
});

test('accept valid private Model-1 trace', () => {
  const result = validateTraceBatch(good(), job);

  assert.equal(result.records[0].trace.event_index, 37);
  assert.equal(
    result.records[0].trace.prompt_text,
    'private prompt',
  );
});

test('accept empty transfer page', () => {
  assert.deepEqual(
    validateTraceBatch({
      records: [],
      has_more: false,
      next_cursor: null,
    }, job),
    {
      records: [],
      has_more: false,
      next_cursor: null,
    },
  );
});

test('reject cross-job trace', () => {
  const batch = good();
  batch.records[0].trace.job_id = group;

  assert.throws(
    () => validateTraceBatch(batch, job),
    /Cross-job/,
  );
});

test('reject manipulated attempt identity', () => {
  const batch = good();
  batch.records[0].trace.attempt_no = 2;

  assert.throws(
    () => validateTraceBatch(batch, job),
    /ID mismatch/,
  );
});

test('reject Model-0/Model-1 index confusion', () => {
  const batch = good();
  batch.records[0].trace.model_step = 'boundaries';

  assert.throws(
    () => validateTraceBatch(batch, job),
    /target/,
  );
});

test('accept the thinking budgets llama.cpp was asked for', () => {
  const batch = good();

  Object.assign(
    batch.records[0].trace.request_settings,
    { reasoning_budget_tokens: 5000, thinking_budget_tokens: 5000 },
  );

  assert.doesNotThrow(() => validateTraceBatch(batch, job));
});

test('reject forbidden settings and unexpected fields', () => {
  const batch = good();

  Object.assign(
    batch.records[0].trace.request_settings,
    { api_key: 'must-not-be-saved' },
  );

  assert.throws(
    () => validateTraceBatch(batch, job),
    /Forbidden/,
  );

  const second = good();

  Object.assign(
    second.records[0].trace,
    { unknown: true },
  );

  assert.throws(
    () => validateTraceBatch(second, job),
    /Unexpected trace fields/,
  );
});

test('reject negative counters and inconsistent times', () => {
  const batch = good();
  batch.records[0].trace.prompt_tokens = -1;

  assert.throws(
    () => validateTraceBatch(batch, job),
    /prompt_tokens/,
  );

  const second = good();
  second.records[0].trace.finished_at =
    '2026-01-01T09:00:00+00:00';

  assert.throws(
    () => validateTraceBatch(second, job),
    /time ordering/,
  );
});

test('reject inconsistent continuation cursor', () => {
  const batch = good();
  batch.has_more = true;

  assert.throws(
    () => validateTraceBatch(batch, job),
    /continuation cursor/,
  );

  const second = good();
  second.next_cursor = id;

  assert.throws(
    () => validateTraceBatch(second, job),
    /Unexpected continuation/,
  );
});

test('reject invalid SHA-256 and oversized batches', () => {
  const batch = good();
  batch.records[0].sha256 = 'invalid-checksum';

  assert.throws(
    () => validateTraceBatch(batch, job),
    /checksum/,
  );

  const second = good();

  second.records = Array.from(
    { length: 21 },
    () => good().records[0],
  );

  assert.throws(
    () => validateTraceBatch(second, job),
    /batch size/,
  );
});

test('traces of a running job are checked one by one, in any order', () => {
  const [entry] = good().records;
  assert.equal(validateLiveTraces({ records: [entry], has_more: true }, job).hasMore, true);
  assert.throws(() => validateLiveTraces({ records: [entry], has_more: false }, group), /Cross-job/);
  assert.throws(() => validateLiveTraces(good(), job), /fields/);
});
