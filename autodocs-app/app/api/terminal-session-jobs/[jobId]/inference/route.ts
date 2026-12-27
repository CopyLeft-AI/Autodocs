import { NextResponse, type NextRequest } from 'next/server';

import { getRequestUser } from '@/app/lib/server/request-auth';
import { readLiveInferencePage } from '@/app/lib/server/recordings/live-inference-store';
import { RequestError } from '@/app/lib/server/recordings/errors';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const NUMBER = /^(0|[1-9][0-9]{0,2})$/;
const EVENT = /^(0|[1-9][0-9]{0,6})$/;

const HEADERS = {
  'Cache-Control': 'private, no-store, max-age=0',
  'X-Content-Type-Options': 'nosniff',
  Vary: 'Cookie, Authorization',
};

const reply = (body: unknown, status: number) => NextResponse.json(body, { status, headers: HEADERS });

/** Prompt, thinking and answer of one event while its analysis is running. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ jobId: string }> }) {
  try {
    const user = await getRequestUser(request);
    if (!user) return reply({ message: 'Unauthorized' }, 401);
    const { jobId } = await params;
    const query = request.nextUrl.searchParams;
    const event = query.get('event') ?? '';
    const page = query.get('page') ?? '0';
    const model = query.get('model') ?? 'model1';
    if (!UUID.test(jobId) || !EVENT.test(event) || !NUMBER.test(page) || (model !== 'model0' && model !== 'model1')) {
      return reply({ message: 'Invalid job, event, page or model' }, 400);
    }
    const data = await readLiveInferencePage(user.id, jobId, Number(event), Number(page), model);
    return data ? reply(data, 200) : reply({ message: 'Analysis not found' }, 404);
  } catch (error) {
    if (error instanceof RequestError) return reply({ message: error.message }, error.status);
    // Prompts and provider errors are private: neither logged nor returned.
    return reply({ message: 'Could not read inference traces' }, 502);
  }
}
