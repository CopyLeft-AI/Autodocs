import type { Mark } from '@/app/lib/annotations/types';

/** One look for errors and repairs, in the tree and in the graphs. The word is always there, not only the colour. */
export const MARK_STYLES: Record<Mark, { label: string; box: string; text: string }> = {
  error: { label: 'Error', box: 'border-red-500/70 bg-red-500/15', text: 'text-red-300' },
  repair: { label: 'Repair', box: 'border-emerald-500/70 bg-emerald-500/15', text: 'text-emerald-300' },
};

export function MarkBadge({ mark }: { mark: Mark }) {
  const { label, text } = MARK_STYLES[mark];
  return <span className={`font-semibold ${text}`}>{label}</span>;
}

export function ErrorCount({ count }: { count: number }) {
  if (count === 0) return null;
  return <span className={`font-semibold ${MARK_STYLES.error.text}`}>{count} error{count === 1 ? '' : 's'}</span>;
}
