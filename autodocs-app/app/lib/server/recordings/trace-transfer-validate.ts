import { createHash } from 'node:crypto';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const OFFSET = /(Z|[+-][0-9]{2}:[0-9]{2})$/;
const NAMESPACE_URL = Buffer.from(
  '6ba7b8119dad11d180b400c04fd430c8', 'hex',
);

const TRACE_FIELDS = [
  'id', 'job_id', 'request_group_id', 'attempt_no', 'model_step',
  'model_backend', 'model_name', 'chunk_index', 'event_index',
  'prompt_text', 'request_settings', 'thinking_enabled', 'status',
  'error_text', 'started_at', 'finished_at', 'reasoning_text',
  'answer_text', 'finish_reason', 'prompt_tokens', 'reasoning_tokens',
  'completion_tokens', 'total_tokens', 'response_usage',
] as const;

const REQUEST_SETTINGS = new Set([
  'model', 'stream', 'temperature', 'max_tokens', 'repeat_penalty',
  'reasoning_effort', 'chat_template_kwargs', 'top_k', 'top_p',
  'reasoning_budget_tokens', 'thinking_budget_tokens',
]);

export type Trace = {
  id: string;
  job_id: string;
  request_group_id: string;
  attempt_no: number;
  model_step: 'boundaries' | 'annotate';
  model_backend: string;
  model_name: string;
  chunk_index: number | null;
  event_index: number | null;
  prompt_text: string;
  request_settings: Record<string, unknown>;
  thinking_enabled: boolean;
  status: 'completed' | 'failed' | 'cancelled';
  error_text: string | null;
  started_at: string;
  finished_at: string;
  reasoning_text: string | null;
  answer_text: string | null;
  finish_reason: string | null;
  prompt_tokens: number | null;
  reasoning_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  response_usage: Record<string, unknown> | null;
};

export type TraceEntry = {
  sha256: string;
  trace: Trace;
};

export type TraceBatch = {
  records: TraceEntry[];
  has_more: boolean;
  next_cursor: string | null;
};

function object(input: unknown, name: string): Record<string, unknown> {
  if (
    input === null ||
    typeof input !== 'object' ||
    Array.isArray(input)
  ) {
    throw new Error(`Invalid ${name}`);
  }
  return input as Record<string, unknown>;
}

function exactFields(
  value: Record<string, unknown>,
  fields: readonly string[],
  label: string,
): void {
  if (
    Object.keys(value).length !== fields.length ||
    fields.some((key) => !Object.hasOwn(value, key))
  ) {
    throw new Error(`Unexpected ${label} fields`);
  }
}

function uuid(input: unknown, name: string): string {
  if (typeof input !== 'string' || !UUID.test(input)) {
    throw new Error(`Invalid ${name}`);
  }
  return input;
}

function counter(value: unknown, name: string): void {
  if (
    value !== null &&
    (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < 0
    )
  ) {
    throw new Error(`Invalid ${name}`);
  }
}

function optionalText(value: unknown, name: string): void {
  if (value !== null && typeof value !== 'string') {
    throw new Error(`Invalid ${name}`);
  }
}

