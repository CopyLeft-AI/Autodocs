import type {Note} from './records'
interface CastEvent {code:string; timeMs:number}
interface Annotation extends Note {startMs:number;endMs:number;mark:string;program:string|null}
export interface TreeNode {annotation:Annotation;children:TreeNode[]}

/** Adapt explicit editor parent links without grouping unrelated timelines by overlap. */
export function tree(notes:Note[]):TreeNode[]{
 const nodes=new Map<string,TreeNode>()
 for(const n of [...notes].sort((a,b)=>a.start-b.start||a.depth-b.depth)){
    if(n.status==='rejected')continue
    nodes.set(n.id,{annotation:{...n,startMs:n.start*1000,endMs:n.end*1000,program:n.tool||null,
        mark:n.kind==='mistake'?'error':n.kind==='fix'?'repair':''},children:[]})
 }
 const roots:TreeNode[]=[]
 for(const n of nodes.values()){
    const parent=nodes.get(n.annotation.parent)
    if(parent&&parent.annotation.depth<n.annotation.depth)parent.children.push(n)
    else roots.push(n)
 }
 return roots
}
/** How many errors of the person lie inside. */
export const countErrors = (node: TreeNode): number =>
  node.children.reduce((sum, child) => sum + Number(child.annotation.mark === 'error') + countErrors(child), 0);

/** How many single annotations lie inside. */
export const countLeaves = (node: TreeNode): number =>
  node.children.reduce((sum, child) => sum + (child.children.length > 0 ? countLeaves(child) : 1), 0);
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
  /** How many smaller goals lie directly inside, and whether they are shown. */
  inside: number;
  isOpen: boolean;
}

/** Whether the person only typed here: an input with corrections is a branch, but no goal. */
const isOnlyInput = (node: TreeNode, keyTimes: number[]): boolean =>
  node.children.length > 0 ? node.children.every((child) => isOnlyInput(child, keyTimes)) : actorOf(keyTimes, node.annotation) === 'person';

/**
 * The branches as boxes, smaller ones to the right of the one they belong to; and how many steps are in none.
 * `isOpen` says whether the smaller goals inside a goal are shown.
 */
export function goalMap(tree: TreeNode[], keyTimes: number[] = [], isOpen: (id: string) => boolean = () => true) {
  const goalsIn = (nodes: TreeNode[]) => nodes.filter((node) => node.children.length > 0 && !isOnlyInput(node, keyTimes));
  const boxes: GoalBox[] = [];
  let rows = 0;
  const place = (node: TreeNode, column: number, parentId: string | null): number => {
    const inside = goalsIn(node.children);
    const { annotation } = node;
    const box: GoalBox = {
      annotation, parentId, column, row: 0, steps: countLeaves(node), errors: countErrors(node),
      inside: inside.length, isOpen: inside.length > 0 && isOpen(annotation.id),
    };
    boxes.push(box);
    const placed = box.isOpen ? inside.map((child) => place(child, column + 1, annotation.id)) : [];
    box.row = placed.length > 0 ? (placed[0] + placed.at(-1)!) / 2 : rows++;
    return box.row;
  };
  for (const node of goalsIn(tree)) place(node, 0, null);
  return {
    boxes, rows,
    columns: Math.max(0, ...boxes.map((box) => box.column + 1)),
    loose: tree.filter((node) => node.children.length === 0).length,
  };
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
