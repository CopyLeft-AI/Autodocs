// External
import { describe, expect, test } from 'bun:test';

// Ours
import { readResultBranches, readResultEventsWithIndexes } from '../app/lib/annotations/analysis';
import { timeAnalysisEvents, timeBranches } from '../app/lib/annotations/legacy';
import type { Annotation, AnnotationOrigin } from '../app/lib/annotations/types';
import { liveTimelines, savedCounterpart } from '../app/lib/editor/live';
import { stackLanes } from '../app/lib/editor/timeline';
import { buildTree, countLeaves, pathTo, type TreeNode } from '../app/lib/editor/tree';

const note = (id: string, startMs: number, endMs: number, depth: number | null = 0, origin: AnnotationOrigin = 'ai') =>
  ({ id, layerId: 'l', text: id, startMs, endMs, depth, origin }) as Annotation;
type Shape = string | [string, ...Shape[]];
const shape = (nodes: TreeNode[]): Shape[] => nodes.map(({ annotation, children }) => (children.length > 0 ? [annotation.id, ...shape(children)] : annotation.id));

describe('the tree of a timeline', () => {
  const leaves = [note('wait', 0, 9), note('ip an', 10, 19), note('back', 20, 29), note('ddr', 30, 39), note('shows', 40, 59), note('wait2', 60, 99)];
  const branches = [note('ip addr', 10, 39, null), note('check', 10, 59, null)];

  test('puts leaves into branches, and branches into bigger ones', () => {
    const tree = buildTree([...leaves, ...branches].reverse());
    expect(shape(tree)).toEqual(['wait', ['check', ['ip addr', 'ip an', 'back', 'ddr'], 'shows'], 'wait2']);
    expect(pathTo(tree, 'back').map((entry) => entry.id)).toEqual(['check', 'ip addr']);
    expect([pathTo(tree, 'wait'), pathTo(tree, 'nobody'), pathTo(tree, null)]).toEqual([[], [], []]);
    expect(countLeaves(tree[1])).toBe(4);
    expect(stackLanes([...leaves, ...branches]).lanes.get('check')).toBe(0);
  });

  test('survives an edit: a deleted branch frees its leaves, a person can make a branch', () => {
    expect(shape(buildTree([...leaves, branches[0]]))).toEqual(['wait', ['ip addr', 'ip an', 'back', 'ddr'], 'shows', 'wait2']);
    expect(shape(buildTree([...leaves, note('mine', 40, 99, 0, 'human')])).slice(-1)).toEqual([['mine', 'shows', 'wait2']]);
    expect(shape(buildTree([note('a', 0, 10, 0, 'human'), note('b', 5, 15, 0, 'human')]))).toEqual(['a', 'b']);
  });

  test('two events in the same millisecond do not hold each other', () => {
    expect(shape(buildTree([note('second', 5, 20), note('first', 5, 5)]))).toEqual(['first', 'second']);
    expect(shape(buildTree([note('second', 5, 20), note('first', 5, 5), note('both', 5, 20, null)]))).toEqual([['both', 'first', 'second']]);
  });

  test('older analyses keep the levels of their marks', () => {
    const old = [-1, -1, 2, 0, 5, 0].map((depth, index) => note(`${index}`, index * 10, index * 10 + 9, depth));
    expect(shape(buildTree(old))).toEqual([['0', ['1', '2']], '3', '4', '5']);
  });
});

describe('branches in a result', () => {
  const event = (idx: number) => JSON.stringify({ idx, summary: `e${idx}`, depth: 0, xml: `<event><system_output timestamp="${idx + 1}">x</system_output></event>` });
  const branch = (idx: number, first: number, last: number) => JSON.stringify({ idx, branch: [first, last], summary: `b${first}-${last}` });
  // Event 2 got no text.
  const lines = [event(0), event(1), event(3), event(4), branch(5, 1, 3), branch(6, 0, 3), branch(6, 2, 3)];

  test('get the times of their events, and are no events themselves', () => {
    const { events, eventIndexes } = readResultEventsWithIndexes(lines);
    expect(eventIndexes).toEqual([0, 1, 3, 4]);
    const timed = timeBranches(readResultBranches(lines), timeAnalysisEvents(events, 9000), eventIndexes);
    expect(timed.map((entry) => [entry.text, entry.startMs, entry.endMs, entry.depth, entry.eventIndex])).toEqual([['b1-3', 2000, 4999, null, 5], ['b0-3', 1000, 4999, null, 6]]);
  });

  test('are refused when they make no sense', () => {
    for (const bad of [[1], [1, 1], [3, 1], [-1, 2], 'x', ['1', 2]]) expect(() => readResultBranches([JSON.stringify({ idx: 9, branch: bad, summary: 's' })])).toThrow();
  });

  test('appear live, know their request, and lead to what was saved', () => {
    const [live] = liveTimelines([{ id: 'j', status: 'running', partialAnnotations: lines }], 9000);
    expect(shape(buildTree(live.annotations.map((entry) => ({ ...entry, id: entry.text }))))).toEqual([['b0-3', 'e0', ['b1-3', 'e1', 'e3']], 'e4']);
    const big = live.annotations.find((entry) => entry.text === 'b0-3')!;
    expect(live.requests.get(big.id)).toEqual({ jobId: 'j', eventIndex: 6 });
    const saved = [...live.annotations].reverse().map((entry) => ({ ...entry, id: `saved ${entry.text}` }));
    expect(live.annotations.map((entry) => savedCounterpart(entry.id, saved)?.id)).toEqual(live.annotations.map((entry) => `saved ${entry.text}`));
  });
});
