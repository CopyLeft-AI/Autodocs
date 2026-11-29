"use client";

import { IconTimelineEvent } from '@tabler/icons-react';
import { useState } from 'react';
import type { MlJobStatus } from '@/app/lib/server/ml-jobs';
import { Modal } from './Modal';

export function InferenceLog({ jobs }: { jobs: MlJobStatus[] }) {
  const [open, setOpen] = useState(false);
  if (!jobs.length) return null;
  const active = jobs.some((job) => job.status === 'running' || job.status === 'queued');
  const attention = jobs.some((job) => job.status === 'failed' || job.nextRetryAt ||
    [...job.timeline].reverse().find((event) => event.kind.startsWith('inference-'))?.kind === 'inference-retry');
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs ${attention ? 'border-amber-400 text-amber-300' : 'border-primary/50 text-primary'}`}>
        <IconTimelineEvent size={15} className={active ? 'motion-safe:animate-pulse' : ''} />
        Inference log
      </button>
      {open && (
        <Modal title="Inference log" onClose={() => setOpen(false)}>
          <div className="max-h-[60vh] space-y-4 overflow-y-auto pr-1">
            {jobs.map((job) => {
              const timeline = [...new Map([...(job.inferenceErrors ?? []), ...job.timeline].map((event) => [JSON.stringify(event), event])).values()]
                .sort((first, second) => second.at.localeCompare(first.at));
              return (
                <section key={job.id}>
                  <h3 className="mb-2 text-sm">{job.title} · {job.status}</h3>
                  <ol className="space-y-3">
                    {timeline.map((event) => (
                      <li key={JSON.stringify(event)} className="text-xs">
                        <time dateTime={event.at} className="font-mono text-muted-foreground">{new Date(event.at).toLocaleTimeString()}</time>
                        <span className="ml-2 text-muted-foreground">{event.kind}</span>
                        <p className="whitespace-pre-wrap break-words">{event.message}</p>
                      </li>
                    ))}
                  </ol>
                </section>
              );
            })}
          </div>
        </Modal>
      )}
    </>
  );
}
