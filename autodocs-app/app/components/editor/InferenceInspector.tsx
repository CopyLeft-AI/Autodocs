"use client";

import { useEffect, useState } from 'react';
import { Modal } from '@/app/components/Modal';
import {
  fetchAnnotationInferencePage,
  InspectorFetchError,
  type InspectedModel,
  type InspectorAttempt,
  type InspectorPage,
} from '@/app/lib/editor/inference-inspector-client';

type Tab = 'prompt' | 'thinking' | 'answer';

interface Props {
  sessionId: string;
  annotationId: string;
  annotationText: string;
  onClose: () => void;
}

function count(value: number | null) {
  return value === null ? '—' : value.toLocaleString('en-US');
}

function tabText(attempt: InspectorAttempt, tab: Tab): string {
  if (tab === 'prompt') return attempt.promptText;
  if (tab === 'answer') return attempt.answerText ?? 'No answer was recorded.';
  if (attempt.reasoningText !== null) return attempt.reasoningText;
  return attempt.thinkingEnabled
    ? 'No thinking available: the model server returned none.'
    : 'Thinking was off for this request.';
}

/** Name one attempt in the picker; Model 0 by its section and verdict. */
function attemptLabel(attempt: InspectorAttempt): string {
  const retry = attempt.attemptNo > 1 ? ` · attempt ${attempt.attemptNo}` : '';
  if (attempt.chunkIndex === null) {
    return `Attempt ${attempt.attemptNo} · ${attempt.status} · ${attempt.requestGroupId.slice(0, 8)}`;
  }
  const verdict = attempt.answerText?.trim().slice(0, 60) || 'no answer';
  return `Section ${attempt.chunkIndex + 1} · ${verdict} · ${attempt.status}${retry}`;
}

const MODELS: { id: InspectedModel; label: string; help: string }[] = [
  { id: 'model1', label: 'Model 1: description', help: 'The requests that wrote this annotation.' },
  { id: 'model0', label: 'Model 0: event boundaries', help: 'All requests that split this recording into events. The answer names where an event begins: either the time of one section in seconds, or the line numbers of a longer part.' },
];

