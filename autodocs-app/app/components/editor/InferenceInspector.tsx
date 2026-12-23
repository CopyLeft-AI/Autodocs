"use client";

import { useEffect, useState } from 'react';
import { Modal } from '@/app/components/Modal';
import {
  fetchAnnotationInferencePage,
  InspectorFetchError,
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
  return value === null ? '—' : value.toLocaleString('de-DE');
}

function tabText(attempt: InspectorAttempt, tab: Tab): string {
  if (tab === 'prompt') return attempt.promptText;
  if (tab === 'answer') return attempt.answerText ?? 'Keine Modellantwort aufgezeichnet.';
  if (attempt.reasoningText !== null) return attempt.reasoningText;
  return attempt.thinkingEnabled
    ? 'Keine Thinking-Ausgabe verfügbar. Der Modellserver hat keine Reasoning-Daten geliefert.'
    : 'Thinking war für diesen Modellaufruf deaktiviert.';
}

export function InferenceInspector({ sessionId, annotationId, annotationText, onClose }: Props) {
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
    void fetchAnnotationInferencePage(sessionId, annotationId, page, controller.signal)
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
  }, [sessionId, annotationId, page, reload]);

  const attempts = data?.model1.attempts ?? [];
  const attempt = attempts.find((item) => item.id === selectedId) ?? attempts[0] ?? null;

  return (
    <Modal title="Inference Inspector" onClose={onClose} size="wide">
      <div className="w-full max-w-[min(92vw,58rem)] space-y-4 text-sm">
        <section className="rounded-lg border border-border bg-muted/30 p-3">
          <p className="text-xs font-medium text-muted-foreground">Ausgewählte AI-Annotation</p>
          <p className="mt-1 break-words">{annotationText || 'Ohne Annotations-Text'}</p>
          {data?.aiEventIndex !== null && data?.aiEventIndex !== undefined && (
            <p className="mt-1 font-mono text-xs text-muted-foreground">Event-Index: {data.aiEventIndex}</p>
          )}
        </section>

        {phase === 'loading' && <p role="status" className="text-muted-foreground">Modellaufrufe werden geladen …</p>}
        {phase === 'access' && (
          <p role="alert" className="rounded border border-border p-3">
            Diese Annotation ist nicht verfügbar oder du hast keine Berechtigung, ihre Inference-Daten zu sehen.
          </p>
        )}
        {phase === 'error' && (
          <div role="alert" className="space-y-2 rounded border border-destructive/40 p-3">
            <p>Die Inference-Daten konnten nicht geladen werden.</p>
            <button type="button" className="rounded border border-border px-3 py-1.5 hover:bg-accent"
              onClick={() => setReload((n) => n + 1)}>Erneut versuchen</button>
          </div>
        )}
        {phase === 'ready' && attempts.length === 0 && (
          <p role="status" className="rounded border border-border p-3 text-muted-foreground">
            Für diese Annotation sind noch keine Model-1-Aufrufe gespeichert. Das ist bei älteren Analysen
            oder noch nicht übertragenen Traces möglich.
          </p>
        )}

        {phase === 'ready' && attempt && data && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <label htmlFor="inspector-attempt" className="font-medium">Modellversuch</label>
              <select id="inspector-attempt" className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1.5"
                value={attempt.id} onChange={(event) => { setSelectedId(event.target.value); setTab('prompt'); }}>
                {attempts.map((item) => (
                  <option key={item.id} value={item.id}>
                    {`Versuch ${item.attemptNo} · ${item.status} · ${item.requestGroupId.slice(0, 8)}`}
                  </option>
                ))}
              </select>
              <span className="rounded border border-border px-2 py-1 text-xs">{attempt.status}</span>
            </div>
            <div role="tablist" aria-label="Modellantwortdetails" className="flex gap-2 border-b border-border">
              {([['prompt', 'Prompt'], ['thinking', 'Thinking'], ['answer', 'Antwort']] as const)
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
            <section aria-label="Tokenzahlen" className="grid grid-cols-2 gap-2 rounded-lg border border-border p-3 text-xs sm:grid-cols-4">
              {([
                ['Prompt', attempt.promptTokens],
                ['Thinking', attempt.reasoningTokens],
                ['Antwort', attempt.completionTokens],
                ['Gesamt', attempt.totalTokens],
              ] as const).map(([label, value]) => (
                <div key={label}>
                  <p className="text-muted-foreground">{label}</p>
                  <p className="font-semibold">{count(value)}</p>
                </div>
              ))}
            </section>
            <p className="text-xs text-muted-foreground">
              Modell: {attempt.model} · Backend: {attempt.backend}
              {' · '}Thinking: {attempt.thinkingEnabled ? 'aktiviert' : 'deaktiviert'}
              {' · '}Finish: {attempt.finishReason ?? 'nicht gemeldet'}
            </p>
            {attempt.errorText && (
              <p role="alert" className="whitespace-pre-wrap break-words rounded border border-destructive/40 p-2 text-xs">
                Fehler: {attempt.errorText}
              </p>
            )}
            <details className="rounded border border-border p-2 text-xs">
              <summary className="cursor-pointer">Request-Einstellungen und Provider-Nutzung</summary>
              <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words">
                {JSON.stringify({ requestSettings: attempt.requestSettings, responseUsage: attempt.responseUsage }, null, 2)}
              </pre>
            </details>
          </>
        )}
        {phase === 'ready' && data && (page > 0 || data.model1.hasMore) && (
          <div className="flex items-center justify-between gap-2 border-t border-border pt-3 text-xs">
            <button type="button" disabled={page === 0} onClick={() => setPage((p) => Math.max(0, p - 1))}
              className="rounded border border-border px-3 py-1.5 disabled:opacity-40">Vorherige Versuche</button>
            <span>Seite {page + 1}</span>
            <button type="button" disabled={!data.model1.hasMore || page >= 999}
              onClick={() => setPage((p) => p + 1)}
              className="rounded border border-border px-3 py-1.5 disabled:opacity-40">Weitere Versuche</button>
          </div>
        )}
        <p className="text-xs text-muted-foreground">
          Original-Prompts können vertrauliche Terminal-Ausgaben enthalten. Nur für berechtigte Nutzer sichtbar.
        </p>
      </div>
    </Modal>
  );
}
