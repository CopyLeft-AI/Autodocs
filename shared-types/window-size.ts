/** How large the terminal window was, and when somebody changed it. */
import type { Recording } from './records';

export interface WindowSize {
  startMs: number;
  endMs: number;
  columns: number;
  rows: number;
  /** False when the recording does not say it, and the usual 80 x 24 is assumed. */
  known: boolean;
}

/** One entry for each time in which the window kept its size, in order. */
export function windowSizes({width:columns,height:rows,duration,frames}: Recording): WindowSize[] {
  const durationMs=duration*1000
  const sizes: WindowSize[] = [{startMs:0,endMs:durationMs,columns,rows,known:true}]
  for (const [at,code,data] of frames) {
    if(code!=='r')continue
    const event={timeMs:at*1000,code,data}
    const size = event.code === 'r' ? /^\s*(\d{1,4})x(\d{1,4})\s*$/.exec(event.data) : null;
    const last = sizes.at(-1)!;
    if (!size || Number(size[1]) === 0 || Number(size[2]) === 0) continue;
    const next = { columns: Number(size[1]), rows: Number(size[2]), known: true };
    if (last.known && next.columns === last.columns && next.rows === last.rows) continue;
    // Of several changes at the same moment only the last one counts.
    if (event.timeMs === last.startMs) Object.assign(last, next);
    else {
      last.endMs = event.timeMs;
      sizes.push({ startMs: event.timeMs, endMs: durationMs, ...next });
    }
  }
  return sizes;
}

export const sizeText = ({ columns, rows, known }: WindowSize): string => `${columns} × ${rows}${known ? '' : ' (assumed)'}`;

export const sizeAt = (sizes: WindowSize[], timeMs: number): WindowSize | null =>
  sizes.findLast((size) => size.startMs <= timeMs) ?? sizes[0] ?? null;
