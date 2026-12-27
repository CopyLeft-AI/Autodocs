export interface InspectorAttempt {
  id: string;
  requestGroupId: string;
  attemptNo: number;
  eventIndex: number | null;
  chunkIndex: number | null;
  backend: string;
  model: string;
  status: string;
  promptText: string;
  reasoningText: string | null;
  answerText: string | null;
  promptTokens: number | null;
  reasoningTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  finishReason: string | null;
  thinkingEnabled: boolean;
  requestSettings: Record<string, unknown>;
  responseUsage: unknown;
  errorText: string | null;
  startedAt: string;
  finishedAt: string | null;
}

/** Model 1 describes one event; Model 0 decides where the events begin. */
export type InspectedModel = 'model0' | 'model1';

export interface InspectorAttempts {
  page: number;
  pageSize: number;
  hasMore: boolean;
  nextPage: number | null;
  attempts: InspectorAttempt[];
}

/** Where the requests are: with a saved annotation, or still with a running job. */
export type InferenceSource =
  | { sessionId: string; annotationId: string }
  | { jobId: string; eventIndex: number };

export interface InspectorPage {
  sessionId: string;
  /** Null while the analysis is running. */
  annotationId: string | null;
  origin: string;
  aiJobId: string | null;
  aiEventIndex: number | null;
  /** Only the model that was asked for is present. */
  model0?: InspectorAttempts;
  model1?: InspectorAttempts;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MAX_PAGE = 999;

export class InspectorFetchError extends Error {
  readonly kind: 'access' | 'request' | 'invalid';
  constructor(kind: 'access' | 'request' | 'invalid') {
    super(kind === 'access'
      ? 'Annotation unavailable or access denied.'
      : 'Inference data could not be loaded.');
    this.kind = kind;
    this.name = 'InspectorFetchError';
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function optionalText(value: unknown): boolean {
  return value === null || typeof value === 'string';
}

function optionalCount(value: unknown): boolean {
  return value === null || (Number.isSafeInteger(value) && (value as number) >= 0);
}

function validAttempt(value: unknown): value is InspectorAttempt {
  if (!object(value)) return false;
  return typeof value.id === 'string' && UUID.test(value.id)
    && typeof value.requestGroupId === 'string'
    && Number.isSafeInteger(value.attemptNo) && (value.attemptNo as number) > 0
    && optionalCount(value.eventIndex) && optionalCount(value.chunkIndex)
    && typeof value.backend === 'string' && typeof value.model === 'string'
    && ['started','completed','failed','cancelled'].includes(String(value.status))
    && typeof value.promptText === 'string'
    && optionalText(value.reasoningText) && optionalText(value.answerText)
    && optionalCount(value.promptTokens) && optionalCount(value.reasoningTokens)
    && optionalCount(value.completionTokens) && optionalCount(value.totalTokens)
    && optionalText(value.finishReason) && typeof value.thinkingEnabled === 'boolean'
    && object(value.requestSettings) && optionalText(value.errorText)
    && typeof value.startedAt === 'string' && optionalText(value.finishedAt);
}

function validatePage(value: unknown, expected: Partial<InspectorPage>, page: number, model: InspectedModel): InspectorPage {
  const found = object(value) ? value[model] : null;
  if (!object(value) || !object(found) || Object.entries(expected).some(([key, wanted]) => value[key] !== wanted)) {
    throw new InspectorFetchError('invalid');
  }
  if (found.page !== page || found.pageSize !== 5 || typeof found.hasMore !== 'boolean'
      || !Array.isArray(found.attempts) || found.attempts.length > 5
      || !found.attempts.every(validAttempt)
      || (found.hasMore ? found.nextPage !== page + 1 : found.nextPage !== null)) {
    throw new InspectorFetchError('invalid');
  }
  return value as unknown as InspectorPage;
}

/** Never reflect raw provider error bodies or secrets in messages. */
export async function fetchAnnotationInferencePage(
  sessionId: string,
  annotationId: string,
  page: number,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
  model: InspectedModel = 'model1',
): Promise<InspectorPage> {
  if (!UUID.test(sessionId) || !UUID.test(annotationId)
      || !Number.isSafeInteger(page) || page < 0 || page > MAX_PAGE) {
    throw new InspectorFetchError('invalid');
  }
  const path = `/api/terminal-sessions/${encodeURIComponent(sessionId)}`
    + `/annotations/${encodeURIComponent(annotationId)}/inference?page=${page}&model=${model}`;
  return requestPage(path, { sessionId, annotationId }, page, model, signal, fetchImpl);
}

export async function fetchInferencePage(
  source: InferenceSource,
  page: number,
  signal?: AbortSignal,
  model: InspectedModel = 'model1',
  fetchImpl: typeof fetch = fetch,
): Promise<InspectorPage> {
  if ('annotationId' in source) {
    return fetchAnnotationInferencePage(source.sessionId, source.annotationId, page, signal, fetchImpl, model);
  }
  const { jobId, eventIndex } = source;
  if (!UUID.test(jobId) || !Number.isSafeInteger(eventIndex) || eventIndex < 0
      || !Number.isSafeInteger(page) || page < 0 || page > MAX_PAGE) {
    throw new InspectorFetchError('invalid');
  }
  return requestPage(
    `/api/terminal-session-jobs/${encodeURIComponent(jobId)}/inference?event=${eventIndex}&page=${page}&model=${model}`,
    { aiJobId: jobId, aiEventIndex: eventIndex }, page, model, signal, fetchImpl,
  );
}

async function requestPage(
  path: string,
  expected: Partial<InspectorPage>,
  page: number,
  model: InspectedModel,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
): Promise<InspectorPage> {
  let response: Response;
  try {
    response = await fetchImpl(path, {
      method: 'GET', headers: { Accept: 'application/json' },
      credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new InspectorFetchError('request');
  }
  if ([401,403,404].includes(response.status)) throw new InspectorFetchError('access');
  if (!response.ok) throw new InspectorFetchError('request');
  if (!(response.headers.get('content-type') ?? '').toLowerCase().includes('application/json')) {
    throw new InspectorFetchError('invalid');
  }
  let body: unknown;
  try { body = await response.json(); }
  catch { throw new InspectorFetchError('invalid'); }
  return validatePage(body, expected, page, model);
}

/** What to read under "Thinking" of one attempt. */
export function thinkingText(attempt: InspectorAttempt): string {
  if (attempt.reasoningText !== null) return attempt.reasoningText;
  // Some model templates leave the thinking inside the answer.
  const inside = /^\s*(?:<think>)?([\s\S]*?)<\/think>/.exec(attempt.answerText ?? '')?.[1].trim();
  if (inside) return inside;
  return attempt.thinkingEnabled
    ? 'No thinking available: the model server returned none.'
    : 'Thinking was off for this request.';
}
