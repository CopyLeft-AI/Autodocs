import type { MlJobStatus } from '@/app/lib/server/ml-jobs';
import { readResultEvents } from '@/app/lib/annotations/analysis';
import { eventsFromXml } from '@/app/lib/annotations/legacy';
import { formatTime } from '@/app/lib/editor/timeline';

export function LiveAnnotations({ job, onSeek }: { job: MlJobStatus; onSeek: (timeMs: number) => void }) {
  const lines = job.partialAnnotations;
  if (!lines?.length || !['running', 'paused'].includes(job.status)) return null;
  const events = lines.flatMap((line, index) => {
    try {
      return readResultEvents([line]).map((event) => ({ ...event, index }));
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
