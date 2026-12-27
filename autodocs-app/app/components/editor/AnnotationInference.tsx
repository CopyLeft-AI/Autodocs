"use client";

import { useEffect, useMemo, useState } from 'react';
import { fetchInferencePage, thinkingText, type InferenceSource, type InspectorAttempt } from '@/app/lib/editor/inference-inspector-client';
import { InferenceInspector } from './InferenceInspector';

/** Requests of a finished job arrive in the database a moment after its annotations. */
const RETRY_MILLISECONDS = 3000;
const RETRIES = 5;

/**
 * What the model thought when it wrote an AI annotation, next to the text
 * itself, and the way to its full requests. Works while the model is running.
 */
export function AnnotationInference(properties: { sessionId: string; annotationId: string; live: { jobId: string; eventIndex: number } | null; annotationText: string }) {
  const { sessionId, annotationId, annotationText } = properties;
  const jobId = properties.live?.jobId;
  const eventIndex = properties.live?.eventIndex;
  const source = useMemo<InferenceSource>(
    () => (jobId !== undefined && eventIndex !== undefined ? { jobId, eventIndex } : { sessionId, annotationId }),
    [jobId, eventIndex, sessionId, annotationId],
  );
  // The inspector stays with its annotation when a newer one arrives behind it.
  const [inspected, setInspected] = useState<{ source: InferenceSource; text: string } | null>(null);
  const [found, setFound] = useState<{ source: InferenceSource; attempt: InspectorAttempt | null } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async (retries: number) => {
      const page = await fetchInferencePage(source, 0, controller.signal).catch(() => null);
      if (controller.signal.aborted) return;
      const attempts = page?.model1?.attempts ?? [];
      const attempt = attempts.findLast((entry) => entry.status === 'completed') ?? attempts.at(-1) ?? null;
      const mayArrive = page === null || page.aiJobId !== null;
      if (!attempt && mayArrive && retries > 0) timer = setTimeout(() => void read(retries - 1), RETRY_MILLISECONDS);
      else setFound({ source, attempt });
    };
    void read(RETRIES);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [source]);

  const attempt = found?.source === source ? found.attempt : undefined;
  return (
    <section aria-label="Thinking" className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs text-muted-foreground">Thinking</h3>
        <button type="button" onClick={() => setInspected({ source, text: annotationText })} title="The prompts, thinking and answers behind this annotation"
          className="rounded-lg border border-primary/50 px-2 py-1 text-xs text-primary hover:bg-primary/10">
          Inference Inspector
        </button>
      </div>
      <p className={`max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-border px-3 py-2 text-xs leading-relaxed ${attempt ? 'text-foreground' : 'text-muted-foreground'}`}>
        {attempt === undefined ? 'Loading...' : attempt === null ? 'No model requests are stored for this annotation.' : thinkingText(attempt)}
      </p>
      {inspected && <InferenceInspector source={inspected.source} annotationText={inspected.text} onClose={() => setInspected(null)} />}
    </section>
  );
}
