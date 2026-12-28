import { describe, expect, test } from 'bun:test';

import {
  readResultEvents,
  readResultEventsWithIndexes,
} from '../app/lib/annotations/analysis';

function eventLine(idx: unknown, summary: string): string {
  return JSON.stringify({
    idx,
    summary,
    depth: 0,
    xml: `<event>${summary}</event>`,
  });
}

describe('ML event index preservation', () => {
  test('preserves non-contiguous source indexes', () => {
    const lines = [
      eventLine(0, 'First'),
      eventLine(2, 'Third'),
      eventLine(5, 'Sixth'),
    ];

    const parsed = readResultEventsWithIndexes(lines);

    expect(parsed.eventIndexes).toEqual([0, 2, 5]);
    expect(parsed.events.map((event) => event.label))
      .toEqual(['First', 'Third', 'Sixth']);
  });

  test('does not renumber or sort events', () => {
    const parsed = readResultEventsWithIndexes([
      eventLine(9, 'A'),
      eventLine(2, 'B'),
    ]);

    expect(parsed.eventIndexes).toEqual([9, 2]);
  });

  test('supports legacy results without idx', () => {
    const parsed = readResultEventsWithIndexes([
      JSON.stringify({
        summary: 'Legacy',
        depth: 0,
      }),
    ]);

    expect(parsed.eventIndexes).toEqual([null]);
  });

  test('supports mixed indexed and legacy results', () => {
    const parsed = readResultEventsWithIndexes([
      eventLine(5, 'A'),
      JSON.stringify({
        summary: 'Legacy',
        depth: 0,
      }),
      eventLine(9, 'B'),
    ]);

    expect(parsed.eventIndexes).toEqual([5, null, 9]);
  });

  test('rejects duplicate event indexes', () => {
    expect(() => readResultEventsWithIndexes([
      eventLine(2, 'A'),
      eventLine(2, 'B'),
    ])).toThrow('Invalid or duplicate ML event index.');
  });

  test('rejects invalid event indexes', () => {
    const invalidIndexes: unknown[] = [
      -1,
      1.5,
      '2',
      null,
      Number.MAX_SAFE_INTEGER + 1,
    ];

    for (const index of invalidIndexes) {
      expect(() => readResultEventsWithIndexes([
        eventLine(index, 'Invalid'),
      ])).toThrow('Invalid or duplicate ML event index.');
    }
  });

  test('rejects malformed annotation data', () => {
    expect(() => readResultEventsWithIndexes([
      JSON.stringify({
        idx: 1,
        summary: 'Missing depth',
      }),
    ])).toThrow(
      'Invalid event annotation returned by ML service.',
    );
  });

  test('preserves backward compatibility', () => {
    const lines = [
      eventLine(0, 'A'),
      eventLine(3, 'B'),
    ];

    expect(readResultEvents(lines))
      .toEqual(readResultEventsWithIndexes(lines).events);
  });
});
