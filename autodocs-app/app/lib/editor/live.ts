/** Annotations a model is still making, in the shape the editor shows. */
import { readResultBranches, readResultEventsWithIndexes, readResultMarks, readResultOutcomes, readResultPrograms } from '../annotations/analysis';
import { eventsFromXml, markEvents, timeAnalysisEvents, timeBranches } from '../annotations/legacy';
import type { Annotation, AnnotationLayer } from '../annotations/types';
import type { SessionEvent } from '../session-content';
import { compareInTree, isBranch } from './tree';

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

/** Read line by line, so that a line that makes no sense does not hide the others. */
function readEach<Item>(lines: string[], read: (lines: string[]) => Iterable<Item>): Item[] {
  return lines.flatMap((line) => {
    try {
      return [...read([line])];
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
    const eventIndexes = lines.map(({ index }) => index);
    const timed = markEvents(timeAnalysisEvents(events, lastWrite ?? durationMs), eventIndexes, {
      marks: new Map(readEach(linesOf(job), readResultMarks)),
      programs: new Map(readEach(linesOf(job), readResultPrograms)),
      outcomes: new Map(readEach(linesOf(job), readResultOutcomes)),
    });
    const branches = timeBranches(readEach(linesOf(job), readResultBranches), timed, eventIndexes)
      .sort((a, b) => compareInTree({ ...a, origin: 'ai' }, { ...b, origin: 'ai' }));
    const annotations = [...timed, ...branches].map((event, index): Annotation => ({
      id: index < timed.length ? `${layerId}:${index}` : `${layerId}:b${index - timed.length}`,
      layerId,
      startMs: event.startMs,
      endMs: event.endMs,
      text: event.text,
      depth: event.depth,
      mark: event.mark,
      outcome: event.outcome,
      program: event.program,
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
    const indexes = [...eventIndexes, ...branches.map((branch) => branch.eventIndex)];
    const requests = new Map(indexes.flatMap((index, position) => (index === null ? [] : [[annotations[position].id, { jobId: job.id, eventIndex: index }] as const])));
    return [{ layer: { id: layerId, title, position: Number.MAX_SAFE_INTEGER }, annotations, requests, running: job.status !== 'failed' }];
  });
}

/** Changes only when `liveTimelines` would return something else; jobs are polled every second. */
export const liveKey = (jobs: LiveJob[]): string =>
  jobs.map((job) => `${job.id} ${job.status} ${job.retryCount ?? 0} ${linesOf(job).length}`).join('\n');

/** The stored annotation that a live one became: both keep the order of the analysis. */
export function savedCounterpart(liveId: string, saved: Annotation[]): Annotation | null {
  const position = liveId.slice(liveId.lastIndexOf(':') + 1);
  const branch = position.startsWith('b');
  const same = saved.filter((annotation) => isBranch(annotation) === branch).sort(compareInTree);
  return same[Number(branch ? position.slice(1) : position)] ?? null;
}

/** The timeline to open when none is chosen: the first with annotations. */
export function layerToOpen(layers: AnnotationLayer[], annotations: Pick<Annotation, 'layerId'>[]): string | null {
  const filled = new Set(annotations.map((annotation) => annotation.layerId));
  return layers.find((layer) => filled.has(layer.id))?.id ?? layers[0]?.id ?? null;
}
