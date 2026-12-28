import assert from 'node:assert/strict';
import test from 'node:test';

import {
  acknowledgePrivateMlTraces,
  fetchPrivateMlLiveTraces,
  fetchPrivateMlTracePage,
  TRACE_TRANSFER_PAGE_SIZE,
} from '../app/lib/server/recordings/ml-trace-transfer-client.ts';

const job = '47b75ca0-68b4-4b6c-8e7c-5f19e337767d';
const cursor = 'beb98441-3493-5ddd-9ae7-4fb6cb835309';
const token = 'T'.repeat(43);
const base = 'http://127.0.0.1:8500';

// Bun's fetch type also has preconnect(), which a test double does not need.
const asFetch = (fake: (...args: Parameters<typeof fetch>) => Promise<Response>) => fake as unknown as typeof fetch;

const empty = {
  records: [],
  has_more: false,
  next_cursor: null,
};

function fakeJsonFetch(
  check?: (url: string, init?: RequestInit) => void,
): typeof fetch {
  return asFetch(async (url, init) => {
    check?.(String(url), init);

    return new Response(JSON.stringify(empty), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
      },
    });
  });
}

test('authorized page never puts token into URL', async () => {
  const actual = await fetchPrivateMlTracePage(
    base,
    token,
    job,
    null,
    TRACE_TRANSFER_PAGE_SIZE,
    fakeJsonFetch((url, init) => {
      const parsed = new URL(url);

      assert.equal(parsed.hostname, '127.0.0.1');

      assert.equal(
        parsed.pathname,
        `/internal/jobs/${job}/inference-traces`,
      );

      assert.equal(parsed.searchParams.get('limit'), '4');

      assert.ok(!url.includes(token));

      assert.equal(init?.method, 'GET');
      assert.equal(init?.cache, 'no-store');
      assert.equal(init?.redirect, 'error');

      assert.equal(
        new Headers(init?.headers).get(
          'X-Autodocs-Trace-Token',
        ),
        token,
      );
    }),
  );

  assert.deepEqual(actual, empty);
});

test('passes validated pagination cursor', async () => {
  await fetchPrivateMlTracePage(
    base,
    token,
    job,
    cursor,
    2,
    fakeJsonFetch((url) => {
      const parsed = new URL(url);

      assert.equal(
        parsed.searchParams.get('after'),
        cursor,
      );

      assert.equal(
        parsed.searchParams.get('limit'),
        '2',
      );
    }),
  );
});

test('missing or weak token fails before fetching', async () => {
  let called = false;

  const never = asFetch(async () => {
    called = true;
    throw new Error('Unexpected fetch');
  });

  await assert.rejects(
    fetchPrivateMlTracePage(
      base, undefined, job, null, 4, never,
    ),
    /not configured/,
  );

  await assert.rejects(
    fetchPrivateMlTracePage(
      base, 'short', job, null, 4, never,
    ),
    /not configured/,
  );

  assert.equal(called, false);
});

test('never sends token to remote or decorated URLs', async () => {
  let called = false;

  const never = asFetch(async () => {
    called = true;
    throw new Error('Unexpected fetch');
  });

  for (const bad of [
    'http://172.16.0.7:8500',
    'https://127.0.0.1:8500',
    'http://localhost:8500',
    'http://127.0.0.1:8500/hidden',
    'http://user:pass@127.0.0.1:8500',
    'http://127.0.0.1:8500/?unsafe=1',
  ]) {
    await assert.rejects(
      fetchPrivateMlTracePage(
        bad, token, job, null, 4, never,
      ),
      /loopback/,
    );
  }

  assert.equal(called, false);
});

test('rejects invalid IDs and page sizes', async () => {
  let called = false;

  const never = asFetch(async () => {
    called = true;
    throw new Error('Unexpected fetch');
  });

  await assert.rejects(
    fetchPrivateMlTracePage(
      base, token, '../jobs', null, 4, never,
    ),
    /identifier/,
  );

  await assert.rejects(
    fetchPrivateMlTracePage(
      base, token, job, '../outside', 4, never,
    ),
    /identifier/,
  );

  for (const limit of [0, 21, -1, 1.5, NaN]) {
    await assert.rejects(
      fetchPrivateMlTracePage(
        base, token, job, null, limit, never,
      ),
      /page size/,
    );
  }

  assert.equal(called, false);
});

