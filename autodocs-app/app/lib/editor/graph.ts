/** Where the boxes of the session graphs stand. Pure functions, no drawing. */
import type { Annotation } from '../annotations/types';
import type { CastEvent } from '../cast/parse';
import { countErrors, countLeaves, type TreeNode } from './tree';

/** Steps run to the right, then one row down and back, so that every arrow is short. */
export function snake(index: number, columns: number): { column: number; row: number } {
  const row = Math.floor(index / columns);
  const place = index % columns;
  return { row, column: row % 2 === 0 ? place : columns - 1 - place };
}

export type Actor = 'person' | 'program' | 'unknown';

/** Who acts in an annotation: the person when keys were pressed. Some recordings hold no keys at all. */
export function actorOf(keyTimes: number[], { startMs, endMs }: Pick<Annotation, 'startMs' | 'endMs'>): Actor {
  if (keyTimes.length === 0) return 'unknown';
  return keyTimes.some((time) => time >= startMs && time <= endMs) ? 'person' : 'program';
}

export const keyTimesOf = (events: Pick<CastEvent, 'code' | 'timeMs'>[]): number[] =>
  events.filter((event) => event.code === 'i').map((event) => event.timeMs);

/** The node with this id, and the nodes around it, outermost first; null when there is none. */
export function findNode(nodes: TreeNode[], id: string | null): { node: TreeNode; around: TreeNode[] } | null {
  for (const node of nodes) {
    if (node.annotation.id === id) return { node, around: [] };
    const inside = findNode(node.children, id);
    if (inside) return { node: inside.node, around: [node, ...inside.around] };
  }
  return null;
}

export interface GoalBox {
  annotation: Annotation;
  parentId: string | null;
  column: number;
  /** Rows can be halves: a goal stands in the middle of what lies inside it. */
  row: number;
  steps: number;
  errors: number;
}

/** The branches as boxes, smaller ones to the right of the one they belong to; and how many steps are in none. */
export function goalMap(tree: TreeNode[]): { boxes: GoalBox[]; columns: number; rows: number; loose: number } {
  const boxes: GoalBox[] = [];
  let rows = 0;
  const place = (node: TreeNode, column: number, parentId: string | null): number => {
    const box: GoalBox = { annotation: node.annotation, parentId, column, row: 0, steps: countLeaves(node), errors: countErrors(node) };
    boxes.push(box);
    const inside = node.children.filter((child) => child.children.length > 0).map((child) => place(child, column + 1, node.annotation.id));
    box.row = inside.length > 0 ? (inside[0] + inside.at(-1)!) / 2 : rows++;
    return box.row;
  };
  const branches = tree.filter((node) => node.children.length > 0);
  for (const node of branches) place(node, 0, null);
  return { boxes, rows, columns: Math.max(0, ...boxes.map((box) => box.column + 1)), loose: tree.length - branches.length };
}

export interface ToolSteps {
  /** Null for the steps for which nobody named a program. */
  program: string | null;
  steps: Annotation[];
  errors: number;
}

/** The single steps of a session for each program, the most used first. Branches are left out: their steps are here. */
export function stepsPerTool(tree: TreeNode[]): ToolSteps[] {
  const tools = new Map<string | null, ToolSteps>();
  const visit = (nodes: TreeNode[]) => {
    for (const { annotation, children } of nodes) {
      if (children.length > 0) { visit(children); continue; }
      const tool = tools.get(annotation.program) ?? { program: annotation.program, steps: [], errors: 0 };
      tools.set(annotation.program, tool);
      tool.steps.push(annotation);
      tool.errors += Number(annotation.mark === 'error');
    }
  };
  visit(tree);
  return [...tools.values()].sort((a, b) =>
    Number(a.program === null) - Number(b.program === null) || b.steps.length - a.steps.length || a.program!.localeCompare(b.program!));
}
