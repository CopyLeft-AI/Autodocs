/**
 * Private ML trace export.
 * Server-side only; never import into a client component.
 */

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const TOKEN = /^[A-Za-z0-9_-]{43,128}$/;
const MAX_FILE_BYTES = 4 * 1024 * 1024;

export const TRACE_TRANSFER_PAGE_SIZE = 4;

/** Refuse to send the transfer secret anywhere but a loopback ML service. */
function privateMlEndpoint(
  mlBaseUrl: string,
  secret: string | undefined,
): { base: URL; token: string } {
  if (
    typeof secret !== 'string' ||
    !TOKEN.test(secret)
  ) {
    throw new Error(
      'Inference trace transfer is not configured',
    );
  }

  let base: URL;

  try {
    base = new URL(mlBaseUrl);
  } catch {
    throw new Error(
      'Invalid ML service URL for private transfer',
    );
  }

  // Never send the transfer secret to a remote ML URL.
  if (
    base.protocol !== 'http:' ||
    !['127.0.0.1', '[::1]'].includes(base.hostname) ||
    !base.port ||
    base.username ||
    base.password ||
    (base.pathname !== '/' && base.pathname !== '') ||
    base.search ||
    base.hash
  ) {
    throw new Error(
      'Private trace transfer requires a loopback ML URL',
    );
  }

  return { base, token: secret };
}

/**
 * Read one page from the authenticated loopback-only ML endpoint.
 *
 * Returns unknown. The PostgreSQL importer independently validates
 * every field before inserting data.
 */
export async function fetchPrivateMlTracePage(
  mlBaseUrl: string,
  secret: string | undefined,
  jobId: string,
  after: string | null = null,
  limit = TRACE_TRANSFER_PAGE_SIZE,
  fetchImpl: typeof fetch = fetch,
): Promise<unknown> {
  if (
    !UUID.test(jobId) ||
    (after !== null && !UUID.test(after))
  ) {
    throw new Error('Invalid inference transfer identifier');
  }

  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 20
  ) {
    throw new Error('Invalid inference transfer page size');
  }

  const { base, token } = privateMlEndpoint(mlBaseUrl, secret);

  const url = new URL(
    `/internal/jobs/${jobId}/inference-traces`,
    base,
  );

  url.searchParams.set('limit', String(limit));

  if (after !== null) {
    url.searchParams.set('after', after);
  }

  return readPrivateJson(url, token, limit, fetchImpl);
}

/**
 * Look at the attempts of a job that may still be running, in the order of the
 * inspector. The ML service keeps them until the regular transfer.
 */
export async function fetchPrivateMlLiveTraces(
  mlBaseUrl: string,
  secret: string | undefined,
  jobId: string,
  query: { step: 'boundaries' | 'annotate'; index: number | null; offset: number; limit: number },
  fetchImpl: typeof fetch = fetch,
): Promise<unknown> {
  if (!UUID.test(jobId)) throw new Error('Invalid inference transfer identifier');
  const { base, token } = privateMlEndpoint(mlBaseUrl, secret);
  const url = new URL(`/internal/jobs/${jobId}/inference-traces/live`, base);
  url.searchParams.set('step', query.step);
  url.searchParams.set('offset', String(query.offset));
  url.searchParams.set('limit', String(query.limit));
  if (query.index !== null) url.searchParams.set('index', String(query.index));
  return readPrivateJson(url, token, query.limit, fetchImpl);
}

/** GET private JSON with the transfer token and a limit on its size. */
async function readPrivateJson(
  url: URL,
  token: string,
  limit: number,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  const response = await fetchImpl(url.toString(), {
    method: 'GET',
    headers: {
      'X-Autodocs-Trace-Token': token,
      Accept: 'application/json',
      'Cache-Control': 'no-store',
    },
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });

  // Error bodies can contain private information. Never log them.
  if (!response.ok) {
    throw new Error(
      `Private inference transfer failed (HTTP ${response.status})`,
    );
  }

  if (
    !/^application\/json(?:\s*;|\s*$)/i.test(
      response.headers.get('content-type') ?? '',
    )
  ) {
    throw new Error(
      'Private inference transfer returned non-JSON data',
    );
  }

  // JSON re-encoding may expand escaping relative to stored files.
  const maxBytes =
    limit * (MAX_FILE_BYTES * 2 + 65_536) + 65_536;

  const lengthHeader = response.headers.get('content-length');

  if (lengthHeader !== null) {
    const claimed = Number(lengthHeader);

    if (
      !Number.isSafeInteger(claimed) ||
      claimed < 0 ||
      claimed > maxBytes
    ) {
      throw new Error(
        'Private inference transfer response exceeds size limit',
      );
    }
  }

  if (!response.body) {
    throw new Error(
      'Private inference transfer response has no body',
    );
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) break;

      received += value.byteLength;

      if (received > maxBytes) {
        await reader.cancel();

        throw new Error(
          'Private inference transfer response exceeds size limit',
        );
      }

      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  try {
    const jsonText = new TextDecoder(
      'utf-8',
      { fatal: true },
    ).decode(
      Buffer.concat(
        chunks.map((part) => Buffer.from(part)),
        received,
      ),
    );

    return JSON.parse(jsonText) as unknown;
  } catch {
    throw new Error(
      'Invalid private inference transfer JSON',
    );
  }
}

/**
 * Tell the ML service that these traces are committed to PostgreSQL, so it
 * erases its own copies. Repeating the call is harmless.
 */
export async function acknowledgePrivateMlTraces(
  mlBaseUrl: string,
  secret: string | undefined,
  jobId: string,
  traceIds: readonly string[],
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (!UUID.test(jobId) || !traceIds.every((id) => UUID.test(id))) {
    throw new Error('Invalid inference transfer identifier');
  }

  const { base, token } = privateMlEndpoint(mlBaseUrl, secret);

  const response = await fetchImpl(
    new URL(`/internal/jobs/${jobId}/inference-traces/acknowledge`, base).toString(),
    {
      method: 'POST',
      headers: {
        'X-Autodocs-Trace-Token': token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ids: traceIds }),
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    },
  );

  if (response.status !== 204) {
    throw new Error(
      `Private inference acknowledgement failed (HTTP ${response.status})`,
    );
  }
}
