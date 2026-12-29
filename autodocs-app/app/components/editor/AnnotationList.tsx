"use client";

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Annotation } from '@/app/lib/annotations/types';
import { formatTime, outlineLevels } from '@/app/lib/editor/timeline';
import { ContextMenu } from './ContextMenu';
import { ProvenanceBadge } from './ProvenanceBadge';

/** The annotations of the active timeline in time order, indented by hierarchy. */
export function AnnotationList({ annotations, selectedId, follow = false, onSelect, onSeekToLastItem }: {
  annotations: Annotation[];
  selectedId: string | null;
  /** New annotations arrive at the end: keep it in sight unless someone scrolled away. */
  follow?: boolean;
  onSelect: (annotation: Annotation) => void;
  onSeekToLastItem: (annotation: Annotation) => void;
}) {
  const ordered = [...annotations].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const levels = outlineLevels(ordered);
  const selected = useRef<HTMLButtonElement>(null);
  useEffect(() => { selected.current?.scrollIntoView({ block: 'nearest' }); }, [selectedId]);

  const [menu, setMenu] = useState<{ annotation: Annotation; x: number; y: number } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);

  const isEmpty = ordered.length === 0;
  const end = useRef<HTMLLIElement>(null);
  const atEnd = useRef(true);
  useEffect(() => {
    if (!end.current) return;
    const observer = new IntersectionObserver(([entry]) => { atEnd.current = entry.isIntersecting; }, { rootMargin: '0px 0px 120px 0px' });
    observer.observe(end.current);
    return () => observer.disconnect();
  }, [isEmpty]);
  useEffect(() => {
    if (follow && !selectedId && atEnd.current) end.current?.scrollIntoView({ block: 'nearest' });
  }, [follow, selectedId, ordered.length]);

  if (isEmpty) return <p className="text-sm text-muted-foreground">This timeline has no annotations yet.</p>;

  return (
    <>
      <ol className="space-y-1">
        {ordered.map((annotation, index) => (
          <li key={annotation.id} style={{ marginLeft: Math.min(levels[index], 8) * 14 }}>
            <button ref={annotation.id === selectedId ? selected : undefined} type="button" onClick={() => onSelect(annotation)} aria-current={annotation.id === selectedId}
              onContextMenu={(event) => { event.preventDefault(); setMenu({ annotation, x: event.clientX, y: event.clientY }); }}
              className={`block w-full space-y-1 rounded-lg border p-2 text-left ${annotation.id === selectedId ? 'border-primary bg-primary/15' : 'border-border hover:bg-accent'} ${annotation.id === menu?.annotation.id ? 'ring-1 ring-primary' : ''}`}>
              <span className="block font-mono text-[11px] text-muted-foreground">{formatTime(annotation.startMs, true)} to {formatTime(annotation.endMs, true)}</span>
              <span className="block text-sm break-words">{annotation.text || <em className="text-muted-foreground">No text yet</em>}</span>
              <ProvenanceBadge annotation={annotation} />
            </button>
          </li>
        ))}
        <li ref={end} aria-hidden="true" className="h-px" />
      </ol>
      {menu && <ContextMenu x={menu.x} y={menu.y} label="Seek to last item in event" onChoose={() => onSeekToLastItem(menu.annotation)} onClose={closeMenu} />}
    </>
  );
}
