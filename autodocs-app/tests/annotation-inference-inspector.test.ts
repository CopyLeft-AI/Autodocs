import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const session =
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const annotationId =
  'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const user =
  'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const uuid =
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// Validate fixtures before running route tests.
assert.match(session, uuid);
assert.match(annotationId, uuid);

const scratch = mkdtempSync(
  join(tmpdir(), 'autodocs-inspector-unit-'),
);

after(() => {
  rmSync(
    scratch,
    { recursive: true, force: true },
  );
});

const root = new URL('../app/', import.meta.url);

function stage(
  sourcePath: string,
  target: string,
  replacements: [string, string][],
) {
  let content = readFileSync(
    new URL(sourcePath, root),
    'utf8',
  );

  for (const [from, to] of replacements) {
    assert.equal(
      content.split(from).length - 1,
      1,
      `Import changed: ${from}`,
    );

    content = content.replace(from, to);
  }

  writeFileSync(
    join(scratch, target),
    content,
  );
}

// Stage the actual application logic.
// Replace only external module imports with mocks.
stage(
  'lib/server/recordings/annotation-inference-store.ts',
  'store.ts',
  [
    [
      "from './access'",
      "from './mocks.mjs'",
    ],
  ],
);

stage(
  'api/terminal-sessions/[terminalSessionId]/annotations/[annotationId]/inference/route.ts',
  'route.ts',
  [
    [
      "from 'next/server'",
      "from './mocks.mjs'",
    ],
    [
      "from '@/app/lib/server/request-auth'",
      "from './mocks.mjs'",
    ],
    [
      "from '@/app/lib/server/recordings/errors'",
      "from './mocks.mjs'",
    ],
    [
      "from '@/app/lib/server/recordings/annotation-inference-store'",
      "from './mocks.mjs'",
    ],
  ],
);

writeFileSync(
  join(scratch, 'mocks.mjs'),
  `
let fixture;

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const NextResponse = {
  json(body, options = {}) {
    return {
      status: options.status ?? 200,
      body,
      headers: options.headers ?? {},
    };
  },
};

export function reset(overrides = {}) {
  fixture = {
    user: { id: '${user}' },
    accessAllowed: true,
    annotation: {
      id: '${annotationId}',
      origin: 'ai',
      ai_job_id: null,
      ai_event_index: 2,
    },
    rows: [],
    pageData: {
      model1: { attempts: [] },
    },
    readerError: null,
    accessCalls: [],
    readerCalls: [],
    queries: [],
    ...overrides,
  };

  return fixture;
}

export function inspect() {
  return fixture;
}

export async function getRequestUser() {
  return fixture.user;
}

export async function requireAccess(
  userId,
  sessionId,
  need,
) {
  fixture.accessCalls.push({
    userId,
    sessionId,
    need,
  });

  if (!fixture.accessAllowed) {
    throw new RequestError(
      404,
      'Session not found.',
    );
  }
}

export async function transaction(fn) {
  return fn({
    async query(sql, params) {
      fixture.queries.push({
        sql,
        params,
      });

      if (sql.includes('FROM annotations')) {
        return {
          rows: fixture.annotation
            ? [fixture.annotation]
            : [],
        };
      }

      if (
        sql.includes(
          'FROM annotation_inference_links',
        )
      ) {
        return {
          rows: fixture.rows,
        };
      }

      if (sql.includes('FROM inference_traces')) {
        return {
          rows: fixture.rows,
        };
      }

      throw new Error('Unexpected SQL');
    },
  });
}

export async function readAnnotationInferencePage(
  ...args
) {
  fixture.readerCalls.push(args);

  if (fixture.readerError) {
    throw fixture.readerError;
  }

  return fixture.pageData;
}

export const ANNOTATION_INFERENCE_MAX_PAGE = 999;
`,
);

const mocks = await import(
  pathToFileURL(
    join(scratch, 'mocks.mjs'),
  ).href,
);

const store = await import(
  pathToFileURL(
    join(scratch, 'store.ts'),
  ).href,
);

const route = await import(
  pathToFileURL(
    join(scratch, 'route.ts'),
  ).href,
);

const sql = store.ANNOTATION_INFERENCE_LIST_SQL
  .replace(/\s+/g, ' ');

function request(suffix = '') {
  return {
    url:
      'http://localhost/api/inspector' + suffix,
  };
}

