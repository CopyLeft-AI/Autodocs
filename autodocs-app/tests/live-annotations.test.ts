// External
import { describe, expect, test } from 'bun:test';

// Ours
import { readResultEvents } from '../app/lib/annotations/analysis';
import { timeAnalysisEvents } from '../app/lib/annotations/legacy';
import type { Annotation, AnnotationLayer } from '../app/lib/annotations/types';
import { isLiveId, layerToOpen, liveKey, liveTimelines, savedCounterpart } from '../app/lib/editor/live';

const line = (idx: number, summary: string, from: number, to: number, depth = 0) =>
  JSON.stringify({ idx, summary, depth, xml: `<event><user_input timestamp="${from}">x</user_input><system_output timestamp="${to}">y</system_output></event>` });
const lines = [line(0, 'Opens a file', 1, 2, -1), line(1, 'Edits it', 5, 6), line(2, 'Closes it', 9, 12, 1)];
const job = (status: string, count = 3) => ({ id: 'j', status, partialAnnotations: lines.slice(0, count) });

describe('annotations of a running model', () => {
  test('grow as one timeline, and the newest ends with what it describes', () => {
    const [two] = liveTimelines([job('running', 2)], 20_000);
    expect(two.running).toBe(true);
    expect(two.annotations.map((entry) => [entry.text, entry.startMs, entry.endMs, entry.depth])).toEqual([['Opens a file', 1000, 4999, -1], ['Edits it', 5000, 6000, 0]]);
    const [three] = liveTimelines([job('running')], 20_000);
    expect(three.annotations.slice(0, 1)).toEqual(two.annotations.slice(0, 1));
    expect(three.annotations.every((entry) => entry.layerId === three.layer.id && isLiveId(entry.id) && isLiveId(entry.layerId))).toBe(true);
  });

  test('start where the saved ones will start', () => {
    const saved = timeAnalysisEvents(readResultEvents(lines), 20_000).map((entry) => entry.startMs);
    expect(liveTimelines([job('running')], 20_000)[0].annotations.map((entry) => entry.startMs)).toEqual(saved);
  });

  test('lead to the stored annotation once they are saved', () => {
    const stored = [{ id: 'c', startMs: 9000 }, { id: 'a', startMs: 1000 }, { id: 'b', startMs: 5000 }] as Annotation[];
    const live = liveTimelines([job('running')], 20_000)[0].annotations;
    expect(live.map((entry) => savedCounterpart(entry.id, stored)?.id)).toEqual(['a', 'b', 'c']);
    expect(savedCounterpart(live[2].id, stored.slice(1))).toBeNull();
  });

  test('know where their model requests are, also when an event has no annotation', () => {
    const [{ annotations, requests }] = liveTimelines([{ id: 'j', status: 'running', partialAnnotations: [lines[0], lines[2]] }], 20_000);
    expect(annotations.map((entry) => requests.get(entry.id))).toEqual([{ jobId: 'j', eventIndex: 0 }, { jobId: 'j', eventIndex: 2 }]);
  });

  test('stay visible until the result has been read back', () => {
    const [saving] = liveTimelines([{ id: 'j', status: 'completed', partialAnnotations: [], result: { content: lines } }], 20_000);
    expect(saving.annotations).toHaveLength(3);
  });

  test('are absent without a usable line and after a cancel, and kept after a failure', () => {
    expect(liveTimelines([job('running', 0), job('cancelled'), job('queued'), { id: 'k', status: 'running', partialAnnotations: ['{'] }], 1)).toEqual([]);
    expect(liveTimelines([job('failed')], 1)[0].running).toBe(false);
  });

  test('are only computed again when there is something new', () => {
    expect(liveKey([job('running')])).toBe(liveKey([job('running')]));
    expect(liveKey([job('running')])).not.toBe(liveKey([job('running', 2)]));
    expect(liveKey([job('running')])).not.toBe(liveKey([job('paused')]));
  });
});

test('the editor opens a timeline that has annotations', () => {
  const layers = [{ id: 'empty' }, { id: 'ai' }, { id: 'later' }] as AnnotationLayer[];
  expect(layerToOpen(layers, [{ layerId: 'later' }, { layerId: 'ai' }])).toBe('ai');
  expect(layerToOpen(layers, [])).toBe('empty');
  expect(layerToOpen([], [])).toBeNull();
});
