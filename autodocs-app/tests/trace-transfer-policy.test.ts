import assert from 'node:assert/strict';
import test from 'node:test';

import {
  shouldAttemptTraceImport,
} from '../app/lib/server/recordings/trace-transfer-policy.ts';

const session =
  'ea03001b-b92c-4653-a639-096dd77be522';

const token = 'T'.repeat(43);

function candidate() {
  return {
    status: 'completed',
    traceExportReady: true,
    targetSessionId: session,
    alreadyImported: false,
    transferToken: token,
  };
}

test('completed and finalized job is eligible', () => {
  assert.equal(
    shouldAttemptTraceImport(candidate()),
    true,
  );
});

test('failed and finalized job is eligible', () => {
  assert.equal(
    shouldAttemptTraceImport({
      ...candidate(),
      status: 'failed',
    }),
    true,
  );
});

test('cancelled and finalized job is eligible', () => {
  assert.equal(
    shouldAttemptTraceImport({
      ...candidate(),
      status: 'cancelled',
    }),
    true,
  );
});

test('active jobs are excluded', () => {
  for (const status of [
    'queued', 'running', 'paused',
  ]) {
    assert.equal(
      shouldAttemptTraceImport({
        ...candidate(),
        status,
      }),
      false,
    );
  }
});

test('unfinished trace export is excluded', () => {
  assert.equal(
    shouldAttemptTraceImport({
      ...candidate(),
      traceExportReady: false,
    }),
    false,
  );
});

test('missing readiness marker is excluded', () => {
  assert.equal(
    shouldAttemptTraceImport({
      ...candidate(),
      traceExportReady: undefined,
    }),
    false,
  );
});

test('legacy job without target session is excluded', () => {
  assert.equal(
    shouldAttemptTraceImport({
      ...candidate(),
      targetSessionId: null,
    }),
    false,
  );
});

test('invalid session identifier is excluded', () => {
  assert.equal(
    shouldAttemptTraceImport({
      ...candidate(),
      targetSessionId: '../other-session',
    }),
    false,
  );
});

test('already imported job is excluded', () => {
  assert.equal(
    shouldAttemptTraceImport({
      ...candidate(),
      alreadyImported: true,
    }),
    false,
  );
});

test('missing or weak secret leaves feature inactive', () => {
  for (const transferToken of [
    undefined,
    '',
    'short',
    'not a valid token',
  ]) {
    assert.equal(
      shouldAttemptTraceImport({
        ...candidate(),
        transferToken,
      }),
      false,
    );
  }
});
