export interface InspectorAttempt {
  id: string;
  requestGroupId: string;
  attemptNo: number;
  eventIndex: number | null;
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

export interface InspectorPage {
  sessionId: string;
  annotationId: string;
  origin: string;
  aiJobId: string | null;
  aiEventIndex: number | null;
  model1: {
    page: number;
    pageSize: number;
    hasMore: boolean;
    nextPage: number | null;
    attempts: InspectorAttempt[];
  };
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
    && (value.eventIndex === null || (Number.isSafeInteger(value.eventIndex) && (value.eventIndex as number) >= 0))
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

function validatePage(value: unknown, sessionId: string, annotationId: string, page: number): InspectorPage {
  if (!object(value) || value.sessionId !== sessionId || value.annotationId !== annotationId || !object(value.model1)) {
    throw new InspectorFetchError('invalid');
  }
  const model1 = value.model1;
  if (model1.page !== page || model1.pageSize !== 5 || typeof model1.hasMore !== 'boolean'
      || !Array.isArray(model1.attempts) || model1.attempts.length > 5
      || !model1.attempts.every(validAttempt)
      || (model1.hasMore ? model1.nextPage !== page + 1 : model1.nextPage !== null)) {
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
): Promise<InspectorPage> {
  if (!UUID.test(sessionId) || !UUID.test(annotationId)
      || !Number.isSafeInteger(page) || page < 0 || page > MAX_PAGE) {
    throw new InspectorFetchError('invalid');
  }
  const path = `/api/terminal-sessions/${encodeURIComponent(sessionId)}`
    + `/annotations/${encodeURIComponent(annotationId)}/inference?page=${page}`;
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
  return validatePage(body, sessionId, annotationId, page);
}
