/** Annotations a model is still making, in the shape the editor shows. */
import { readResultEventsWithIndexes } from '../annotations/analysis';
import { eventsFromXml, timeAnalysisEvents } from '../annotations/legacy';
import type { Annotation, AnnotationLayer } from '../annotations/types';
import type { SessionEvent } from '../session-content';

/** The part of a job this needs. */
export interface LiveJob {
  id: string;
  status: string;
  retryCount?: number;
  partialAnnotations?: string[];
  result?: { content: string[] } | null;
}

export interface LiveTimeline {
  layer: AnnotationLayer;
  annotations: Annotation[];
  /** For each annotation where its model requests are, if the result says so. */
  requests: Map<string, { jobId: string; eventIndex: number }>;
  /** False once the job failed: what it made is still shown, but never saved. */
  running: boolean;
}

const PREFIX = 'live:';
const TITLES: Record<string, string> = { running: 'AI, running', paused: 'AI, paused', completed: 'AI, saving', failed: 'AI, failed, not saved' };

/** Live timelines exist only in this browser: nothing in them can be edited or saved. */
export const isLiveId = (id: string | null | undefined): boolean => id?.startsWith(PREFIX) ?? false;

function readLines(lines: string[]): { event: SessionEvent; index: number | null }[] {
  return lines.flatMap((line) => {
    try {
      const { events, eventIndexes } = readResultEventsWithIndexes([line]);
      return events.map((event, position) => ({ event, index: eventIndexes[position] }));
    } catch {
      return [];
    }
  });
}

/** A finished job moves its lines to the result. */
const linesOf = (job: LiveJob): string[] => (job.status === 'completed' ? job.result?.content : job.partialAnnotations) ?? [];

/** One read-only timeline per job, with the same times the saved result will have. */
export function liveTimelines(jobs: LiveJob[], durationMs: number): LiveTimeline[] {
  return jobs.flatMap((job) => {
    const title = TITLES[job.status];
    const lines = title ? readLines(linesOf(job)) : [];
    const events = lines.map(({ event }) => event);
    if (events.length === 0) return [];
    const layerId = `${PREFIX}${job.id}`;
    // The next event is not known yet, so the last one ends with its own content.
    const lastWrite = events.at(-1)!.content ? eventsFromXml(events.at(-1)!.content!).at(-1)?.timeMs : undefined;
    const annotations = timeAnalysisEvents(events, lastWrite ?? durationMs).map((event, index): Annotation => ({
      id: `${layerId}:${index}`,
      layerId,
      startMs: event.startMs,
      endMs: event.endMs,
      text: event.text,
      depth: event.depth,
      origin: 'ai',
      authorName: null,
      aiBackend: null,
      aiModel: job.status === 'failed' ? 'not saved' : 'still running',
      boundaryBackend: null,
      boundaryModel: null,
      editedByName: null,
      editedAt: null,
      version: 0,
      createdAt: '',
    }));
    const requests = new Map(lines.flatMap(({ index }, position) => (index === null ? [] : [[annotations[position].id, { jobId: job.id, eventIndex: index }] as const])));
    return [{ layer: { id: layerId, title, position: Number.MAX_SAFE_INTEGER }, annotations, requests, running: job.status !== 'failed' }];
  });
}

/** Changes only when `liveTimelines` would return something else; jobs are polled every second. */
export const liveKey = (jobs: LiveJob[]): string =>
  jobs.map((job) => `${job.id} ${job.status} ${job.retryCount ?? 0} ${linesOf(job).length}`).join('\n');

/** The stored annotation that a live one became: both keep the order of the analysis. */
export function savedCounterpart(liveId: string, saved: Annotation[]): Annotation | null {
  const index = Number(liveId.slice(liveId.lastIndexOf(':') + 1));
  return [...saved].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)[index] ?? null;
}

/** The timeline to open when none is chosen: the first with annotations. */
export function layerToOpen(layers: AnnotationLayer[], annotations: Pick<Annotation, 'layerId'>[]): string | null {
  const filled = new Set(annotations.map((annotation) => annotation.layerId));
  return layers.find((layer) => filled.has(layer.id))?.id ?? layers[0]?.id ?? null;
}
