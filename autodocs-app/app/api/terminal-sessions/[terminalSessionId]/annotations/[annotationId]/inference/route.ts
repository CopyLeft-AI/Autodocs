import { NextResponse, type NextRequest } from 'next/server';

import { getRequestUser } from '@/app/lib/server/request-auth';
import { RequestError } from '@/app/lib/server/recordings/errors';
import {
  readAnnotationInferencePage,
  ANNOTATION_INFERENCE_MAX_PAGE,
} from '@/app/lib/server/recordings/annotation-inference-store';

/*
 * Exactly five UUID groups:
 * 8-4-4-4-12 hexadecimal characters.
 */
const UUID =
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const HEADERS = {
  'Cache-Control': 'private, no-store, max-age=0',
  Pragma: 'no-cache',
  'X-Content-Type-Options': 'nosniff',
  Vary: 'Cookie, Authorization',
};

function reply(body: unknown, status: number) {
  return NextResponse.json(
    body,
    { status, headers: HEADERS },
  );
}

export async function GET(
  request: NextRequest,
  context: {
    params: Promise<{
      terminalSessionId: string;
      annotationId: string;
    }>;
  },
) {
  try {
    const user = await getRequestUser(request);

    if (!user) {
      return reply(
        { message: 'Unauthorized' },
        401,
      );
    }

    const { terminalSessionId: sessionId, annotationId } =
      await context.params;

    if (
      !UUID.test(sessionId) ||
      !UUID.test(annotationId)
    ) {
      return reply(
        { message: 'Invalid identifier' },
        400,
      );
    }

    const params = new URL(request.url).searchParams;

    // Reject ambiguous duplicate pagination parameters.
    if (params.getAll('page').length > 1) {
      return reply(
        { message: 'Invalid page' },
        400,
      );
    }

    const raw = params.get('page');

    if (
      raw !== null &&
      !/^(0|[1-9][0-9]{0,2})$/.test(raw)
    ) {
      return reply(
        { message: 'Invalid page' },
        400,
      );
    }

    const page =
      raw === null ? 0 : Number(raw);

    if (page > ANNOTATION_INFERENCE_MAX_PAGE) {
      return reply(
        { message: 'Invalid page' },
        400,
      );
    }

    const models = params.getAll('model');
    const model = models[0] ?? 'model1';

    if (
      models.length > 1 ||
      (model !== 'model0' && model !== 'model1')
    ) {
      return reply(
        { message: 'Invalid model' },
        400,
      );
    }

    const data = await readAnnotationInferencePage(
      user.id,
      sessionId,
      annotationId,
      page,
      model,
    );

    return data
      ? reply(data, 200)
      : reply(
          { message: 'Annotation not found' },
          404,
        );

  } catch (error) {
    if (error instanceof RequestError) {
      return reply(
        { message: error.message },
        error.status,
      );
    }

    // Do not leak private prompts or provider errors.
    return reply(
      { message: 'Could not read inference traces' },
      500,
    );
  }
}
