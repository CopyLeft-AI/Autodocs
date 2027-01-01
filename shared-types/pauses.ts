interface CastEvent {timeMs:number}
const INACTIVITY_MS=10000
export interface Pause { startMs: number; endMs: number }

/** The times of at least `threshold` in which nothing happened, also before the first and after the last event. */
export function findPauses(events: Pick<CastEvent, 'timeMs'>[], durationMs: number, threshold = INACTIVITY_MS): Pause[] {
  const pauses: Pause[] = [];
  let before = 0;
  for (const timeMs of [...events.map((event) => event.timeMs), durationMs]) {
    if (timeMs - before >= threshold) pauses.push({ startMs: before, endMs: timeMs });
    before = Math.max(before, timeMs);
  }
  return pauses;
}

/** How much of a range is pause. */
export const pausedTime = (pauses: Pause[], startMs: number, endMs: number): number =>
  pauses.reduce((total, pause) => total + Math.max(0, Math.min(endMs, pause.endMs) - Math.max(startMs, pause.startMs)), 0);

export interface TimeScale {
  /** Length of the axis. */
  durationMs: number;
  toView: (timeMs: number) => number;
  toReal: (viewMs: number) => number;
}

/** An axis on which each pause takes only a short stretch, so that months of waiting do not hide minutes of work. */
export function shortenPauses(pauses: Pause[], durationMs: number): TimeScale {
  const active = durationMs - pausedTime(pauses, 0, durationMs);
  const short = Math.max(2000, active * 0.05);
  // Corner points of the axis: between two of them it is even.
  const corners = [{ real: 0, view: 0 }];
  const add = (real: number, length: number) => corners.push({ real, view: corners.at(-1)!.view + length });
  for (const pause of pauses) {
    add(pause.startMs, pause.startMs - corners.at(-1)!.real);
    add(pause.endMs, Math.min(short, pause.endMs - pause.startMs));
  }
  add(durationMs, durationMs - corners.at(-1)!.real);
  const convert = (from: 'real' | 'view', to: 'real' | 'view') => (value: number): number => {
    const next = Math.max(1, corners.findIndex((corner) => corner[from] >= value));
    const [a, b] = value > corners.at(-1)![from] ? [corners.at(-1)!, null] : [corners[next - 1], corners[next]];
    if (!b || b[from] === a[from]) return a[to] + (value - a[from]);
    return a[to] + ((value - a[from]) / (b[from] - a[from])) * (b[to] - a[to]);
  };
  return { durationMs: corners.at(-1)!.view, toView: convert('real', 'view'), toReal: convert('view', 'real') };
}
