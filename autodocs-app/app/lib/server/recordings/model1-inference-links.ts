import type { PoolClient } from 'pg';

/**
 * Associate stored Model-1 inference attempts with their
 * original AI annotations.
 *
 * The caller must verify job ownership and session access.
 * The query must run within the final import transaction.
 *
 * All attempts are retained, including failed retries.
 */
export const MODEL1_ANNOTATION_LINK_SQL = `
  INSERT INTO annotation_inference_links (
    annotation_id,
    terminal_session_id,
    trace_id,
    link_role
  )
  SELECT
    a.id,
    a.terminal_session_id,
    t.id,
    'model1_annotation'
  FROM inference_traces AS t
  INNER JOIN annotations AS a
    ON a.terminal_session_id = t.terminal_session_id
   AND a.ai_job_id = t.job_id
   AND a.ai_event_index = t.event_index
   AND a.origin = 'ai'
  WHERE t.job_id = $1::uuid
    AND t.terminal_session_id = $2::uuid
    AND t.model_step = 'annotate'
    AND t.event_index IS NOT NULL
  ON CONFLICT (annotation_id, trace_id, link_role)
    DO NOTHING
`;

export async function linkModel1AnnotationTraces(
  client: PoolClient,
  jobId: string,
  sessionId: string,
): Promise<number> {
  const result = await client.query(
    MODEL1_ANNOTATION_LINK_SQL,
    [jobId, sessionId],
  );

  return result.rowCount ?? 0;
}
