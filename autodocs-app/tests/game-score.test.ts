// External
import { describe, expect, test } from 'bun:test';

// Ours
import { pointsFor, rankOf } from '../app/lib/game/score';

describe('the score of the annotation game', () => {
  test('correcting gives more than agreeing, a new event most', () => {
    expect(pointsFor('yes')).toBeLessThan(pointsFor('change'));
    expect(pointsFor('split')).toBe(pointsFor('join'));
    expect(pointsFor('create')).toBeGreaterThan(pointsFor('split'));
  });

  test('ranks follow each other', () => {
    expect(rankOf(0)).toEqual({ name: 'guest', next: 'user', missing: 100, progress: 0 });
    expect(rankOf(99).name).toBe('guest');
    expect(rankOf(200)).toEqual({ name: 'user', next: 'operator', missing: 100, progress: 0.5 });
    expect(rankOf(1_000_000)).toMatchObject({ next: null, missing: 0, progress: 1 });
  });
});
