/**
 * Executes copies of the actual job-service and
 * trace-transfer-service with synthetic DB/network adapters.
 *
 * No application DB, HTTP service, or credentials are used.
 */

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  fileURLToPath,
  pathToFileURL,
} from 'node:url';

const sourceDir = fileURLToPath(
  new URL(
    '../app/lib/server/recordings/',
    import.meta.url,
  ),
);

const scratch = mkdtempSync(
  join(tmpdir(), 'autodocs-polling-contract-'),
);

after(() => {
  rmSync(scratch, {
    recursive: true,
    force: true,
  });
});

function copyAndRewire(
  filename: string,
  rules: readonly [string, string][],
): void {
  let source = readFileSync(
    join(sourceDir, filename),
    'utf8',
  );

  for (const [original, next] of rules) {
    const count =
      source.split(original).length - 1;

    assert.equal(
      count,
      1,
      `Import contract changed in ${filename}: ${original}`,
    );

    source = source.replace(
      original,
      next,
    );
  }

  writeFileSync(
    join(scratch, filename),
    source,
  );
}

// Only the imports are replaced. All processing logic
// comes from the original application source files.
copyAndRewire('job-service.ts', [
  [
    "from '@/app/lib/server/db'",
    "from './mocks.mjs'",
  ],
  [
    "from '@/app/lib/server/ml-jobs'",
    "from './mocks.mjs'",
  ],
  [
    "from './access'",
    "from './mocks.mjs'",
  ],
  [
    "from './analysis-service'",
    "from './mocks.mjs'",
  ],
  [
    "from './annotation-store'",
    "from './mocks.mjs'",
  ],
  [
    "from './trace-transfer-policy'",
    "from './trace-transfer-policy.ts'",
  ],
  [
    "from './trace-transfer-service'",
    "from './mocks.mjs'",
  ],
]);

copyAndRewire('trace-transfer-service.ts', [
  [
    "from '@/app/lib/server/db'",
    "from './mocks.mjs'",
  ],
  [
    "from '@/app/lib/server/ml-jobs'",
    "from './mocks.mjs'",
  ],
  [
    "from './access'",
    "from './mocks.mjs'",
  ],
  [
    "from './inference-trace-import'",
    "from './mocks.mjs'",
  ],
  [
    "from './ml-trace-transfer-client'",
    "from './mocks.mjs'",
  ],
]);

writeFileSync(
  join(scratch, 'trace-transfer-policy.ts'),
  readFileSync(
    join(sourceDir, 'trace-transfer-policy.ts'),
    'utf8',
  ),
);

