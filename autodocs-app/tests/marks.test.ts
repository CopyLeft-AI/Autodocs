// External
import { describe, expect, test } from 'bun:test';

// Ours
import { readResultBranches, readResultEventsWithIndexes, readResultMarks, readResultPrograms } from '../app/lib/annotations/analysis';
import { readLibrecodeAnnotations } from '../app/lib/annotations/librecode';
import { goalMap, stepsPerTool } from '../app/lib/editor/graph';
import { liveKey, liveTimelines } from '../app/lib/editor/live';
import { buildTree, countErrors } from '../app/lib/editor/tree';
import { parseAnnotationChanges, parseAnnotationInput } from '../app/lib/server/recordings/validation';

const event = (idx: number, summary: string) =>
  JSON.stringify({ idx, summary, depth: 0, xml: `<event><user_input timestamp="${idx + 1}">x</user_input></event>` });
// The second event got no text, so positions and indexes differ.
const events = [event(0, 'Type ip an'), event(2, 'Delete n'), event(3, 'Correct it')];
const marks = JSON.stringify({ idx: 4, marks: [[0, 'error'], [2, 'repair'], [3, 'repair']] });
const branch = JSON.stringify({ idx: 5, branch: [0, 3], summary: 'Check the network' });
const lines = [...events, marks, branch];

describe('errors and their repair', () => {
  test('are read by the index of the event, and are no event or branch', () => {
    expect([...readResultMarks(lines)]).toEqual([[0, 'error'], [2, 'repair'], [3, 'repair']]);
    expect(readResultEventsWithIndexes(lines).eventIndexes).toEqual([0, 2, 3]);
    expect(readResultBranches(lines)).toHaveLength(1);
    expect(readResultMarks(events).size).toBe(0);
    for (const wrong of ['x', [[0, 'good']], [[-1, 'error']], [0]]) {
      expect(() => readResultMarks([JSON.stringify({ idx: 4, marks: wrong })])).toThrow('Invalid marks');
    }
  });

  test('appear on the running timeline, and a branch counts them', () => {
    const job = (partialAnnotations: string[]) => ({ id: 'j', status: 'running', partialAnnotations });
    const [{ annotations }] = liveTimelines([job(lines)], 9000);
    expect(annotations.map(({ text, mark }) => [text, mark])).toEqual([['Type ip an', 'error'], ['Delete n', 'repair'], ['Correct it', 'repair'], ['Check the network', null]]);
    expect(liveKey([job(events)])).not.toBe(liveKey([job([...events, marks])]));
    const tree = buildTree(annotations);
    expect([tree.length, countErrors(tree[0]), goalMap(tree).boxes[0].errors]).toEqual([1, 1, 1]);
    // A line that makes no sense does not hide the rest.
    const [broken] = liveTimelines([job([...events, '{"idx":4,"marks":7}', branch])], 9000);
    expect(broken.annotations.map(({ mark }) => mark)).toEqual([null, null, null, null]);
  });

  test('can be set and taken away by a person, and nothing else is accepted', () => {
    const input = { layerId: '00000000-0000-4000-8000-000000000000', startMs: 0, endMs: 1 };
    expect([parseAnnotationInput(input).mark, parseAnnotationInput({ ...input, mark: 'repair' }).mark]).toEqual([null, 'repair']);
    expect(parseAnnotationChanges({ expectedVersion: 1, mark: null }).changes).toEqual({ mark: null });
    expect(() => parseAnnotationChanges({ expectedVersion: 1, mark: 'bad' })).toThrow('Invalid mark');
    const imported = { librecode_annotations: { layers: [{ annotations: [{ beginning: 0, end: 1, text: 'a', mark: 'bad' }] }] } };
    expect(readLibrecodeAnnotations(imported)[0].annotations[0].mark).toBeNull();
  });
});

describe('the program of a step', () => {
  const spoken = (idx: number, program?: unknown) => JSON.stringify({ ...JSON.parse(event(idx, `Step ${idx}`)), program });
  const lines = [spoken(0, 'bash'), spoken(1, 'apt'), spoken(2, 'apt'), spoken(3), spoken(4, 'unknown'),
    JSON.stringify({ idx: 5, marks: [[1, 'error']] }), JSON.stringify({ idx: 6, branch: [1, 2], summary: 'Install it' })];

  test('is read from its line; names that make no sense are left out', () => {
    expect([...readResultPrograms(lines)]).toEqual([[0, 'bash'], [1, 'apt'], [2, 'apt'], [4, 'unknown']]);
    expect(readResultPrograms([spoken(0, ''), spoken(1, 7), spoken(2, 'x'.repeat(41)), spoken(3, ' a')]).size).toBe(0);
    expect(readResultEventsWithIndexes(lines).events).toHaveLength(5);
  });

  test('counts the steps and errors for each program, the most used first and the unnamed last', () => {
    const [{ annotations }] = liveTimelines([{ id: 'j', status: 'running', partialAnnotations: lines }], 9000);
    const tools = stepsPerTool(buildTree(annotations));
    expect(tools.map(({ program, steps, errors }) => [program, steps.map(({ text }) => text), errors])).toEqual([
      ['apt', ['Step 1', 'Step 2'], 1], ['bash', ['Step 0'], 0], ['unknown', ['Step 4'], 0], [null, ['Step 3'], 0],
    ]);
  });

  test('can be corrected by a person', () => {
    expect(parseAnnotationChanges({ expectedVersion: 1, program: 'less' }).changes).toEqual({ program: 'less' });
    expect(parseAnnotationChanges({ expectedVersion: 1, program: null }).changes).toEqual({ program: null });
    for (const program of ['', ' a', 'x'.repeat(41), 'a\u0000', 3]) expect(() => parseAnnotationChanges({ expectedVersion: 1, program })).toThrow('Invalid program');
  });
});
