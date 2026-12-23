import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MODEL1_ANNOTATION_LINK_SQL,
  linkModel1AnnotationTraces,
} from '../app/lib/server/recordings/model1-inference-links.ts';

const jobId = '11111111-1111-4111-8111-111111111111';
const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const normalized = MODEL1_ANNOTATION_LINK_SQL.replace(
  /\s+/g,
  ' ',
);

test('links by original job, session and event index', () => {
  for (const expression of [
    'a.terminal_session_id = t.terminal_session_id',
    'a.ai_job_id = t.job_id',
    'a.ai_event_index = t.event_index',
    "a.origin = 'ai'",
    't.job_id = $1::uuid',
    't.terminal_session_id = $2::uuid',
    "t.model_step = 'annotate'",
  ]) {
    assert.ok(
      normalized.includes(expression),
      expression,
    );
  }
});

test('stores the correct Model-1 link role', () => {
  assert.ok(
    normalized.includes("'model1_annotation'"),
  );
});

test('idempotent and does not edit annotations', () => {
  assert.match(
    normalized,
    /ON CONFLICT .* DO NOTHING/,
  );

  assert.doesNotMatch(
    normalized,
    /\bUPDATE annotations\b|\bDELETE FROM annotations\b/i,
  );
});

test('includes failed attempts and retries', () => {
  assert.doesNotMatch(
    normalized,
    /t\.status\s*=\s*['"]completed['"]/i,
  );

  assert.doesNotMatch(
    normalized,
    /t\.attempt_no\s*=\s*1/i,
  );
});

test('passes job and session as SQL parameters', async () => {
  const calls: {
    sql: string;
    args: unknown[];
  }[] = [];

  const client = {
    async query(sql: string, args: unknown[]) {
      calls.push({ sql, args });
      return { rowCount: 3 };
    },
  };

  const count = await linkModel1AnnotationTraces(
    client as unknown as Parameters<typeof linkModel1AnnotationTraces>[0],
    jobId,
    sessionId,
  );

  assert.equal(count, 3);

  assert.deepEqual(calls, [
    {
      sql: MODEL1_ANNOTATION_LINK_SQL,
      args: [jobId, sessionId],
    },
  ]);
});

test('empty matches and SQL errors are handled', async () => {
  const empty = {
    async query() {
      return { rowCount: 0 };
    },
  };

  assert.equal(
    await linkModel1AnnotationTraces(
      empty as unknown as Parameters<typeof linkModel1AnnotationTraces>[0],
      jobId,
      sessionId,
    ),
    0,
  );

  const failed = {
    async query(): Promise<never> {
      throw new Error('Synthetic foreign-key violation');
    },
  };

  await assert.rejects(
    linkModel1AnnotationTraces(
      failed as unknown as Parameters<typeof linkModel1AnnotationTraces>[0],
      jobId,
      sessionId,
    ),
    /Synthetic foreign-key violation/,
  );
});