writeFileSync(
  join(scratch, 'mocks.mjs'),
  `
let fixture;

const JOB =
  '09b6d084-8ad5-4ba8-b49e-4084d76366ca';
const USER =
  '9cedad5d-ad62-4f41-940f-229b5f2d89eb';
const SESSION =
  'ea03001b-b92c-4653-a639-096dd77be522';
const LEGACY_SESSION =
  'b018c746-5024-4c62-9ce6-fb40be385fa6';

export const ids = {
  job: JOB,
  user: USER,
  session: SESSION,
  legacySession: LEGACY_SESSION,
};

export const TRACE_TRANSFER_PAGE_SIZE = 4;

export function reset(options = {}) {
  fixture = {
    user: USER,
    row: {
      title: 'Synthetic recording',
      duration_seconds: 12,
      terminal_session_id: null,
      target_session_id: SESSION,
      trace_imported_at: null,
    },
    ml: {
      status: 'completed',
      traceExportReady: true,
      result: {
        content: ['synthetic'],
        models: {},
      },
      percent: 100,
      error: null,
    },
    calls: {
      status: 0,
      save: 0,
      transfer: 0,
      mark: 0,
      legacy: 0,
      readPages: [],
    },
    transferFails: 0,
    saveFails: 0,
    pageFailure: null,
    pages: [{
      records: [],
      has_more: false,
      next_cursor: null,
    }],
    currentPage: 0,
    importedIds: [],
    acknowledged: [],
    acknowledgeFails: 0,
    ...structuredClone(options),
  };

  return fixture;
}

export function inspect() {
  return structuredClone(fixture);
}

async function query(sql, params = []) {
  const norm = sql.replace(/\\s+/g, ' ').trim();

  if (
    norm.startsWith('SELECT') &&
    norm.includes('FROM terminal_session_jobs')
  ) {
    const owner = params[1] === fixture.user;

    return {
      rows: owner
        ? [structuredClone(fixture.row)]
        : [],
      rowCount: owner ? 1 : 0,
    };
  }

  if (
    norm.startsWith('UPDATE terminal_session_jobs') &&
    norm.includes('SET trace_imported_at')
  ) {
    if (
      params[1] !== fixture.user ||
      params[2] !== fixture.row.target_session_id
    ) {
      return {
        rows: [],
        rowCount: 0,
      };
    }

    fixture.calls.mark++;

    fixture.row.trace_imported_at =
      '2026-01-01T10:00:00+00:00';

    fixture.row.trace_imported_count =
      fixture.importedIds.length;

    return {
      rows: [{ id: JOB }],
      rowCount: 1,
    };
  }

  if (
    norm.startsWith('UPDATE terminal_session_jobs') &&
    norm.includes('SET terminal_session_id')
  ) {
    fixture.row.terminal_session_id = params[1];

    return {
      rows: [],
      rowCount: 1,
    };
  }

  if (
    norm.startsWith('UPDATE terminal_session_jobs') &&
    norm.includes('SET status')
  ) {
    fixture.row.status = params[1];

    return {
      rows: [],
      rowCount: 1,
    };
  }

  if (norm.startsWith('INSERT INTO terminal_sessions')) {
    fixture.calls.legacy++;

    return {
      rows: [{ id: LEGACY_SESSION }],
      rowCount: 1,
    };
  }

  if (
    norm.startsWith('INSERT INTO terminal_session_access')
  ) {
    return {
      rows: [],
      rowCount: 1,
    };
  }

  throw new Error(
    'Unmocked SQL shape: ' +
    norm.slice(0, 115),
  );
}

export const db = { query };

export async function transaction(work) {
  const savedRow = structuredClone(fixture.row);
  const savedIds = structuredClone(fixture.importedIds);
  const savedSave = fixture.calls.save;
  const savedMarks = fixture.calls.mark;
  const savedLegacy = fixture.calls.legacy;

  try {
    return await work({ query });
  } catch (error) {
    fixture.row = savedRow;
    fixture.importedIds = savedIds;
    fixture.calls.save = savedSave;
    fixture.calls.mark = savedMarks;
    fixture.calls.legacy = savedLegacy;
    throw error;
  }
}

export async function readMlJob() {
  fixture.calls.status++;
  return structuredClone(fixture.ml);
}

export function mlServiceUrl() {
  return 'http://127.0.0.1:8500';
}

export async function saveAnalysisResult() {
  if (fixture.saveFails > 0) {
    fixture.saveFails--;

    throw new Error(
      'Synthetic annotation save error',
    );
  }

  fixture.calls.save++;
}

export async function transferFinishedJobInferenceTraces() {
  fixture.calls.transfer++;

  if (fixture.transferFails > 0) {
    fixture.transferFails--;

    throw new Error(
      'PRIVATE ML RESPONSE: should never enter logs',
    );
  }

  fixture.row.trace_imported_at =
    '2026-01-01T10:00:00+00:00';

  return {
    importedOrVerified: 0,
    pages: 1,
  };
}

export async function fetchPrivateMlTracePage(
  _url,
  _token,
  _job,
  after,
  limit,
) {
  fixture.calls.readPages.push({
    after,
    limit,
  });

  if (
    fixture.pageFailure ===
    fixture.calls.readPages.length
  ) {
    throw new Error(
      'Synthetic interruption after partial transfer',
    );
  }

  const page =
    fixture.pages[fixture.currentPage++];

  if (!page) {
    throw new Error('No more synthetic pages');
  }

  return structuredClone(page);
}

export async function acknowledgePrivateMlTraces(_url, _token, _job, ids) {
  if (fixture.row.trace_imported_at !== null) {
    throw new Error('Marked as imported before the ML copy was erased');
  }

  if (!ids.every((id) => fixture.importedIds.includes(id))) {
    throw new Error('Erased before the import was committed');
  }

  if (fixture.acknowledgeFails > 0) {
    fixture.acknowledgeFails--;
    throw new Error('Synthetic acknowledgement failure');
  }

  fixture.acknowledged.push(...ids);
}

export async function insertInferenceTraceBatch(
  _client,
  _actor,
  _job,
  _session,
  raw,
  after,
) {
  if (
    after !== null &&
    fixture.calls.readPages.at(-1)?.after !== after
  ) {
    throw new Error(
      'Incorrect continuation cursor',
    );
  }

  for (const { trace } of raw.records) {
    if (!fixture.importedIds.includes(trace.id)) {
      fixture.importedIds.push(trace.id);
    }
  }

  return raw;
}
`,
);

