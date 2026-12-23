/**
 * Decide whether a job-status poll may attempt private trace import.
 *
 * Pure policy: no network or database access.
 * Missing configuration must not break normal job polling.
 */

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const TOKEN =
  /^[A-Za-z0-9_-]{43,128}$/;

export interface TraceImportCandidate {
  status: string;
  traceExportReady?: boolean;
  targetSessionId: string | null;
  alreadyImported: boolean;
  transferToken: string | undefined;
}

export function shouldAttemptTraceImport(
  candidate: TraceImportCandidate,
): boolean {
  if (
    !['completed', 'failed', 'cancelled'].includes(
      candidate.status,
    )
  ) {
    return false;
  }

  if (candidate.traceExportReady !== true) {
    return false;
  }

  if (
    candidate.targetSessionId === null ||
    !UUID.test(candidate.targetSessionId)
  ) {
    return false;
  }

  if (candidate.alreadyImported) {
    return false;
  }

  // Feature disabled until a server-side secret is configured.
  if (
    typeof candidate.transferToken !== 'string' ||
    !TOKEN.test(candidate.transferToken)
  ) {
    return false;
  }

  return true;
}
