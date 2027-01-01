"use client";

import { IconChevronDown, IconChevronRight } from '@tabler/icons-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Annotation } from '@/app/lib/annotations/types';
import { formatTime } from '@/app/lib/editor/timeline';
import { buildTree, countErrors, countLeaves, pathTo, type TreeNode } from '@/app/lib/editor/tree';
import { ContextMenu } from './ContextMenu';
import { ErrorCount, MarkBadge } from './MarkBadge';
import { OutcomeBadge, stepBox } from './OutcomeBadge';
import { ProvenanceBadge } from './ProvenanceBadge';

const idsWithChildren = (nodes: TreeNode[]): string[] =>
  nodes.flatMap((node) => (node.children.length > 0 ? [node.annotation.id, ...idsWithChildren(node.children)] : []));

/** The annotations of the active timeline as a tree: each branch above what lies inside it. */
export function AnnotationTree({ annotations, selectedId, follow = false, onSelect, onSeekToStart }: {
  annotations: Annotation[];
  selectedId: string | null;
  /** New annotations arrive at the end: keep it in sight unless someone scrolled away. */
  follow?: boolean;
  onSelect: (annotation: Annotation) => void;
  onSeekToStart: (annotation: Annotation) => void;
}) {
  const tree = useMemo(() => buildTree(annotations), [annotations]);
  const parents = useMemo(() => idsWithChildren(tree), [tree]);
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());

  // Whatever gets selected must be visible, so the branches around it open.
  const [shownId, setShownId] = useState<string | null>(null);
  if (selectedId !== shownId) {
    setShownId(selectedId);
    const around = pathTo(tree, selectedId).map((annotation) => annotation.id);
    if (around.some((id) => closed.has(id))) setClosed(new Set([...closed].filter((id) => !around.includes(id))));
  }

  const selected = useRef<HTMLButtonElement>(null);
  useEffect(() => { selected.current?.scrollIntoView({ block: 'nearest' }); }, [selectedId]);

  const [menu, setMenu] = useState<{ annotation: Annotation; x: number; y: number } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);

  const isEmpty = annotations.length === 0;
  const end = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  useEffect(() => {
    if (!end.current) return;
    const observer = new IntersectionObserver(([entry]) => { atEnd.current = entry.isIntersecting; }, { rootMargin: '0px 0px 120px 0px' });
    observer.observe(end.current);
    return () => observer.disconnect();
  }, [isEmpty]);
  useEffect(() => {
    if (follow && !selectedId && atEnd.current) end.current?.scrollIntoView({ block: 'nearest' });
  }, [follow, selectedId, annotations.length]);

  if (isEmpty) return <p className="text-sm text-muted-foreground">This timeline has no annotations yet.</p>;

  const toggle = (id: string) => setClosed((current) => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  const row = (node: TreeNode) => {
    const { annotation, children } = node;
    const isSelected = annotation.id === selectedId;
    const isOpen = !closed.has(annotation.id);
    const name = annotation.text || 'No text yet';
    return (
      <li key={annotation.id} className="space-y-1">
        <div className="flex items-start gap-0.5">
          {children.length > 0 ? (
            <button type="button" onClick={() => toggle(annotation.id)} aria-expanded={isOpen} aria-label={`${isOpen ? 'Close' : 'Open'} "${name}"`}
              className="mt-1 shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground">
              {isOpen ? <IconChevronDown size={16} /> : <IconChevronRight size={16} />}
            </button>
          ) : <span aria-hidden="true" className="w-5 shrink-0" />}
          <button ref={isSelected ? selected : undefined} type="button" data-annotation={annotation.id} onClick={() => onSelect(annotation)} aria-current={isSelected}
            onContextMenu={(event) => { event.preventDefault(); setMenu({ annotation, x: event.clientX, y: event.clientY }); }}
            className={`block min-w-0 flex-1 space-y-0.5 rounded-lg border px-2 py-1 text-left ${isSelected ? 'border-primary bg-primary/15' : `${stepBox(annotation) ?? 'border-border'} hover:bg-accent`} ${annotation.id === menu?.annotation.id ? 'ring-1 ring-primary' : ''}`}>
            <span className={`block text-sm break-words ${children.length > 0 ? 'font-semibold' : ''}`}>{annotation.text || <em className="text-muted-foreground">No text yet</em>}</span>
            <span className="flex flex-wrap items-center gap-x-2 font-mono text-[11px] text-muted-foreground">
              {formatTime(annotation.startMs, true)} to {formatTime(annotation.endMs, true)}
              {annotation.program && children.length === 0 && <span className="font-semibold text-foreground">{annotation.program}</span>}
              {annotation.outcome && <OutcomeBadge outcome={annotation.outcome} />}
              {annotation.mark && <MarkBadge mark={annotation.mark} />}
              {children.length > 0 && !isOpen && <span>{countLeaves(node)} inside</span>}
              {children.length > 0 && <ErrorCount count={countErrors(node)} />}
              <ProvenanceBadge annotation={annotation} />
            </span>
          </button>
        </div>
        {children.length > 0 && isOpen && <ol className="ml-2.5 space-y-1 border-l border-border pl-1.5">{children.map(row)}</ol>}
      </li>
    );
  };

  return (
    <>
      {parents.length > 0 && (
        <div className="mb-2 flex gap-3 text-xs">
          <button type="button" onClick={() => setClosed(new Set())} className="text-primary hover:underline">Open all</button>
          <button type="button" onClick={() => setClosed(new Set(parents))} className="text-primary hover:underline">Close all</button>
        </div>
      )}
      <ol className="space-y-1">{tree.map(row)}</ol>
      <div ref={end} aria-hidden="true" className="h-px" />
      {menu && <ContextMenu x={menu.x} y={menu.y} label="Seek to start of event (a)" onChoose={() => onSeekToStart(menu.annotation)} onClose={closeMenu} />}
    </>
  );
}