export function InferenceInspector({ sessionId, annotationId, annotationText, onClose }: Props) {
  const [model, setModel] = useState<InspectedModel>('model1');
  const [page, setPage] = useState(0);
  const [reload, setReload] = useState(0);
  const [data, setData] = useState<InspectorPage | null>(null);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'access' | 'error'>('loading');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('prompt');

  useEffect(() => {
    const controller = new AbortController();
    setPhase('loading');
    setData(null);
    void fetchAnnotationInferencePage(sessionId, annotationId, page, controller.signal, undefined, model)
      .then((result) => {
        if (controller.signal.aborted) return;
        setData(result);
        setSelectedId(null);
        setPhase('ready');
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setPhase(error instanceof InspectorFetchError && error.kind === 'access' ? 'access' : 'error');
      });
    return () => controller.abort();
  }, [sessionId, annotationId, page, reload, model]);

  const found = data?.[model];
  const attempts = found?.attempts ?? [];
  const attempt = attempts.find((item) => item.id === selectedId) ?? attempts[0] ?? null;

  return (
    <Modal title="Inference Inspector" onClose={onClose} size="wide">
      <div className="w-full max-w-[min(92vw,58rem)] space-y-4 text-sm">
        <section className="rounded-lg border border-border bg-muted/30 p-3">
          <p className="text-xs font-medium text-muted-foreground">Selected AI annotation</p>
          <p className="mt-1 break-words">{annotationText || 'No text'}</p>
          {data?.aiEventIndex !== null && data?.aiEventIndex !== undefined && (
            <p className="mt-1 font-mono text-xs text-muted-foreground">Event index: {data.aiEventIndex}</p>
          )}
        </section>

        <div className="space-y-1">
          <div role="group" aria-label="Model" className="flex flex-wrap gap-2">
            {MODELS.map(({ id, label }) => (
              <button key={id} type="button" aria-pressed={model === id}
                onClick={() => { if (id === model) return; setPhase('loading'); setModel(id); setPage(0); setTab('prompt'); }}
                className={`rounded border px-3 py-1.5 ${model === id
                  ? 'border-primary bg-primary/10 text-primary'
                  : 'border-border text-muted-foreground hover:text-foreground'}`}>
                {label}
              </button>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">{MODELS.find(({ id }) => id === model)?.help}</p>
        </div>

        {phase === 'loading' && <p role="status" className="text-muted-foreground">Loading the model requests…</p>}
        {phase === 'access' && (
          <p role="alert" className="rounded border border-border p-3">
            This annotation is not available, or you may not see its model requests.
          </p>
        )}
        {phase === 'error' && (
          <div role="alert" className="space-y-2 rounded border border-destructive/40 p-3">
            <p>The model requests could not be loaded.</p>
            <button type="button" className="rounded border border-border px-3 py-1.5 hover:bg-accent"
              onClick={() => setReload((n) => n + 1)}>Try again</button>
          </div>
        )}
        {phase === 'ready' && attempts.length === 0 && (
          <p role="status" className="rounded border border-border p-3 text-muted-foreground">
            No requests to this model are stored. The analysis may be older than this feature,
            or its data may not have arrived yet.
          </p>
        )}

        {phase === 'ready' && attempt && data && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <label htmlFor="inspector-attempt" className="font-medium">{model === 'model0' ? 'Section' : 'Attempt'}</label>
              <select id="inspector-attempt" className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1.5"
                value={attempt.id} onChange={(event) => { setSelectedId(event.target.value); setTab('prompt'); }}>
                {attempts.map((item) => (
                  <option key={item.id} value={item.id}>
                    {attemptLabel(item)}
                  </option>
                ))}
              </select>
              <span className="rounded border border-border px-2 py-1 text-xs">{attempt.status}</span>
            </div>
            <div role="tablist" aria-label="Request details" className="flex gap-2 border-b border-border">
              {([['prompt', 'Prompt'], ['thinking', 'Thinking'], ['answer', 'Answer']] as const)
                .map(([id, label]) => (
                  <button key={id} type="button" role="tab" aria-selected={tab === id}
                    onClick={() => setTab(id)}
                    className={`border-b-2 px-3 py-2 ${tab === id
                      ? 'border-primary text-primary'
                      : 'border-transparent text-muted-foreground hover:text-foreground'}`}>
                    {label}
                  </button>
                ))}
            </div>
            <div role="tabpanel" aria-label={tab}>
              <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-muted/30 p-3 font-mono text-xs leading-relaxed">
                {tabText(attempt, tab)}
              </pre>
            </div>
            <section aria-label="Token counts" className="grid grid-cols-2 gap-2 rounded-lg border border-border p-3 text-xs sm:grid-cols-4">
              {([
                ['Prompt', attempt.promptTokens],
                ['Thinking', attempt.reasoningTokens],
                ['Output, with thinking', attempt.completionTokens],
                ['Total', attempt.totalTokens],
              ] as const).map(([label, value]) => (
                <div key={label}>
                  <p className="text-muted-foreground">{label}</p>
                  <p className="font-semibold">{count(value)}</p>
                </div>
              ))}
            </section>
            <p className="text-xs text-muted-foreground">
              Model: {attempt.model} · Backend: {attempt.backend}
              {' · '}Thinking: {attempt.thinkingEnabled ? 'on' : 'off'}
              {' · '}Finish: {attempt.finishReason ?? 'not reported'}
            </p>
            {attempt.errorText && (
              <p role="alert" className="whitespace-pre-wrap break-words rounded border border-destructive/40 p-2 text-xs">
                Error: {attempt.errorText}
              </p>
            )}
            <details className="rounded border border-border p-2 text-xs">
              <summary className="cursor-pointer">Request settings and reported usage</summary>
              <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words">
                {JSON.stringify({ requestSettings: attempt.requestSettings, responseUsage: attempt.responseUsage }, null, 2)}
              </pre>
            </details>
          </>
        )}
        {phase === 'ready' && data && (page > 0 || found?.hasMore) && (
          <div className="flex items-center justify-between gap-2 border-t border-border pt-3 text-xs">
            <button type="button" disabled={page === 0} onClick={() => setPage((p) => Math.max(0, p - 1))}
              className="rounded border border-border px-3 py-1.5 disabled:opacity-40">Previous</button>
            <span>Page {page + 1}</span>
            <button type="button" disabled={!found?.hasMore || page >= 999}
              onClick={() => setPage((p) => p + 1)}
              className="rounded border border-border px-3 py-1.5 disabled:opacity-40">Next</button>
          </div>
        )}
        <p className="text-xs text-muted-foreground">
          Prompts can contain confidential terminal output. Only people with access to this recording can see them.
        </p>
      </div>
    </Modal>
  );
}