const mocks = await import(
  pathToFileURL(
    join(scratch, 'mocks.mjs'),
  ).href,
);

const polling = await import(
  pathToFileURL(
    join(scratch, 'job-service.ts'),
  ).href,
);

const service = await import(
  pathToFileURL(
    join(scratch, 'trace-transfer-service.ts'),
  ).href,
);

const oldToken =
  process.env.AUTODOCS_TRACE_TRANSFER_TOKEN;

const TOKEN = 'T'.repeat(43);

after(() => {
  if (oldToken === undefined) {
    delete process.env.AUTODOCS_TRACE_TRANSFER_TOKEN;
  } else {
    process.env.AUTODOCS_TRACE_TRANSFER_TOKEN =
      oldToken;
  }
});

function ready(
  options: Record<string, unknown> = {},
) {
  process.env.AUTODOCS_TRACE_TRANSFER_TOKEN =
    TOKEN;

  return mocks.reset(options);
}

test(
  'completed result saved once, import confirmed once',
  async () => {
    ready();

    const first = await polling.readJobAndSaveResult(
      { id: mocks.ids.user },
      mocks.ids.job,
    );

    const second = await polling.readJobAndSaveResult(
      { id: mocks.ids.user },
      mocks.ids.job,
    );

    assert.equal(
      first.terminalSessionId,
      mocks.ids.session,
    );

    assert.equal(
      second.terminalSessionId,
      mocks.ids.session,
    );

    const state = mocks.inspect();

    assert.equal(state.calls.save, 1);
    assert.equal(state.calls.transfer, 1);
  },
);

test(
  'missing token does not prevent result saving',
  async () => {
    ready();
    delete process.env.AUTODOCS_TRACE_TRANSFER_TOKEN;

    const result = await polling.readJobAndSaveResult(
      { id: mocks.ids.user },
      mocks.ids.job,
    );

    assert.equal(
      result.terminalSessionId,
      mocks.ids.session,
    );

    assert.equal(mocks.inspect().calls.transfer, 0);

    process.env.AUTODOCS_TRACE_TRANSFER_TOKEN =
      TOKEN;

    await polling.readJobAndSaveResult(
      { id: mocks.ids.user },
      mocks.ids.job,
    );

    assert.equal(mocks.inspect().calls.transfer, 1);
    assert.equal(mocks.inspect().calls.save, 1);
  },
);

test(
  'transfer failure is redacted and retried on next poll',
  async () => {
    ready({ transferFails: 1 });

    const warnings: string[] = [];
    const originalWarn = console.warn;

    console.warn = (...args: unknown[]) => {
      warnings.push(args.join(' '));
    };

    try {
      const result =
        await polling.readJobAndSaveResult(
          { id: mocks.ids.user },
          mocks.ids.job,
        );

      assert.equal(
        result.terminalSessionId,
        mocks.ids.session,
      );
    } finally {
      console.warn = originalWarn;
    }

    assert.equal(
      mocks.inspect().row.trace_imported_at,
      null,
    );

    assert.equal(mocks.inspect().calls.save, 1);

    assert.ok(warnings.length > 0);

    assert.ok(
      warnings.every(
        (warning) => !warning.includes('PRIVATE'),
      ),
    );

    await polling.readJobAndSaveResult(
      { id: mocks.ids.user },
      mocks.ids.job,
    );

    assert.equal(mocks.inspect().calls.save, 1);
    assert.equal(mocks.inspect().calls.transfer, 2);
  },
);