/** Matches Python uuid.uuid5(uuid.NAMESPACE_URL, name). */
export function traceIdFor(
  jobId: string,
  groupId: string,
  attempt: number,
): string {
  uuid(jobId, 'job UUID');
  uuid(groupId, 'request-group UUID');

  if (!Number.isSafeInteger(attempt) || attempt < 1) {
    throw new Error('Invalid attempt');
  }

  const name =
    `autodocs:inference:${jobId}:${groupId}:${attempt}`;

  const hash = createHash('sha1')
    .update(NAMESPACE_URL)
    .update(name, 'utf8')
    .digest();

  const bytes = Buffer.from(hash.subarray(0, 16));

  bytes[6] = (bytes[6] & 15) | 80;
  bytes[8] = (bytes[8] & 63) | 128;

  const hex = bytes.toString('hex');

  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

/** Check one exported attempt and that it belongs to this job. */
function validateTraceEntry(raw: unknown, jobId: string): TraceEntry {
  const entry = object(raw, 'trace entry');

  exactFields(
    entry,
    ['sha256', 'trace'],
    'trace entry',
  );

  if (
    typeof entry.sha256 !== 'string' ||
    !SHA256.test(entry.sha256)
  ) {
    throw new Error('Invalid source checksum');
  }

  const trace = object(entry.trace, 'trace');
  exactFields(trace, TRACE_FIELDS, 'trace');

  const id = uuid(trace.id, 'trace ID');
  const group = uuid(
    trace.request_group_id,
    'request group',
  );

  if (trace.job_id !== jobId) {
    throw new Error('Cross-job trace rejected');
  }

  const attempt = trace.attempt_no;

  if (
    typeof attempt !== 'number' ||
    !Number.isSafeInteger(attempt) ||
    attempt < 1
  ) {
    throw new Error('Invalid attempt number');
  }

  if (traceIdFor(jobId, group, attempt) !== id) {
    throw new Error('Trace ID mismatch');
  }

  if (
    trace.model_step !== 'boundaries' &&
    trace.model_step !== 'annotate'
  ) {
    throw new Error('Invalid model step');
  }

  if (
    typeof trace.model_backend !== 'string' ||
    !trace.model_backend ||
    typeof trace.model_name !== 'string' ||
    !trace.model_name ||
    typeof trace.prompt_text !== 'string'
  ) {
    throw new Error('Invalid model metadata or prompt');
  }

  counter(trace.chunk_index, 'chunk_index');
  counter(trace.event_index, 'event_index');

  if (
    trace.model_step === 'boundaries'
      ? trace.chunk_index === null ||
        trace.event_index !== null
      : trace.event_index === null ||
        trace.chunk_index !== null
  ) {
    throw new Error(
      'Trace target disagrees with model step',
    );
  }

  if (
    typeof trace.thinking_enabled !== 'boolean' ||
    !['completed', 'failed', 'cancelled'].includes(
      String(trace.status),
    )
  ) {
    throw new Error('Invalid trace status or settings');
  }

  for (const key of [
    'reasoning_text',
    'answer_text',
    'finish_reason',
    'error_text',
  ]) {
    optionalText(trace[key], key);
  }

  for (const key of [
    'prompt_tokens',
    'reasoning_tokens',
    'completion_tokens',
    'total_tokens',
  ]) {
    counter(trace[key], key);
  }

  const settings = object(
    trace.request_settings,
    'request settings',
  );

  if (
    Object.keys(settings).some(
      (key) => !REQUEST_SETTINGS.has(key),
    )
  ) {
    throw new Error('Forbidden request settings field');
  }

  if (trace.response_usage !== null) {
    object(trace.response_usage, 'response usage');
  }

  if (
    typeof trace.started_at !== 'string' ||
    !OFFSET.test(trace.started_at) ||
    typeof trace.finished_at !== 'string' ||
    !OFFSET.test(trace.finished_at)
  ) {
    throw new Error('Invalid trace timestamps');
  }

  const start = Date.parse(trace.started_at);
  const finish = Date.parse(trace.finished_at);

  if (
    !Number.isFinite(start) ||
    !Number.isFinite(finish) ||
    finish < start
  ) {
    throw new Error('Invalid trace time ordering');
  }

  return { sha256: entry.sha256, trace: trace as unknown as Trace };
}

/** Attempts of a job that may still be running; they come in display order. */
export function validateLiveTraces(input: unknown, jobId: string): { records: TraceEntry[]; hasMore: boolean } {
  uuid(jobId, 'job UUID');
  const body = object(input, 'live traces');
  exactFields(body, ['records', 'has_more'], 'live traces');
  if (!Array.isArray(body.records) || body.records.length > 20 || typeof body.has_more !== 'boolean') {
    throw new Error('Invalid live traces');
  }
  return { records: body.records.map((raw) => validateTraceEntry(raw, jobId)), hasMore: body.has_more };
}

/**
 * Validate an authenticated ML export page before database writes.
 * SHA-256 is validated structurally; original file bytes are not
 * present here, so their hash cannot be independently recomputed.
 */
export function validateTraceBatch(
  input: unknown,
  jobId: string,
  after: string | null = null,
): TraceBatch {
  uuid(jobId, 'job UUID');
  if (after !== null) uuid(after, 'cursor');

  const body = object(input, 'transfer batch');

  exactFields(
    body,
    ['records', 'has_more', 'next_cursor'],
    'batch',
  );

  if (
    !Array.isArray(body.records) ||
    body.records.length > 20 ||
    typeof body.has_more !== 'boolean'
  ) {
    throw new Error('Invalid batch size or pagination');
  }

  if (body.next_cursor !== null) {
    uuid(body.next_cursor, 'next cursor');
  }

  const records: TraceEntry[] = [];
  let previous = after;

  for (const raw of body.records) {
    const entry = validateTraceEntry(raw, jobId);

    if (previous !== null && entry.trace.id <= previous) {
      throw new Error('Duplicate or unordered trace');
    }

    previous = entry.trace.id;
    records.push(entry);
  }

  if (body.has_more) {
    if (
      records.length === 0 ||
      body.next_cursor !== previous
    ) {
      throw new Error('Invalid continuation cursor');
    }
  } else if (body.next_cursor !== null) {
    throw new Error('Unexpected continuation cursor');
  }

  return {
    records,
    has_more: body.has_more,
    next_cursor: body.next_cursor as string | null,
  };
}
