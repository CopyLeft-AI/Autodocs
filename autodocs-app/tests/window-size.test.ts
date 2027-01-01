// External
import { describe, expect, test } from 'bun:test';

// Ours
import { parseCast, toVersion2, type Recording } from '../app/lib/cast/parse';
import { sizeAt, sizeText, windowSizes } from '../app/lib/editor/window-size';

function parse(...lines: unknown[]): Recording {
  const result = parseCast(lines.map((line) => JSON.stringify(line)).join('\n'));
  if (!result.ok) throw new Error(result.error);
  return result.recording;
}

describe('the size of the window', () => {
  const recording = parse({ version: 2, width: 80, height: 24 }, [0, 'o', 'a'], [1, 'r', '80x24'], [2, 'r', '120x40'], [2, 'r', '132x43'], [3, 'r', 'wide'], [3, 'r', '0x0'], [5, 'r', '80x24'], [9, 'o', 'b']);

  test('is known from the header and from every change', () => {
    expect(windowSizes(recording).map(({ startMs, endMs, ...size }) => [startMs, endMs, sizeText({ startMs, endMs, ...size })])).toEqual([
      [0, 2000, '80 × 24'], [2000, 5000, '132 × 43'], [5000, 9000, '80 × 24'],
    ]);
  });

  test('can be asked for a time', () => {
    const sizes = windowSizes(recording);
    expect([0, 1999, 2000, 99_999].map((time) => sizeAt(sizes, time)?.columns)).toEqual([80, 80, 132, 80]);
  });

  test('version 3 has it in another place, and a recording without it says so', () => {
    expect(windowSizes(parse({ version: 3, term: { cols: 100, rows: 30 } }, [1, 'o', 'a'])).map(sizeText)).toEqual(['100 × 30']);
    expect(windowSizes(parse({ version: 2 }, [1, 'o', 'a'])).map(sizeText)).toEqual(['80 × 24 (assumed)']);
  });

  test('reaches the analysis service with all changes', () => {
    const lines = toVersion2(recording).trim().split('\n').map((line) => JSON.parse(line));
    expect([lines[0].width, lines[0].height]).toEqual([80, 24]);
    expect(lines.filter((line) => line[1] === 'r')).toHaveLength(6);
  });
});