test(
  'failed job imports traces without annotations',
  async () => {
    ready({
      ml: {
        status: 'failed',
        traceExportReady: true,
        result: null,
        percent: 33,
        error: 'model error',
      },
    });

    const result = await polling.readJobAndSaveResult(
      { id: mocks.ids.user },
      mocks.ids.job,
    );

    assert.equal(result.terminalSessionId, null);
    assert.equal(mocks.inspect().calls.save, 0);
    assert.equal(mocks.inspect().calls.transfer, 1);
  },
);

test(
  'cancelled job imports traces without annotations',
  async () => {
    ready({
      ml: {
        status: 'cancelled',
        traceExportReady: true,
        result: null,
        percent: 4,
        error: null,
      },
    });

    const result = await polling.readJobAndSaveResult(
      { id: mocks.ids.user },
      mocks.ids.job,
    );

    assert.equal(result.terminalSessionId, null);
    assert.equal(mocks.inspect().calls.save, 0);
    assert.equal(mocks.inspect().calls.transfer, 1);
  },
);

test(
  'unfinished export does not import until sealed',
  async () => {
    ready({
      ml: {
        status: 'failed',
        traceExportReady: false,
        result: null,
        percent: 4,
        error: null,
      },
    });

    await polling.readJobAndSaveResult(
      { id: mocks.ids.user },
      mocks.ids.job,
    );

    assert.equal(mocks.inspect().calls.transfer, 0);

    mocks.reset({
      ml: {
        status: 'failed',
        traceExportReady: true,
        result: null,
        percent: 4,
        error: null,
      },
    });

    await polling.readJobAndSaveResult(
      { id: mocks.ids.user },
      mocks.ids.job,
    );

    assert.equal(mocks.inspect().calls.transfer, 1);
  },
);

test(
  'queued, running and paused jobs never import',
  async () => {
    for (const status of [
      'queued',
      'running',
      'paused',
    ]) {
      ready({
        ml: {
          status,
          traceExportReady: true,
          result: null,
          percent: 1,
          error: null,
        },
      });

      await polling.readJobAndSaveResult(
        { id: mocks.ids.user },
        mocks.ids.job,
      );

      assert.equal(
        mocks.inspect().calls.transfer,
        0,
        status,
      );
    }
  },
);

test(
  'foreign user denied before ML status request',
  async () => {
    ready();

    const result = await polling.readJobAndSaveResult(
      { id: mocks.ids.session },
      mocks.ids.job,
    );

    assert.equal(result, null);
    assert.equal(mocks.inspect().calls.status, 0);
  },
);

test(
  'legacy job saves session without trace import',
  async () => {
    ready({
      row: {
        title: 'Legacy',
        duration_seconds: 12,
        terminal_session_id: null,
        target_session_id: null,
        trace_imported_at: null,
      },
    });

    const result = await polling.readJobAndSaveResult(
      { id: mocks.ids.user },
      mocks.ids.job,
    );

    assert.equal(
      result.terminalSessionId,
      mocks.ids.legacySession,
    );

    assert.equal(mocks.inspect().calls.legacy, 1);
    assert.equal(mocks.inspect().calls.save, 1);
    assert.equal(mocks.inspect().calls.transfer, 0);
  },
);

test(
  'annotation-save failure rolls back before transfer',
  async () => {
    ready({ saveFails: 1 });

    await assert.rejects(
      polling.readJobAndSaveResult(
        { id: mocks.ids.user },
        mocks.ids.job,
      ),
      /Synthetic annotation save error/,
    );

    assert.equal(mocks.inspect().calls.save, 0);
    assert.equal(mocks.inspect().calls.transfer, 0);

    assert.equal(
      mocks.inspect().row.terminal_session_id,
      null,
    );

    await polling.readJobAndSaveResult(
      { id: mocks.ids.user },
      mocks.ids.job,
    );

    assert.equal(mocks.inspect().calls.save, 1);
    assert.equal(mocks.inspect().calls.transfer, 1);
  },
);

