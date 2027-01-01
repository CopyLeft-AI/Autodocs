import { IconCheck, IconHelp, IconX } from '@tabler/icons-react';
import type { Annotation, Outcome } from '@/app/lib/annotations/types';
import { MARK_STYLES } from './MarkBadge';

/** One look for what worked, in the tree, the graphs and the timeline. A sign and a word, not only a colour. */
export const OUTCOME_STYLES: Record<Outcome, { label: string; text: string; box: string; icon: typeof IconCheck }> = {
  success: { label: 'Success', text: 'text-emerald-300', box: 'border-emerald-500/70 bg-emerald-500/15', icon: IconCheck },
  failure: { label: 'Failed', text: 'text-red-300', box: 'border-red-500/70 bg-red-500/15', icon: IconX },
  unclear: { label: 'Unclear', text: 'text-amber-200', box: 'border-amber-400/60 bg-amber-400/10', icon: IconHelp },
};

export function OutcomeIcon({ outcome, size = 12 }: { outcome: Outcome; size?: number }) {
  const { icon: Icon, text } = OUTCOME_STYLES[outcome];
  return <Icon size={size} stroke={3} aria-hidden="true" className={`shrink-0 ${text}`} />;
}

export function OutcomeBadge({ outcome }: { outcome: Outcome }) {
  const { label, text } = OUTCOME_STYLES[outcome];
  return <span className={`inline-flex items-center gap-0.5 font-semibold ${text}`}><OutcomeIcon outcome={outcome} />{label}</span>;
}

/** The colour of a single step: its error or repair, or that it failed. What worked needs no colour. */
export function stepBox({ mark, outcome }: Pick<Annotation, 'mark' | 'outcome'>): string | null {
  if (mark) return MARK_STYLES[mark].box;
  return outcome === 'failure' ? OUTCOME_STYLES.failure.box : null;
}
