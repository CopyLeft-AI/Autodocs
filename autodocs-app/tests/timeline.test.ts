// External
import { describe, expect, test } from 'bun:test';

// Ours
import type { Annotation } from '../app/lib/annotations/types';
import { commandFor, SHORTCUTS } from '../app/lib/editor/shortcuts';
import { annotationAt, fitViewport, follow, formatTime, lastItemTime, neighbourKeyframe, outlineLevels, parseTime, pixelToTime, rulerTicks, skipInactivity, stackLanes, zoomAt } from '../app/lib/editor/timeline';

const note = (id: string, startMs: number, endMs: number): Annotation => ({ id, layerId: 'l', startMs, endMs } as Annotation);
const events = [0, 1000, 20_000, 21_000, 60_000].map((timeMs) => ({ timeMs, code: 'o', data: '' }));

describe('viewport', () => {
  test('zooming keeps the time under the pointer and never leaves the recording', () => {
    const view = fitViewport(100_000, 1000);
    const zoomed = zoomAt(view, 500, 4, 100_000, 1000);
    expect(pixelToTime(zoomed, 500)).toBe(50_000);
    expect(zoomAt(zoomed, 0, 0.001, 100_000, 1000)).toEqual(view);
    expect(follow(zoomed, 90_000, 100_000, 1000).startMs).toBe(75_000);
    expect(follow(zoomed, 50_000, 100_000, 1000)).toBe(zoomed);
    expect(rulerTicks(view, 1000)).toContain(30_000);
  });
});

describe('time text', () => {
  test('formats and parses', () => {
    expect([formatTime(3_723_400, true), formatTime(65_000)]).toEqual(['1:02:03.4', '1:05']);
    expect([parseTime('90.5'), parseTime('1:05'), parseTime('1:00:00'), parseTime('x'), parseTime('')]).toEqual([90_500, 65_000, 3_600_000, null, null]);
  });
});

describe('navigation', () => {
  test('skips to where activity resumes', () => {
    expect(skipInactivity(events, 0, 1, 60_000)).toBe(20_000);
    expect(skipInactivity(events, 30_000, -1, 60_000)).toBe(20_000);
    expect(skipInactivity(events, 20_000, -1, 60_000)).toBe(0);
    expect(skipInactivity([], 0, 1, 5)).toBe(5);
  });

  test('finds the last thing that happened in an event', () => {
    // An analysed event ends 1 ms before the next one starts, often long after its last write.
    expect(lastItemTime(events, { startMs: 1000, endMs: 19_999 })).toBe(1000);
    expect(lastItemTime(events, { startMs: 0, endMs: 21_000 })).toBe(21_000);
    // Nothing recorded there, or no recording: the end of the event.
    expect([lastItemTime(events, { startMs: 30_000, endMs: 40_000 }), lastItemTime([], { startMs: 0, endMs: 5 })]).toEqual([40_000, 5]);
  });

  test('finds keyframes and the annotation under the playhead', () => {
    const notes = [note('a', 0, 100), note('b', 50, 70)];
    expect([neighbourKeyframe(notes, 50, 1), neighbourKeyframe(notes, 50, -1), neighbourKeyframe(notes, 100, 1)]).toEqual([70, 0, null]);
    expect(annotationAt(notes, 'l', 60)?.id).toBe('b');
    expect(annotationAt(notes, 'l', 200)).toBeNull();
  });

  test('stacks overlaps and indents by hierarchy', () => {
    expect(stackLanes([note('a', 0, 100), note('b', 50, 70), note('c', 101, 120)]).count).toBe(2);
    expect(outlineLevels([{ depth: -1 }, { depth: -1 }, { depth: 2 }, { depth: 0 }, { depth: 5 }, { depth: null }])).toEqual([0, 1, 2, 0, 0, 0]);
  });
});

describe('shortcuts', () => {
  const press = (key: string, { ctrlKey = false, shiftKey = false } = {}) => commandFor({ key, ctrlKey, shiftKey, metaKey: false, altKey: false });
  const ctrlKey = true;
  const shiftKey = true;
  test('keep most earlier annotator keys and leave browser shortcuts alone', () => {
    expect([press('A', { shiftKey }), press('c'), press(' '), press('End'), press('ArrowLeft', { ctrlKey }), press('ArrowUp')]).toEqual(['setA', 'create', 'toggle', 'toEnd', 'inactivityBack', 'previousKeyframe']);
    expect([press('c', { ctrlKey }), press('s', { ctrlKey }), press('ArrowLeft'), press('x')]).toEqual([null, null, null, null]);
  });

  test('small a and e go to the start and end, capitals set them, whatever Caps Lock says', () => {
    expect([press('a'), press('e'), press('A', { shiftKey }), press('E', { shiftKey }), press('C', { shiftKey })]).toEqual(['eventStart', 'eventEnd', 'setA', 'setB', 'create']);
    expect([press('A'), press('a', { shiftKey })]).toEqual(['eventStart', 'setA']);
  });

  test('the help lists every key that does something', () => {
    expect([press('?', { shiftKey }), press(','), press('.')]).toEqual(['help', 'previousEntry', 'nextEntry']);
    const single = ['a', 'c', 'e', 'f', 's', ',', '.', '?', ' ', 'End', 'Delete', 'ArrowUp', 'ArrowDown', 'Escape'].map((key) => press(key));
    const used = [...single, press('A', { shiftKey }), press('E', { shiftKey }), press('ArrowLeft', { ctrlKey }), press('ArrowRight', { ctrlKey })];
    expect(used).not.toContain(null);
    expect(new Set<string | null>(SHORTCUTS.flatMap((entry) => entry.commands))).toEqual(new Set<string | null>(used));
  });
});
