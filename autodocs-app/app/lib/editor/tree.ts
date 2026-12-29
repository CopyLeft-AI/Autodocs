/** The hierarchy of a timeline: which annotation lies inside which. */
import type { Annotation } from '../annotations/types';

export interface TreeNode {
  annotation: Annotation;
  children: TreeNode[];
}

type Placed = Pick<Annotation, 'startMs' | 'endMs' | 'origin' | 'depth'>;

/** A model's annotation for several others; the events themselves always have a depth. */
export const isBranch = ({ origin, depth }: Pick<Annotation, 'origin' | 'depth'>): boolean => origin === 'ai' && depth === null;

/** A model's single event never holds others, even when two begin in the same millisecond. */
const canHold = (annotation: Placed): boolean => annotation.origin !== 'ai' || isBranch(annotation);

const length = ({ startMs, endMs }: Placed): number => endMs - startMs;

const holds = (outer: Placed, inner: Placed): boolean =>
  canHold(outer) && outer.startMs <= inner.startMs && inner.endMs <= outer.endMs
  && (length(outer) > length(inner) || (isBranch(outer) && !canHold(inner)));

/** Time order, and what holds others before what lies inside. */
export function compareInTree(a: Placed, b: Placed): number {
  if (a.startMs !== b.startMs) return a.startMs - b.startMs;
  if (canHold(a) !== canHold(b)) return canHold(a) ? -1 : 1;
  return canHold(a) ? b.endMs - a.endMs : a.endMs - b.endMs;
}

/**
 * Older analyses have no annotation for a whole task, only marks:
 * -1 opens a level below itself, n > 0 closes n levels after itself.
 */
function nestByMarks(nodes: TreeNode[]): TreeNode[] {
  const top: TreeNode[] = [];
  const open = [top];
  for (const node of nodes) {
    const { depth } = node.annotation;
    open.at(-1)!.push(node);
    if (depth === -1) open.push(node.children);
    else if (depth !== null && depth > 0) open.length = Math.max(1, open.length - depth);
  }
  return top;
}

/** An annotation belongs to the shortest one that covers its whole time. */
export function buildTree(annotations: Annotation[]): TreeNode[] {
  const top: TreeNode[] = [];
  const open: TreeNode[] = [];
  const all: TreeNode[] = [];
  for (const annotation of [...annotations].sort(compareInTree)) {
    const node: TreeNode = { annotation, children: [] };
    while (open.length > 0 && !holds(open.at(-1)!.annotation, annotation)) open.pop();
    (open.at(-1)?.children ?? top).push(node);
    open.push(node);
    all.push(node);
  }
  if (annotations.some(isBranch)) return top;
  for (const node of all) node.children = nestByMarks(node.children);
  return nestByMarks(top);
}

/** The annotations around one, from the outermost to the closest; empty when it is not in the tree. */
export function pathTo(nodes: TreeNode[], id: string | null): Annotation[] {
  for (const { annotation, children } of nodes) {
    if (children.some((child) => child.annotation.id === id)) return [annotation];
    const inside = pathTo(children, id);
    if (inside.length > 0) return [annotation, ...inside];
  }
  return [];
}

/** How many errors of the person lie inside. */
export const countErrors = (node: TreeNode): number =>
  node.children.reduce((sum, child) => sum + Number(child.annotation.mark === 'error') + countErrors(child), 0);

/** How many single annotations lie inside. */
export const countLeaves = (node: TreeNode): number =>
  node.children.reduce((sum, child) => sum + (child.children.length > 0 ? countLeaves(child) : 1), 0);