test('HTTP errors never leak private body', async () => {
  const fake = asFetch(async () =>
    new Response(
      'SECRET: private terminal content',
      { status: 403 },
    ));

  await assert.rejects(
    fetchPrivateMlTracePage(
      base, token, job, null, 4, fake,
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /HTTP 403/);
      assert.ok(!error.message.includes('SECRET'));
      return true;
    },
  );
});

test('rejects non-JSON and malformed JSON', async () => {
  const notJson = asFetch(async () =>
    new Response('not json', {
      headers: {
        'content-type': 'text/html',
      },
    }));

  const malformed = asFetch(async () =>
    new Response('not json', {
      headers: {
        'content-type': 'application/json',
      },
    }));

  await assert.rejects(
    fetchPrivateMlTracePage(
      base, token, job, null, 4, notJson,
    ),
    /non-JSON/,
  );

  await assert.rejects(
    fetchPrivateMlTracePage(
      base, token, job, null, 4, malformed,
    ),
    /Invalid private/,
  );
});

test('rejects oversized response before reading body', async () => {
  const huge = asFetch(async () =>
    new Response('{}', {
      headers: {
        'content-type': 'application/json',
        'content-length': '999999999',
      },
    }));

  await assert.rejects(
    fetchPrivateMlTracePage(
      base, token, job, null, 4, huge,
    ),
    /size limit/,
  );
});

test('supports explicit IPv6 loopback', async () => {
  await fetchPrivateMlTracePage(
    'http://[::1]:8500',
    token,
    job,
    null,
    4,
    fakeJsonFetch((url) => {
      assert.equal(
        new URL(url).hostname,
        '[::1]',
      );
    }),
  );
});

test('acknowledges the imported traces and accepts only 204', async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const answer = (status: number) =>
    asFetch(async (url, init) => {
      calls.push({ url: String(url), init: init as RequestInit });
      return new Response(null, { status });
    });

  await acknowledgePrivateMlTraces(base, token, job, [cursor], answer(204));

  assert.equal(calls[0].url, `${base}/internal/jobs/${job}/inference-traces/acknowledge`);
  assert.equal(calls[0].init?.method, 'POST');
  assert.equal(calls[0].init?.redirect, 'error');
  assert.equal(calls[0].init?.body, JSON.stringify({ ids: [cursor] }));
  assert.equal(new Headers(calls[0].init?.headers).get('X-Autodocs-Trace-Token'), token);

  await assert.rejects(
    acknowledgePrivateMlTraces(base, token, job, [cursor], answer(404)),
    /HTTP 404/,
  );
});

test('never sends an acknowledgement to a remote host or for a bad id', async () => {
  let called = false;
  const never = asFetch(async () => {
    called = true;
    throw new Error('Unexpected fetch');
  });

  await assert.rejects(
    acknowledgePrivateMlTraces('http://172.16.0.7:8500', token, job, [cursor], never),
    /loopback/,
  );
  await assert.rejects(
    acknowledgePrivateMlTraces(base, undefined, job, [cursor], never),
    /not configured/,
  );
  await assert.rejects(
    acknowledgePrivateMlTraces(base, token, job, ['../x'], never),
    /identifier/,
  );
  assert.equal(called, false);
});

test('traces of a running job are read with the same protection', async () => {
  const query = { step: 'annotate', index: 3, offset: 5, limit: 5 } as const;
  await fetchPrivateMlLiveTraces(base, token, job, query, fakeJsonFetch((url, init) => {
    assert.equal(url, `${base}/internal/jobs/${job}/inference-traces/live?step=annotate&offset=5&limit=5&index=3`);
    assert.equal(new Headers(init?.headers).get('X-Autodocs-Trace-Token'), token);
  }));
  const never = asFetch(async () => { throw new Error('must not be called'); });
  await assert.rejects(fetchPrivateMlLiveTraces('http://example.com:8500', token, job, query, never), /loopback/);
  await assert.rejects(fetchPrivateMlLiveTraces(base, undefined, job, query, never), /not configured/);
});
