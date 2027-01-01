/** Points and ranks of the annotation game. The server counts, the profile shows; the game itself is in annotation-game/. */

export type Question = 'event' | 'text' | 'mark' | 'program';
export type AnswerKind = 'yes' | 'change' | 'split' | 'join' | 'create';

/** Correcting something helps more than agreeing, and a new event helps most. */
const POINTS: Record<AnswerKind, number> = { yes: 5, change: 15, split: 15, join: 15, create: 20 };

export const pointsFor = (answer: AnswerKind): number => POINTS[answer];

export interface GameScore {
  points: number;
  today: number;
  answers: number;
  /** Events that were cut, joined or newly made. */
  shaped: number;
  /** Texts, marks and program names that were corrected. */
  corrected: number;
  rank: Rank;
}

export interface Answered { annotationId: string; question: Question }

export interface GameSession {
  id: string;
  title: string;
  isOwner: boolean;
  answers: number;
}

const RANKS: Array<[number, string]> = [
  [0, 'guest'], [100, 'user'], [300, 'operator'], [800, 'sudoer'], [2000, 'admin'], [5000, 'root'], [12_000, 'kernel hacker'],
];

export interface Rank { name: string; next: string | null; missing: number; progress: number }

export function rankOf(points: number): Rank {
  const level = Math.max(0, RANKS.findLastIndex(([least]) => points >= least));
  const [from, name] = RANKS[level];
  const following = RANKS[level + 1];
  if (!following) return { name, next: null, missing: 0, progress: 1 };
  return { name, next: following[1], missing: following[0] - points, progress: (points - from) / (following[0] - from) };
}
