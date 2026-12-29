// External
import { describe, expect, test } from 'bun:test';

// Ours
import { readResultBranches, readResultEventsWithIndexes, readResultMarks } from '../app/lib/annotations/analysis';
import { readLibrecodeAnnotations } from '../app/lib/annotations/librecode';
import { goalMap } from '../app/lib/editor/graph';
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
