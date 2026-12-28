import { db } from '@/app/lib/server/db';
import { mlServiceUrl } from '@/app/lib/server/ml-jobs';

import { requireAccess } from './access';
import { ANNOTATION_INFERENCE_PAGE_SIZE, presentTrace, type InspectedModel } from './annotation-inference-store';
import { fetchPrivateMlLiveTraces } from './ml-trace-transfer-client';
import { validateLiveTraces } from './trace-transfer-validate';

/**
 * A page of the inspector for one event of an analysis that is still running. Its
 * attempts are not in the database yet, so they are read from the ML service.
 * Only the person who started the analysis sees them.
 */
export async function readLiveInferencePage(
  userId: string,
  jobId: string,
  eventIndex: number,
  page: number,
  model: InspectedModel = 'model1',
) {
  const job = (await db.query<{ target_session_id: string | null }>(
    'SELECT target_session_id FROM terminal_session_jobs WHERE id = $1::uuid AND user_id = $2',
    [jobId, userId],
  )).rows[0];
  if (!job?.target_session_id) return null;
  await requireAccess(userId, job.target_session_id, 'view');

  const { records, hasMore } = validateLiveTraces(
    await fetchPrivateMlLiveTraces(mlServiceUrl(), process.env.AUTODOCS_TRACE_TRANSFER_TOKEN, jobId, {
      step: model === 'model0' ? 'boundaries' : 'annotate',
      index: model === 'model0' ? null : eventIndex,
      offset: page * ANNOTATION_INFERENCE_PAGE_SIZE,
      limit: ANNOTATION_INFERENCE_PAGE_SIZE,
    }),
    jobId,
  );
  const attempts = {
    page,
    pageSize: ANNOTATION_INFERENCE_PAGE_SIZE,
    hasMore,
    nextPage: hasMore ? page + 1 : null,
    attempts: records.map(({ sha256, trace }) => presentTrace({ ...trace, source_sha256: sha256 })),
  };
  return {
    sessionId: job.target_session_id,
    annotationId: null,
    origin: 'ai' as const,
    aiJobId: jobId,
    aiEventIndex: eventIndex,
    ...(model === 'model0' ? { model0: attempts } : { model1: attempts }),
  };
}
