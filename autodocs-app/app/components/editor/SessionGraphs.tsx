"use client";

import { IconChevronLeft, IconChevronRight } from '@tabler/icons-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Annotation } from '@/app/lib/annotations/types';
import { actorOf, findNode, goalMap, keyTimesOf, snake } from '@/app/lib/editor/graph';
import { findPauses, formatPause, formatTime, pausedTime } from '@/app/lib/editor/timeline';
import { buildTree, countErrors, countLeaves } from '@/app/lib/editor/tree';
import type { CastEvent } from '@/app/lib/cast/parse';
import { ErrorCount, MARK_STYLES, MarkBadge } from './MarkBadge';
import { OUTCOME_STYLES, OutcomeBadge, stepBox } from './OutcomeBadge';

const KINDS = {
  person: { label: 'Person', className: 'border-sky-400/60 bg-sky-500/15' },
  program: { label: 'Program', className: 'border-border bg-secondary' },
  unknown: { label: 'Step', className: 'border-border bg-secondary' },
  branch: { label: 'Branch', className: 'border-violet-400/70 bg-violet-500/20' },
  error: { label: MARK_STYLES.error.label, className: MARK_STYLES.error.box },
  repair: { label: MARK_STYLES.repair.label, className: MARK_STYLES.repair.box },
  success: { label: OUTCOME_STYLES.success.label, className: OUTCOME_STYLES.success.box },
  failure: { label: OUTCOME_STYLES.failure.label, className: OUTCOME_STYLES.failure.box },
  unclear: { label: OUTCOME_STYLES.unclear.label, className: OUTCOME_STYLES.unclear.box },
};

const NODE = { width: 184, height: 76, gapX: 36, gapY: 34 };
const BOX = { width: 280, height: 64, gapX: 36, gapY: 12 };
// More boxes than this are no overview: then only the main goals are open at first.
const CALM = 12;

interface GraphProps {
  annotations: Annotation[];
  selectedId: string | null;
  onSelect: (annotation: Annotation) => void;
}

const steps = (count: number) => `${count} step${count === 1 ? '' : 's'}`;

