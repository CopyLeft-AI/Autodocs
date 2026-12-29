import type { MlJobStatus } from '@/app/lib/server/ml-jobs';
import { readResultBranches, readResultEvents } from '@/app/lib/annotations/analysis';
import { eventsFromXml } from '@/app/lib/annotations/legacy';
import type { Annotation } from '@/app/lib/annotations/types';
import { formatTime } from '@/app/lib/editor/timeline';
import { AnnotationInference } from './AnnotationInference';
import type { LiveTimeline } from '@/app/lib/editor/live';
import { ProvenanceBadge } from './ProvenanceBadge';

/** One annotation of a model that is still working: to read, not to edit. */
export function LiveAnnotationDetails({ annotation, timeline, heading }: { annotation: Annotation; timeline: LiveTimeline; heading?: string }) {
  const requests = timeline.requests.get(annotation.id);
  return (
    <div className="space-y-2 text-sm text-foreground">
      {heading && <h3 className="text-xs text-primary">{heading}</h3>}
      <ProvenanceBadge annotation={annotation} />
      <p className="whitespace-pre-wrap break-words rounded-lg border border-border bg-background px-3 py-2">{annotation.text}</p>
      <p className="font-mono text-xs text-muted-foreground">{formatTime(annotation.startMs, true)} to {formatTime(annotation.endMs, true)}</p>
      <p className="text-xs text-muted-foreground">{timeline.running ? 'You can edit it when the analysis is finished.' : 'The analysis failed, so this was not saved.'}</p>
      {requests && <AnnotationInference source={requests} annotationText={annotation.text} />}
    </div>
  );
}

export function LiveAnnotations({ job, onSeek }: { job: MlJobStatus; onSeek: (timeMs: number) => void }) {
  const lines = job.partialAnnotations;
  if (!lines?.length || !['running', 'paused'].includes(job.status)) return null;
  const events = lines.flatMap((line, index) => {
    try {
      const branches = readResultBranches([line]).map(({ label }) => ({ label: `Branch: ${label}`, content: null }));
      return [...readResultEvents([line]), ...branches].map((event) => ({ ...event, index }));
    } catch {
      return [];
    }
  }).reverse();
  return (
    <section aria-label="Generating annotations" className="rounded-lg border border-primary/40 p-2">
      <h3 className="mb-1 text-xs text-primary">Generating annotations · {events.length}</h3>
      <ol aria-live="polite" className="max-h-28 space-y-1 overflow-y-auto">
        {events.map((event) => {
          const start = event.content ? eventsFromXml(event.content)[0]?.timeMs : undefined;
          return (
            <li key={`${job.retryCount ?? 0}-${event.index}`} className="live-annotation rounded bg-primary/10 px-2 py-1 text-xs">
              {start !== undefined && <button type="button" onClick={() => onSeek(start)} className="mr-2 font-mono text-primary hover:underline">{formatTime(start)}</button>}
              {event.label}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
