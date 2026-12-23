import type { PoolClient } from 'pg';

import { requireAccess } from './access';
import { linkModel1AnnotationTraces } from './model1-inference-links';
import {
  validateTraceBatch,
  type TraceBatch,
} from './trace-transfer-validate';

/**
 * Import one authenticated ML export page.
 *
 * The caller must provide a SQL transaction.
 * No ML HTTP request is made in this function.
 * Never log records: prompts may contain credentials.
 */
export async function insertInferenceTraceBatch(
  client: PoolClient,
  actorUserId: string,
  jobId: string,
  sessionId: string,
  input: unknown,
  after: string | null = null,
): Promise<TraceBatch> {
  const batch = validateTraceBatch(
    input,
    jobId,
    after,
  );

  await requireAccess(
    actorUserId,
    sessionId,
    'annotate',
    client,
  );

  const owned = await client.query(
    `SELECT 1
       FROM terminal_session_jobs
      WHERE id = $1
        AND user_id = $2
        AND target_session_id = $3
      FOR UPDATE`,
    [jobId, actorUserId, sessionId],
  );

  if (owned.rowCount !== 1) {
    throw new Error(
      'Inference trace job/session ownership mismatch',
    );
  }

  for (const { sha256, trace } of batch.records) {
    const values = [
      trace.id,
      sessionId,
      jobId,
      trace.request_group_id,
      trace.attempt_no,
      trace.model_step,
      trace.chunk_index,
      trace.event_index,
      trace.model_backend,
      trace.model_name,
      trace.status,
      trace.prompt_text,
      trace.reasoning_text,
      trace.answer_text,
      trace.prompt_tokens,
      trace.reasoning_tokens,
      trace.completion_tokens,
      trace.total_tokens,
      trace.finish_reason,
      trace.thinking_enabled,
      JSON.stringify(trace.request_settings),
      trace.response_usage === null
        ? null
        : JSON.stringify(trace.response_usage),
      trace.error_text,
      trace.started_at,
      trace.finished_at,
      sha256,
    ];

    const inserted = await client.query(
      `INSERT INTO inference_traces (
         id, terminal_session_id, job_id,
         request_group_id, attempt_no, model_step,
         chunk_index, event_index, model_backend, model_name,
         status, prompt_text, reasoning_text, answer_text,
         prompt_tokens, reasoning_tokens, completion_tokens,
         total_tokens, finish_reason, thinking_enabled,
         request_settings, response_usage, error_text,
         started_at, finished_at, source_sha256
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
         $11, $12, $13, $14, $15, $16, $17, $18,
         $19, $20, $21::jsonb, $22::jsonb, $23, $24,
         $25, $26
       )
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      values,
    );

    if (inserted.rowCount === 1) {
      continue;
    }

    // Re-import only the identical original record.
    // Never overwrite conflicting historical traces.
    const previous = await client.query<{
      terminal_session_id: string;
      job_id: string | null;
      source_sha256: string | null;
    }>(
      `SELECT terminal_session_id, job_id, source_sha256
         FROM inference_traces
        WHERE id = $1
        FOR UPDATE`,
      [trace.id],
    );

    const existing = previous.rows[0];

    if (
      !existing ||
      existing.terminal_session_id !== sessionId ||
      existing.job_id !== jobId ||
      existing.source_sha256 !== sha256
    ) {
      throw new Error(
        'Conflicting or cross-session inference trace',
      );
    }
  }

  if (!batch.has_more) {
    // Reconcile all attempts from every page.
    // The caller marks the import complete in the
    // same PostgreSQL transaction.
    await linkModel1AnnotationTraces(
      client,
      jobId,
      sessionId,
    );
  }

  return batch;
}