/** What happened after what: the steps of the session, or of one branch, joined by arrows. */
export function EventGraph({ annotations, events, selectedId, onSelect }: GraphProps & { events: CastEvent[] }) {
  const tree = useMemo(() => buildTree(annotations), [annotations]);
  const keyTimes = useMemo(() => keyTimesOf(events), [events]);
  const [openId, setOpenId] = useState<string | null>(null);
  const open = findNode(tree, openId);
  const nodes = open ? open.node.children : tree;

  const area = useRef<HTMLDivElement>(null);
  const [columns, setColumns] = useState(4);
  useEffect(() => {
    if (!area.current) return;
    const observer = new ResizeObserver(([entry]) => {
      setColumns(Math.max(1, Math.floor((entry.contentRect.width + NODE.gapX) / (NODE.width + NODE.gapX))));
    });
    observer.observe(area.current);
    return () => observer.disconnect();
  }, []);

  const at = (index: number) => {
    const { row, column } = snake(index, columns);
    return { row, x: column * (NODE.width + NODE.gapX), y: row * (NODE.height + NODE.gapY) };
  };
  const arrow = (index: number) => {
    const from = at(index);
    const to = at(index + 1);
    if (from.row !== to.row) return `M${from.x + NODE.width / 2} ${from.y + NODE.height} V${to.y - 3}`;
    const [begin, end] = to.x > from.x ? [from.x + NODE.width, to.x - 3] : [from.x, to.x + NODE.width + 3];
    return `M${begin} ${from.y + NODE.height / 2} H${end}`;
  };
  const width = Math.max(1, Math.min(columns, nodes.length)) * (NODE.width + NODE.gapX) - NODE.gapX;
  const height = Math.ceil(nodes.length / columns) * (NODE.height + NODE.gapY) - NODE.gapY;
  const path = open ? [...open.around, open.node] : [];

  return (
    <div className="space-y-3">
      <nav aria-label="Level of the graph" className="flex flex-wrap items-center gap-1 text-sm">
        <button type="button" onClick={() => setOpenId(null)} disabled={!open} className="text-primary enabled:hover:underline disabled:text-foreground">Whole session</button>
        {path.map(({ annotation }) => (
          <span key={annotation.id} className="flex min-w-0 items-center gap-1">
            <IconChevronRight size={14} className="shrink-0 text-muted-foreground" />
            <button type="button" onClick={() => setOpenId(annotation.id)} disabled={annotation.id === openId} className="max-w-72 truncate text-primary enabled:hover:underline disabled:text-foreground">{annotation.text || 'No text yet'}</button>
          </span>
        ))}
        <span className="ml-auto text-xs text-muted-foreground">{steps(nodes.length)} here</span>
      </nav>
      <div ref={area}>
        <div className="relative" style={{ width, height }}>
          <svg width={width} height={height} className="absolute inset-0 text-muted-foreground" aria-hidden="true">
            <defs>
              <marker id="step-arrow" markerWidth="8" markerHeight="8" refX="6" refY="4" orient="auto"><path d="M0 0 L8 4 L0 8 Z" fill="currentColor" /></marker>
            </defs>
            {nodes.slice(1).map((node, index) => <path key={node.annotation.id} d={arrow(index)} fill="none" stroke="currentColor" strokeWidth="1.5" markerEnd="url(#step-arrow)" />)}
          </svg>
          <ol>
            {nodes.map((node, index) => {
              const { annotation, children } = node;
              const kind = KINDS[children.length > 0 ? 'branch' : actorOf(keyTimes, annotation)];
              const { x, y } = at(index);
              const isSelected = annotation.id === selectedId;
              return (
                <li key={annotation.id} className={`absolute flex flex-col overflow-hidden rounded-lg border ${stepBox(annotation) ?? kind.className} ${isSelected ? 'ring-2 ring-primary' : ''}`} style={{ left: x, top: y, width: NODE.width, height: NODE.height }}>
                  <button type="button" onClick={() => onSelect(annotation)} aria-current={isSelected} title={annotation.text} className="min-h-0 flex-1 px-2 pt-1 text-left hover:bg-accent/60">
                    <span className="block truncate text-[11px] text-muted-foreground">{annotation.outcome && <><OutcomeBadge outcome={annotation.outcome} /> </>}{annotation.mark ? <MarkBadge mark={annotation.mark} /> : kind.label}{annotation.program && children.length === 0 && <> <span className="font-semibold text-foreground">{annotation.program}</span></>}, {formatTime(annotation.startMs, true)}</span>
                    <span className={`text-xs leading-snug ${children.length > 0 ? 'line-clamp-1' : 'line-clamp-3'}`}>{annotation.text || 'No text yet'}</span>
                  </button>
                  {children.length > 0 && (
                    <button type="button" onClick={() => setOpenId(annotation.id)} aria-label={`Open "${annotation.text || 'No text yet'}"`} className="flex items-center justify-between border-t border-inherit px-2 py-0.5 text-[11px] hover:bg-accent/60">
                      <span>{steps(countLeaves(node))} inside</span> <ErrorCount count={countErrors(node)} /> <IconChevronRight size={13} />
                    </button>
                  )}
                </li>
              );
            })}
          </ol>
        </div>
      </div>
      <Legend kinds={[...(keyTimes.length > 0 ? ['person', 'program'] as const : ['unknown'] as const), 'branch', ...(annotations.some(({ mark }) => mark) ? ['error', 'repair'] as const : []), ...(annotations.some(({ outcome }) => outcome === 'failure') ? ['failure'] as const : [])]} />
    </div>
  );
}

function Legend({ kinds }: { kinds: (keyof typeof KINDS)[] }) {
  return (
    <ul className="flex gap-4 text-xs text-muted-foreground">
      {kinds.map((kind) => <li key={kind} className="flex items-center gap-1.5"><span className={`h-3 w-4 rounded border ${KINDS[kind].className}`} />{KINDS[kind].label}</li>)}
    </ul>
  );
}