function context(
  s = session,
  a = annotationId,
) {
  return {
    params: Promise.resolve({
      terminalSessionId: s,
      annotationId: a,
    }),
  };
}

function trace(i: number) {
  return {
    id: 'trace-' + i,
    request_group_id: 'group',
    attempt_no: i + 1,
    event_index: 2,
    chunk_index: null,
    model_backend: 'llamacpp',
    model_name: 'synthetic',
    status: i ? 'failed' : 'completed',
    prompt_text: 'PRIVATE-PROMPT',
    reasoning_text: null,
    answer_text: i ? null : 'answer',
    prompt_tokens: 90,
    reasoning_tokens: null,
    completion_tokens: 12,
    total_tokens: 102,
    finish_reason: 'length',
    thinking_enabled: false,
    request_settings: {
      max_tokens: 2000,
    },
    response_usage: null,
    error_text: i
      ? 'synthetic error'
      : null,
    started_at:
      new Date('2026-01-01T10:00:00Z'),
    finished_at: null,
    source_sha256: null,
  };
}

test('SQL reads only linked Model-1 traces', () => {
  for (const part of [
    'FROM annotation_inference_links AS l',
    'JOIN inference_traces AS t',
    't.terminal_session_id = l.terminal_session_id',
    'l.terminal_session_id = $1::uuid',
    'l.annotation_id = $2::uuid',
    "l.link_role = 'model1_annotation'",
    "t.model_step = 'annotate'",
  ]) {
    assert.ok(
      sql.includes(part),
      part,
    );
  }

  assert.doesNotMatch(
    sql,
    /\bDELETE\b|\bUPDATE\b|\bINSERT\b/i,
  );
});

test('view permission enforced before querying', async () => {
  mocks.reset({
    accessAllowed: false,
  });

  await assert.rejects(
    store.readAnnotationInferencePage(
      user,
      session,
      annotationId,
      0,
    ),
    /Session not found/,
  );

  assert.equal(
    mocks.inspect().queries.length,
    0,
  );

  assert.deepEqual(
    mocks.inspect().accessCalls[0],
    {
      userId: user,
      sessionId: session,
      need: 'view',
    },
  );
});

test('missing annotation yields null', async () => {
  mocks.reset({
    annotation: null,
  });

  const result =
    await store.readAnnotationInferencePage(
      user,
      session,
      annotationId,
      0,
    );

  assert.equal(result, null);
  assert.equal(
    mocks.inspect().queries.length,
    1,
  );
});

test('prompt, thinking, error and tokens preserved', async () => {
  mocks.reset({
    rows: [trace(1)],
  });

  const data =
    await store.readAnnotationInferencePage(
      user,
      session,
      annotationId,
      0,
    );

  const attempt = data?.model1.attempts[0];

  assert.equal(
    attempt?.promptText,
    'PRIVATE-PROMPT',
  );

  assert.equal(
    attempt?.reasoningText,
    null,
  );

  assert.equal(
    attempt?.attemptNo,
    2,
  );

  assert.equal(
    attempt?.errorText,
    'synthetic error',
  );

  assert.equal(
    attempt?.promptTokens,
    90,
  );

  assert.equal(
    attempt?.startedAt,
    '2026-01-01T10:00:00.000Z',
  );
});

test('pagination returns five attempts', async () => {
  mocks.reset({
    rows: Array.from(
      { length: 6 },
      (_, i) => trace(i),
    ),
  });

  const data =
    await store.readAnnotationInferencePage(
      user,
      session,
      annotationId,
      2,
    );

  assert.equal(
    data?.model1.attempts.length,
    5,
  );

  assert.equal(
    data?.model1.hasMore,
    true,
  );

  assert.equal(
    data?.model1.nextPage,
    3,
  );

  assert.deepEqual(
    mocks.inspect().queries.at(-1).params,
    [session, annotationId, 6, 10],
  );
});

