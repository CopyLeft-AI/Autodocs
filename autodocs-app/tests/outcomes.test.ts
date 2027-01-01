// External
import { describe, expect, test } from 'bun:test';

// Ours
import { readResultBranches, readResultEvents, readResultOutcomes } from '../app/lib/annotations/analysis';
import { readLibrecodeAnnotations } from '../app/lib/annotations/librecode';
import { liveTimelines } from '../app/lib/editor/live';
import { parseAnnotationChanges, parseAnnotationInput } from '../app/lib/server/recordings/validation';

const event = (idx: number, summary: string) =>
  JSON.stringify({ idx, summary, depth: 0, xml: `<event><user_input timestamp="${idx + 1}">x</user_input></event>` });
const events = [event(0, 'Wait'), event(1, 'Ping the router'), event(2, 'Show that no answer came')];
const outcomes = JSON.stringify({ idx: 3, outcomes: [[1, 'failure'], [2, 'failure']] });
const branch = (outcome?: unknown) => JSON.stringify({ idx: 4, branch: [1, 2], summary: 'Find out if the router answers', outcome });

describe('outcomes', () => {
  test('are read by the index of the event, and are no event', () => {
    const lines = [...events, outcomes, branch('failure')];
    expect([...readResultOutcomes(lines)]).toEqual([[1, 'failure'], [2, 'failure']]);
    expect(readResultEvents(lines)).toHaveLength(3);
    expect(() => readResultOutcomes(['{"idx":3,"outcomes":[[1,"good"]]}'])).toThrow('Invalid outcomes');
  });

  test('a goal has its own one, and older results have none', () => {
    expect([branch('failure'), branch(), branch('good')].map((line) => readResultBranches([line])[0].outcome)).toEqual(['failure', null, null]);
  });

  test('appear on the running timeline', () => {
    const [{ annotations }] = liveTimelines([{ id: 'j', status: 'running', partialAnnotations: [...events, outcomes, branch('failure')] }], 9000);
    expect(annotations.map(({ outcome }) => outcome)).toEqual([null, 'failure', 'failure', 'failure']);
  });

  test('can be set and taken away by a person, and nothing else is accepted', () => {
    const input = { layerId: '00000000-0000-4000-8000-000000000000', startMs: 0, endMs: 1 };
    expect([parseAnnotationInput(input).outcome, parseAnnotationInput({ ...input, outcome: 'unclear' }).outcome]).toEqual([null, 'unclear']);
    expect(parseAnnotationChanges({ expectedVersion: 1, outcome: null }).changes).toEqual({ outcome: null });
    expect(() => parseAnnotationChanges({ expectedVersion: 1, outcome: 'good' })).toThrow('Invalid outcome');
    const imported = { librecode_annotations: { layers: [{ annotations: [{ beginning: 0, end: 1, text: 'a', outcome: 'good' }] }] } };
    expect(readLibrecodeAnnotations(imported)[0].annotations[0].outcome).toBeNull();
  });
});