/** The branches as a map: what was the goal, and which smaller goals were part of it. */
export function GoalMap({ annotations, events, selectedId, onSelect }: GraphProps & { events: CastEvent[] }) {
  const tree = useMemo(() => buildTree(annotations), [annotations]);
  const keyTimes = useMemo(() => keyTimesOf(events), [events]);
  const pauses = useMemo(() => findPauses(events, events.at(-1)?.timeMs ?? 0), [events]);
  const timeText = ({ startMs, endMs }: Annotation) => {
    const paused = pausedTime(pauses, startMs, endMs);
    return formatTime(endMs - startMs - paused, true) + (paused > 0 ? ` and ${formatPause(paused)} pause` : '');
  };
  const all = useMemo(() => goalMap(tree, keyTimes), [tree, keyTimes]);
  // What the reader opened or closed; everything else follows the number of boxes.
  const [chosen, setChosen] = useState<ReadonlyMap<string, boolean>>(new Map());
  const openAtFirst = all.boxes.length <= CALM;
  const { boxes, columns, rows, loose } = useMemo(
    () => goalMap(tree, keyTimes, (id) => chosen.get(id) ?? openAtFirst), [tree, keyTimes, chosen, openAtFirst]);
  const holders = all.boxes.filter((box) => box.inside > 0);
  if (boxes.length === 0) {
    return <p className="text-sm text-muted-foreground">This timeline has no branches yet. A new analysis makes them, or you: set A and E around several annotations, then press C.</p>;
  }
  const left = (column: number) => column * (BOX.width + BOX.gapX);
  const top = (row: number) => row * (BOX.height + BOX.gapY);
  const width = left(columns) - BOX.gapX;
  const height = top(rows) - BOX.gapY;
  const byId = new Map(boxes.map((box) => [box.annotation.id, box]));
  return (
    <div className="space-y-3">
      {holders.length > 0 && (
        <div className="flex items-center gap-3 text-xs">
          <span className="text-muted-foreground">{boxes.length} of {all.boxes.length} goals shown</span>
          {[['Open all', true], ['Only main goals', false]].map(([label, open]) => (
            <button key={String(label)} type="button" onClick={() => setChosen(new Map(holders.map((box) => [box.annotation.id, Boolean(open)])))} className="text-primary hover:underline">{label}</button>
          ))}
        </div>
      )}
      <div className="relative" style={{ width, height }}>
        <svg width={width} height={height} className="absolute inset-0 text-muted-foreground" aria-hidden="true">
          {boxes.map((box) => {
            const parent = box.parentId && byId.get(box.parentId);
            if (!parent) return null;
            const [x1, y1] = [left(parent.column) + BOX.width, top(parent.row) + BOX.height / 2];
            const [x2, y2] = [left(box.column), top(box.row) + BOX.height / 2];
            const middle = (x1 + x2) / 2;
            return <path key={box.annotation.id} d={`M${x1} ${y1} C${middle} ${y1} ${middle} ${y2} ${x2} ${y2}`} fill="none" stroke="currentColor" strokeWidth="1.5" />;
          })}
        </svg>
        <ol>
          {boxes.map(({ annotation, column, row, steps: count, errors, inside, isOpen }) => {
            const isSelected = annotation.id === selectedId;
            const name = annotation.text || 'No text yet';
            const toggleLabel = isOpen ? `Close "${name}"` : `Show ${inside} smaller ${inside === 1 ? 'goal' : 'goals'} in "${name}"`;
            return (
              <li key={annotation.id} className={`absolute flex overflow-hidden rounded-lg border ${annotation.outcome ? OUTCOME_STYLES[annotation.outcome].box : KINDS.branch.className} ${isSelected ? 'ring-2 ring-primary' : ''}`} style={{ left: left(column), top: top(row), width: BOX.width, height: BOX.height }}>
                <button type="button" onClick={() => onSelect(annotation)} aria-current={isSelected} title={annotation.text} className="flex min-w-0 flex-1 flex-col justify-center px-2.5 text-left hover:bg-accent/60">
                  <span className="line-clamp-2 text-sm font-medium leading-tight">{name}</span>
                  <span className="block truncate text-[11px] text-muted-foreground">{annotation.outcome && <><OutcomeBadge outcome={annotation.outcome} /> </>}{steps(count)}, {timeText(annotation)} <ErrorCount count={errors} /></span>
                </button>
                {inside > 0 && (
                  <button type="button" onClick={() => setChosen(new Map(chosen).set(annotation.id, !isOpen))} aria-expanded={isOpen} aria-label={toggleLabel} title={toggleLabel} className="flex w-9 shrink-0 items-center justify-center border-l border-inherit text-xs hover:bg-accent/60">
                    {isOpen ? <IconChevronLeft size={15} /> : <>{inside}<IconChevronRight size={15} /></>}
                  </button>
                )}
              </li>
            );
          })}
        </ol>
      </div>
      <Legend kinds={[...new Set(boxes.map(({ annotation }) => annotation.outcome ?? 'branch' as const))]} />
      {loose > 0 && <p className="text-xs text-muted-foreground">{steps(loose)} outside every goal, for example waiting for the next command.</p>}
    </div>
  );
}
