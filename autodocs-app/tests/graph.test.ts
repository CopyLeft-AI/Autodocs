// External
import { describe, expect, test } from 'bun:test';

// Ours
import type { Annotation } from '../app/lib/annotations/types';
import { actorOf, findNode, goalMap, keyTimesOf, snake } from '../app/lib/editor/graph';
import { buildTree } from '../app/lib/editor/tree';

const note = (id: string, startMs: number, endMs: number, depth: number | null = 0) =>
  ({ id, layerId: 'l', text: id, startMs, endMs, depth, origin: 'ai' }) as Annotation;
const tree = buildTree([
  note('wait', 0, 9), note('ip an', 10, 19), note('ddr', 20, 29), note('shows', 30, 39), note('up', 40, 49), note('error', 50, 59),
  note('ip addr', 10, 29, null), note('check', 10, 39, null), note('repair', 40, 59, null), note('all', 10, 59, null),
]);

describe('session graphs', () => {
  test('neighbours always stand side by side or below each other', () => {
    expect([0, 1, 2, 3, 4, 5, 6].map((index) => snake(index, 3)).map(({ row, column }) => [row, column]))
      .toEqual([[0, 0], [0, 1], [0, 2], [1, 2], [1, 1], [1, 0], [2, 0]]);
    expect(snake(4, 1)).toEqual({ row: 4, column: 0 });
  });

  test('know who acts, and say so when a recording has no keys', () => {
    const keys = keyTimesOf([{ code: 'o', timeMs: 5 }, { code: 'i', timeMs: 12 }]);
    expect([actorOf(keys, note('a', 10, 19)), actorOf(keys, note('b', 0, 9)), actorOf([], note('c', 0, 9))]).toEqual(['person', 'program', 'unknown']);
  });

  test('find a branch with the ones around it', () => {
    const found = findNode(tree, 'ip addr')!;
    expect(found.node.children.map((node) => node.annotation.id)).toEqual(['ip an', 'ddr']);
    expect(found.around.map((node) => node.annotation.id)).toEqual(['all', 'check']);
    expect([findNode(tree, null), findNode(tree, 'nobody')]).toEqual([null, null]);
  });

  test('place each goal in the middle of the goals inside it', () => {
    const { boxes, columns, rows, loose } = goalMap(tree);
    expect(boxes.map((box) => [box.annotation.id, box.parentId, box.column, box.row, box.steps])).toEqual([
      ['all', null, 0, 0.5, 5], ['check', 'all', 1, 0, 3], ['ip addr', 'check', 2, 0, 2], ['repair', 'all', 1, 1, 2]]);
    expect([columns, rows, loose]).toEqual([3, 2, 1]);
    expect(boxes.map((box) => [box.inside, box.isOpen])).toEqual([[2, true], [1, true], [0, false], [0, false]]);
    expect(goalMap([])).toEqual({ boxes: [], columns: 0, rows: 0, loose: 0 });
  });

  test('show smaller goals only when they are opened', () => {
    const { boxes, rows, columns } = goalMap(tree, [], (id) => id === 'all');
    expect(boxes.map((box) => [box.annotation.id, box.row, box.inside, box.isOpen])).toEqual([
      ['all', 0.5, 2, true], ['check', 0, 1, false], ['repair', 1, 0, false]]);
    expect([rows, columns]).toEqual([2, 2]);
  });

  test('an input that was typed with corrections is no goal', () => {
    const { boxes, loose } = goalMap(tree, [12, 22, 42]);
    expect(boxes.map((box) => box.annotation.id)).toEqual(['all', 'check', 'repair']);
    expect([boxes[1].inside, loose]).toEqual([0, 1]);
  });
});
