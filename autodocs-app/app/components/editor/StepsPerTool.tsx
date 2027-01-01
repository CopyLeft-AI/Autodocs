"use client";

import { useMemo, useState } from 'react';
import type { Annotation } from '@/app/lib/annotations/types';
import { stepsPerTool } from '@/app/lib/editor/graph';
import { formatTime } from '@/app/lib/editor/timeline';
import { buildTree } from '@/app/lib/editor/tree';
import { ErrorCount, MarkBadge } from './MarkBadge';
import { OutcomeBadge, stepBox } from './OutcomeBadge';

/** How many steps the session has with each program. A row opens the list of these steps. */
export function StepsPerTool({ annotations, selectedId, onSelect }: { annotations: Annotation[]; selectedId: string | null; onSelect: (annotation: Annotation) => void }) {
  const tools = useMemo(() => stepsPerTool(buildTree(annotations)), [annotations]);
  const [open, setOpen] = useState<string | null | undefined>(undefined);
  if (tools.every((tool) => tool.program === null)) {
    return <p className="text-sm text-muted-foreground">No program is named on this timeline yet. A new analysis names them, or you: write it in the Annotation tab.</p>;
  }
  const most = Math.max(...tools.map((tool) => tool.steps.length));
  return (
    <div className="space-y-3">
      <ol className="space-y-1">
        {tools.map(({ program, steps, errors }) => {
          const name = program ?? 'Not named';
          const isOpen = open === program;
          const share = (count: number) => `${(count / most) * 100}%`;
          return (
            <li key={program ?? ''}>
              <button type="button" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? undefined : program)} title={`${name}: ${steps.length} steps, ${errors} with an error`}
                className={`grid w-full grid-cols-[8rem_minmax(0,1fr)_8rem] items-center gap-3 rounded px-2 py-1.5 text-left text-sm hover:bg-accent/60 ${isOpen ? 'bg-accent/60' : ''}`}>
                <span className={`truncate ${program ? 'font-mono' : 'text-muted-foreground'}`}>{name}</span>
                <span className="flex h-4 gap-0.5" aria-hidden="true">
                  {steps.length > errors && <span className={`bg-sky-500 ${errors === 0 ? 'rounded-r' : ''}`} style={{ width: share(steps.length - errors) }} />}
                  {errors > 0 && <span className="rounded-r bg-red-500" style={{ width: share(errors) }} />}
                </span>
                <span className="text-xs">{steps.length} step{steps.length === 1 ? '' : 's'} <ErrorCount count={errors} /></span>
              </button>
              {isOpen && (
                <ol className="my-1 ml-4 space-y-1 border-l border-border pl-3">
                  {steps.map((annotation) => (
                    <li key={annotation.id}>
                      <button type="button" onClick={() => onSelect(annotation)} aria-current={annotation.id === selectedId}
                        className={`flex w-full items-baseline gap-2 rounded border px-2 py-1 text-left text-sm hover:bg-accent ${annotation.id === selectedId ? 'border-primary bg-primary/15' : stepBox(annotation) ?? 'border-border'}`}>
                        <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{formatTime(annotation.startMs, true)}</span>
                        <span className="min-w-0 flex-1 truncate">{annotation.text || 'No text yet'}</span>
                        {annotation.outcome && <span className="shrink-0 text-[11px]"><OutcomeBadge outcome={annotation.outcome} /></span>}
                        {annotation.mark && <span className="shrink-0 text-[11px]"><MarkBadge mark={annotation.mark} /></span>}
                      </button>
                    </li>
                  ))}
                </ol>
              )}
            </li>
          );
        })}
      </ol>
      <ul className="flex gap-4 text-xs text-muted-foreground">
        <li className="flex items-center gap-1.5"><span className="h-3 w-4 rounded bg-sky-500" />Steps</li>
        {tools.some((tool) => tool.errors > 0) && <li className="flex items-center gap-1.5"><span className="h-3 w-4 rounded bg-red-500" />Steps with an error</li>}
      </ul>
      <p className="text-xs text-muted-foreground">A command typed at a prompt counts for the shell; what the command then shows counts for the command.</p>
    </div>
  );
}
