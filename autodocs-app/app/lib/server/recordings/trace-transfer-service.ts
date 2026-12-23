import {
  mlServiceUrl,
  readMlJob,
} from '@/app/lib/server/ml-jobs';

import { transaction } from './access';
import { insertInferenceTraceBatch } from './inference-trace-import';
import {
  fetchPrivateMlTracePage,
  TRACE_TRANSFER_PAGE_SIZE,
} from './ml-trace-transfer-client';

const MAX_PAGES = 250;

/**
 * Transfer immutable ML attempts into PostgreSQL.
 *
 * Each page is committed independently and is safe to retry.
 * No ML files are acknowledged or deleted here.
 *
 * This function is not yet attached to web routes or job polling.
 */
export async function transferFinishedJobInferenceTraces(
  actorUserId: string,
  jobId: string,
  sessionId: string,
): Promise<{
  importedOrVerified: number;
  pages: number;
}> {
  const job = await readMlJob(jobId);

  if (
    !['completed', 'failed', 'cancelled'].includes(
      job.status,
    )
  ) {
    throw new Error(
      'Inference traces can be transferred only after job termination',
    );
  }

  if (job.traceExportReady !== true) {
    throw new Error(
      'Inference trace export is not finalized',
    );
  }

  const mlBaseUrl = mlServiceUrl();

  const secret =
    process.env.AUTODOCS_TRACE_TRANSFER_TOKEN;

  let after: string | null = null;
  let count = 0;

  for (let page = 0; page < MAX_PAGES; page++) {
    const raw = await fetchPrivateMlTracePage(
      mlBaseUrl,
      secret,
      jobId,
      after,
      TRACE_TRANSFER_PAGE_SIZE,
    );

    const result = await transaction(async (client) => {
      const imported = await insertInferenceTraceBatch(
        client,
        actorUserId,
        jobId,
        sessionId,
        raw,
        after,
      );

      if (!imported.has_more) {
        // Commit the final page and import confirmation atomically.
        // Partial pages do not mark the job as fully imported.
        const marked = await client.query(
          `UPDATE terminal_session_jobs
              SET trace_imported_at =
                    COALESCE(trace_imported_at, NOW()),
                  trace_imported_count = (
                    SELECT COUNT(*)::integer
                      FROM inference_traces
                     WHERE job_id = $1
                       AND terminal_session_id = $3
                  )
            WHERE id = $1
              AND user_id = $2
              AND target_session_id = $3
            RETURNING id`,
          [jobId, actorUserId, sessionId],
        );

        if (marked.rowCount !== 1) {
          throw new Error(
            'Could not confirm private inference trace import',
          );
        }
      }

      return imported;
    });

    count += result.records.length;

    if (!result.has_more) {
      return {
        importedOrVerified: count,
        pages: page + 1,
      };
    }

    if (result.next_cursor === null) {
      throw new Error(
        'Incomplete private inference transfer cursor',
      );
    }

    after = result.next_cursor;
  }

  throw new Error(
    'Private inference transfer exceeded maximum page count',
  );
}