test('Model 0 returns every section of the same analysis only', async () => {
  const job = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  mocks.reset({
    annotation: { ...mocks.reset().annotation, ai_job_id: job },
    rows: [{ ...trace(0), event_index: null, chunk_index: 4 }],
  });

  const data = await store.readAnnotationInferencePage(
    user, session, annotationId, 1, 'model0',
  );

  assert.equal(data?.model0?.attempts[0].chunkIndex, 4);
  assert.equal(data?.model1, undefined);

  const { sql: used, params } = mocks.inspect().queries.at(-1);
  assert.equal(used, store.BOUNDARY_INFERENCE_LIST_SQL);
  assert.deepEqual(params, [session, job, 6, 5]);
  assert.match(used, /t\.terminal_session_id = \$1::uuid/);
  assert.match(used, /t\.job_id = \$2::uuid/);
  assert.match(used, /t\.model_step = 'boundaries'/);
  assert.doesNotMatch(used, /\bDELETE\b|\bUPDATE\b|\bINSERT\b/i);
});

test('the route passes a known model on and rejects others', async () => {
  mocks.reset();
  const ok = await route.GET(request('?model=model0'), context());
  assert.equal(ok.status, 200);
  assert.deepEqual(
    mocks.inspect().readerCalls[0],
    [user, session, annotationId, 0, 'model0'],
  );

  for (const suffix of ['?model=model2', '?model=', '?model=model0&model=model1']) {
    const res = await route.GET(request(suffix), context());
    assert.equal(res.status, 400, suffix);
    assert.equal(res.body.message, 'Invalid model');
  }
  assert.equal(mocks.inspect().readerCalls.length, 1);
});

test('invalid pages rejected without DB queries', async () => {
  mocks.reset();

  for (const page of [
    -1,
    1000,
    1.5,
    NaN,
  ]) {
    await assert.rejects(
      store.readAnnotationInferencePage(
        user,
        session,
        annotationId,
        page,
      ),
      /Invalid inference page/,
    );
  }

  assert.equal(
    mocks.inspect().queries.length,
    0,
  );
});

test('unauthenticated route fails closed', async () => {
  mocks.reset({
    user: null,
  });

  const res = await route.GET(
    request(),
    context(),
  );

  assert.equal(
    res.status,
    401,
    JSON.stringify(res.body),
  );

  assert.match(
    res.headers['Cache-Control'],
    /no-store/,
  );

  assert.equal(
    mocks.inspect().readerCalls.length,
    0,
  );
});

test('invalid IDs and pages are distinguished', async () => {
  mocks.reset();

  const invalidId = await route.GET(
    request(),
    context('../bad'),
  );

  assert.equal(
    invalidId.status,
    400,
  );

  assert.equal(
    invalidId.body.message,
    'Invalid identifier',
  );

  for (const suffix of [
    '?page=-1',
    '?page=1000',
    '?page=01',
    '?page=abc',
    '?page=1&page=2',
  ]) {
    const res = await route.GET(
      request(suffix),
      context(),
    );

    assert.equal(
      res.status,
      400,
      `Unexpected result for ${suffix}: ${JSON.stringify(res.body)}`,
    );

    assert.equal(
      res.body.message,
      'Invalid page',
      suffix,
    );
  }

  assert.equal(
    mocks.inspect().readerCalls.length,
    0,
  );
});

test('valid UUIDs and page reach data reader', async () => {
  mocks.reset();

  const res = await route.GET(
    request('?page=3'),
    context(),
  );

  assert.equal(
    res.status,
    200,
    JSON.stringify(res.body),
  );

  assert.deepEqual(
    mocks.inspect().readerCalls[0],
    [user, session, annotationId, 3, 'model1'],
  );

  assert.match(
    res.headers['Cache-Control'],
    /no-store/,
  );
});

test('absent annotation returns 404', async () => {
  mocks.reset({
    pageData: null,
  });

  const res = await route.GET(
    request(),
    context(),
  );

  assert.equal(
    res.status,
    404,
    JSON.stringify(res.body),
  );
});

test('private error messages never leak', async () => {
  mocks.reset({
    readerError: new Error(
      'SECRET PROMPT AND THINKING',
    ),
  });

  const res = await route.GET(
    request(),
    context(),
  );

  assert.equal(
    res.status,
    500,
    JSON.stringify(res.body),
  );

  assert.doesNotMatch(
    JSON.stringify(res.body),
    /SECRET PROMPT|THINKING/,
  );
});

test('session authorization errors remain 404', async () => {
  mocks.reset({
    readerError: new mocks.RequestError(
      404,
      'Session not found.',
    ),
  });

  const res = await route.GET(
    request(),
    context(),
  );

  assert.equal(
    res.status,
    404,
    JSON.stringify(res.body),
  );
});