test(
  'final-page import marker written on last page only',
  async () => {
    ready({
      pages: [
        {
          records: [{ trace: { id: 'trace-1' } }],
          has_more: true,
          next_cursor: mocks.ids.job,
        },
        {
          records: [{ trace: { id: 'trace-2' } }],
          has_more: false,
          next_cursor: null,
        },
      ],
    });

    const result =
      await service.transferFinishedJobInferenceTraces(
        mocks.ids.user,
        mocks.ids.job,
        mocks.ids.session,
      );

    assert.deepEqual(result, {
      importedOrVerified: 2,
      pages: 2,
    });

    assert.equal(mocks.inspect().calls.mark, 1);

    assert.deepEqual(
      mocks.inspect().calls.readPages.map(
        (entry: { after: string | null }) =>
          entry.after,
      ),
      [null, mocks.ids.job],
    );

    assert.equal(
      mocks.inspect().row.trace_imported_count,
      2,
    );

    assert.deepEqual(
      mocks.inspect().acknowledged,
      ['trace-1', 'trace-2'],
    );
  },
);

test(
  'a failed acknowledgement leaves the job unmarked and is retried',
  async () => {
    const pages = [{
      records: [{ trace: { id: 'trace-1' } }],
      has_more: false,
      next_cursor: null,
    }];

    ready({ pages, acknowledgeFails: 1 });

    const transfer = () =>
      service.transferFinishedJobInferenceTraces(
        mocks.ids.user,
        mocks.ids.job,
        mocks.ids.session,
      );

    await assert.rejects(transfer(), /acknowledgement failure/);

    const current = mocks.inspect();
    assert.equal(current.row.trace_imported_at, null);
    assert.deepEqual(current.acknowledged, []);
    assert.deepEqual(current.importedIds, ['trace-1']);

    mocks.reset({ ...current, currentPage: 0 });
    await transfer();

    assert.deepEqual(mocks.inspect().acknowledged, ['trace-1']);
    assert.equal(mocks.inspect().calls.mark, 1);
  },
);

test(
  'a job whose ML copies are already gone can still be marked',
  async () => {
    ready({ importedIds: ['trace-1'] });

    await service.transferFinishedJobInferenceTraces(
      mocks.ids.user,
      mocks.ids.job,
      mocks.ids.session,
    );

    assert.equal(mocks.inspect().row.trace_imported_count, 1);
  },
);

test(
  'partial pages retry without premature confirmation',
  async () => {
    ready({
      pages: [
        {
          records: [{ trace: { id: 'trace-1' } }],
          has_more: true,
          next_cursor: mocks.ids.job,
        },
        {
          records: [{ trace: { id: 'trace-2' } }],
          has_more: false,
          next_cursor: null,
        },
      ],
      pageFailure: 2,
    });

    await assert.rejects(
      service.transferFinishedJobInferenceTraces(
        mocks.ids.user,
        mocks.ids.job,
        mocks.ids.session,
      ),
      /Synthetic interruption/,
    );

    assert.equal(
      mocks.inspect().row.trace_imported_at,
      null,
    );

    assert.equal(mocks.inspect().calls.mark, 0);

    assert.deepEqual(
      mocks.inspect().importedIds,
      ['trace-1'],
    );

    const current = mocks.inspect();

    mocks.reset({
      ...current,
      currentPage: 0,
      pageFailure: null,
      calls: {
        ...current.calls,
        readPages: [],
      },
    });

    const result =
      await service.transferFinishedJobInferenceTraces(
        mocks.ids.user,
        mocks.ids.job,
        mocks.ids.session,
      );

    assert.deepEqual(result, {
      importedOrVerified: 2,
      pages: 2,
    });

    assert.equal(mocks.inspect().calls.mark, 1);

    assert.deepEqual(
      mocks.inspect().importedIds,
      ['trace-1', 'trace-2'],
    );
  },
);

test(
  'unsealed export refused before first private page',
  async () => {
    ready({
      ml: {
        status: 'failed',
        traceExportReady: false,
        result: null,
        percent: 5,
        error: null,
      },
    });

    await assert.rejects(
      service.transferFinishedJobInferenceTraces(
        mocks.ids.user,
        mocks.ids.job,
        mocks.ids.session,
      ),
      /not finalized/,
    );

    assert.equal(
      mocks.inspect().calls.readPages.length,
      0,
    );

    assert.equal(mocks.inspect().calls.mark, 0);
  },
);
