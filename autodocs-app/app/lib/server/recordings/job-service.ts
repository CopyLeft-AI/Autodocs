// Ours
import { db } from '@/app/lib/server/db';
import { readMlJob, type MlJobStatus } from '@/app/lib/server/ml-jobs';
import { transaction } from './access';
import { saveAnalysisResult } from './analysis-service';
import { shouldAttemptTraceImport } from './trace-transfer-policy';
import { transferFinishedJobInferenceTraces } from './trace-transfer-service';
import type { Actor } from './annotation-store';

interface JobRow {
  title: string;
  duration_seconds: number;
  terminal_session_id: string | null;
  target_session_id: string | null;
  trace_imported_at: Date | null;
}

export interface JobProgress {
  job: MlJobStatus;
  /** Set once the finished result has been saved. */
  terminalSessionId: string | null;
}

const COLUMNS = 'title, duration_seconds, terminal_session_id, target_session_id, trace_imported_at';

/** Read job progress and save its result exactly once. */
export async function readJobAndSaveResult(
  user: Actor,
  jobId: string,
): Promise<JobProgress | null> {
  const row = (await db.query<JobRow>(
    `SELECT ${COLUMNS}
       FROM terminal_session_jobs
      WHERE id = $1 AND user_id = $2`,
    [jobId, user.id],
  )).rows[0];

  if (!row) return null;

  const job = {
    ...await readMlJob(jobId),
    sessionId: row.target_session_id,
  };

  await db.query(
    `UPDATE terminal_session_jobs
        SET status = $2,
            progress_percent = $3,
            error_message = $4,
            updated_at = NOW()
      WHERE id = $1 AND user_id = $5`,
    [jobId, job.status, job.percent, job.error, user.id],
  );

  const result = job.result;

  let terminalSessionId = row.terminal_session_id;

  if (
    job.status === 'completed' &&
    result &&
    !terminalSessionId
  ) {
    terminalSessionId = await transaction(async (client) => {
      // Concurrent polls must not save the same result twice.
      const locked = (await client.query<JobRow>(
        `SELECT ${COLUMNS}
           FROM terminal_session_jobs
          WHERE id = $1 AND user_id = $2
          FOR UPDATE`,
        [jobId, user.id],
      )).rows[0];

      if (!locked) {
        throw new Error('Analysis job no longer exists.');
      }

      if (locked.terminal_session_id) {
        return locked.terminal_session_id;
      }

      let sessionId = locked.target_session_id;

      if (!sessionId) {
        // Preserve the existing legacy-job fallback.
        sessionId = (await client.query<{ id: string }>(
          `INSERT INTO terminal_sessions (
             title, duration_seconds, content,
             legacy_imported
           )
           VALUES ($1, $2, '', TRUE)
           RETURNING id`,
          [locked.title, locked.duration_seconds],
        )).rows[0].id;

        await client.query(
          `INSERT INTO terminal_session_access (
             user_id, terminal_session_id, owner
           )
           VALUES ($1, $2, TRUE)`,
          [user.id, sessionId],
        );
      }

      await saveAnalysisResult(
        client, sessionId, user, result, jobId,
      );

      await client.query(
        `UPDATE terminal_session_jobs
            SET terminal_session_id = $2,
                updated_at = NOW()
          WHERE id = $1 AND user_id = $3`,
        [jobId, sessionId, user.id],
      );

      return sessionId;
    });
  }

  const eligible = shouldAttemptTraceImport({
    status: job.status,
    traceExportReady: job.traceExportReady,
    targetSessionId: row.target_session_id,
    alreadyImported: row.trace_imported_at !== null,
    transferToken: process.env.AUTODOCS_TRACE_TRANSFER_TOKEN,
  });

  if (eligible && row.target_session_id) {
    try {
      await transferFinishedJobInferenceTraces(
        user.id,
        jobId,
        row.target_session_id,
      );
    } catch {
      // Trace transfer is best effort. Never expose the private
      // HTTP response, prompts, thinking or token in logs.
      // A later poll retries because trace_imported_at is still NULL.
      console.warn(
        'Private inference trace import deferred for job',
        jobId,
      );
    }
  }

  return {
    job,
    terminalSessionId,
  };
}
