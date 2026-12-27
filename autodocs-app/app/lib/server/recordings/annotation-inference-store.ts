import { requireAccess, transaction } from './access';

export const ANNOTATION_INFERENCE_PAGE_SIZE = 5;
export const ANNOTATION_INFERENCE_MAX_PAGE = 999;

/** Model 1 describes one event; Model 0 decides where the events begin. */
export type InspectedModel = 'model0' | 'model1';

const TRACE_COLUMNS = `t.id, t.request_group_id, t.attempt_no, t.event_index,
       t.chunk_index,
       t.model_backend, t.model_name, t.status, t.prompt_text,
       t.reasoning_text, t.answer_text, t.prompt_tokens,
       t.reasoning_tokens, t.completion_tokens, t.total_tokens,
       t.finish_reason, t.thinking_enabled, t.request_settings,
       t.response_usage, t.error_text, t.started_at, t.finished_at,
       t.source_sha256`;

/**
 * Every Model-0 attempt of the analysis that produced one annotation. Model 0
 * judges sections of the recording, so its calls belong to no single annotation.
 */
export const BOUNDARY_INFERENCE_LIST_SQL = `
SELECT ${TRACE_COLUMNS}
FROM inference_traces AS t
WHERE t.terminal_session_id = $1::uuid
  AND t.job_id = $2::uuid
  AND t.model_step = 'boundaries'
ORDER BY t.chunk_index ASC, t.started_at ASC,
         t.attempt_no ASC, t.id ASC
LIMIT $3::integer OFFSET $4::integer
`;

/** Read only linked Model-1 attempts for one annotation. */
export const ANNOTATION_INFERENCE_LIST_SQL = `
SELECT ${TRACE_COLUMNS}
FROM annotation_inference_links AS l
JOIN inference_traces AS t
  ON t.id = l.trace_id
 AND t.terminal_session_id = l.terminal_session_id
WHERE l.terminal_session_id = $1::uuid
  AND l.annotation_id = $2::uuid
  AND l.link_role = 'model1_annotation'
  AND t.model_step = 'annotate'
ORDER BY t.started_at ASC, t.request_group_id ASC,
         t.attempt_no ASC, t.id ASC
LIMIT $3::integer OFFSET $4::integer
`;

interface AnnotationRow {
  id: string;
  origin: 'ai' | 'human' | 'imported';
  ai_job_id: string | null;
  ai_event_index: number | null;
}

interface TraceRow {
  id: string;
  request_group_id: string;
  attempt_no: number;
  event_index: number | null;
  chunk_index: number | null;
  model_backend: string;
  model_name: string;
  status: string;
  prompt_text: string;
  reasoning_text: string | null;
  answer_text: string | null;
  prompt_tokens: number | null;
  reasoning_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  finish_reason: string | null;
  thinking_enabled: boolean;
  request_settings: Record<string, unknown>;
  response_usage: unknown;
  error_text: string | null;
  started_at: string | Date;
  finished_at: string | Date | null;
  source_sha256: string | null;
}

function dateText(value: string | Date | null): string | null {
  return value instanceof Date ? value.toISOString() : value;
}

export function presentTrace(t: TraceRow) {
  return {
    id: t.id,
    requestGroupId: t.request_group_id,
    attemptNo: t.attempt_no,
    eventIndex: t.event_index,
    chunkIndex: t.chunk_index,
    backend: t.model_backend,
    model: t.model_name,
    status: t.status,
    promptText: t.prompt_text,
    reasoningText: t.reasoning_text,
    answerText: t.answer_text,
    promptTokens: t.prompt_tokens,
    reasoningTokens: t.reasoning_tokens,
    completionTokens: t.completion_tokens,
    totalTokens: t.total_tokens,
    finishReason: t.finish_reason,
    thinkingEnabled: t.thinking_enabled,
    requestSettings: t.request_settings,
    responseUsage: t.response_usage,
    errorText: t.error_text,
    startedAt: dateText(t.started_at),
    finishedAt: dateText(t.finished_at),
    sourceSha256: t.source_sha256,
  };
}

export async function readAnnotationInferencePage(
  userId: string,
  sessionId: string,
  annotationId: string,
  page: number,
  model: InspectedModel = 'model1',
) {
  if (
    !Number.isSafeInteger(page) ||
    page < 0 ||
    page > ANNOTATION_INFERENCE_MAX_PAGE
  ) {
    throw new RangeError('Invalid inference page');
  }

  return transaction(async (client) => {
    await requireAccess(
      userId,
      sessionId,
      'view',
      client,
    );

    const annotation = (await client.query<AnnotationRow>(
      `SELECT id, origin, ai_job_id, ai_event_index
         FROM annotations
        WHERE terminal_session_id = $1::uuid
          AND id = $2::uuid`,
      [sessionId, annotationId],
    )).rows[0];

    if (!annotation) return null;

    // An annotation without its job (written by hand, or the job is gone) has
    // no Model-0 calls: the job id is NULL and matches nothing.
    const result = await client.query<TraceRow>(
      model === 'model0'
        ? BOUNDARY_INFERENCE_LIST_SQL
        : ANNOTATION_INFERENCE_LIST_SQL,
      [
        sessionId,
        model === 'model0' ? annotation.ai_job_id : annotationId,
        ANNOTATION_INFERENCE_PAGE_SIZE + 1,
        page * ANNOTATION_INFERENCE_PAGE_SIZE,
      ],
    );

    const hasMore =
      result.rows.length > ANNOTATION_INFERENCE_PAGE_SIZE;

    const attempts = {
      page,
      pageSize: ANNOTATION_INFERENCE_PAGE_SIZE,
      hasMore,
      nextPage: hasMore ? page + 1 : null,
      attempts: result.rows
        .slice(0, ANNOTATION_INFERENCE_PAGE_SIZE)
        .map(presentTrace),
    };

    return {
      sessionId,
      annotationId: annotation.id,
      origin: annotation.origin,
      aiJobId: annotation.ai_job_id,
      aiEventIndex: annotation.ai_event_index,
      ...(model === 'model0'
        ? { model0: attempts }
        : { model1: attempts }),
    };
  });
}
