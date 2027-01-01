/** What the analysis service returns, and the choices offered before running it. */
import type { SessionEvent } from '../session-content';
import { isMark, isOutcome, isProgram, type Mark, type Outcome } from './types';

export interface ModelUse { backend: string; model: string; }

/** Which models produced an analysis; null when the service did not say. */
export interface AnalysisModels { boundaries: ModelUse | null; annotate: ModelUse | null; }

export interface AnalysisOptions {
  boundaryModel?: string;
  annotateModel?: string;
  summaryWordLimit?: number;
  reasoningEffort?: 'low' | 'medium' | 'high';
  allowThinking?: boolean;
}

export interface ModelStepChoices {
  backend: string | null;
  defaultModel: string | null;
  models: string[];
}

export interface AnalysisChoices {
  /** 'jobs' runs in the background with progress; 'direct' keeps the request open. */
  mode: 'jobs' | 'direct';
  /** False when the analysis service did not answer; only its defaults can be used then. */
  serviceReachable: boolean;
  /** Users who may edit settings can type any model name. */
  canUseAnyModel: boolean;
  boundaries: ModelStepChoices;
  annotate: ModelStepChoices;
}

/** An annotation for several events; `first` and `last` are their ML indexes. */
export interface ResultBranch { first: number; last: number; label: string; outcome: Outcome | null; eventIndex: number; }

/** The branches in a result. Their lines are not events and are skipped by the readers below. */
export function readResultBranches(lines: string[]): ResultBranch[] {
  return lines.flatMap((line) => {
    const { idx, summary, branch, outcome } = JSON.parse(line) as { idx?: unknown; summary?: unknown; branch?: unknown; outcome?: unknown };
    if (branch === undefined) return [];
    const numbers = Array.isArray(branch) ? [...branch, idx] : [];
    if (numbers.length !== 3 || !numbers.every((value) => Number.isSafeInteger(value) && value >= 0) || numbers[0] >= numbers[1] || typeof summary !== 'string') {
      throw new Error('Invalid branch annotation returned by ML service.');
    }
    return [{ first: numbers[0], last: numbers[1], label: summary, outcome: isOutcome(outcome) ? outcome : null, eventIndex: numbers[2] }];
  });
}

/** A line that says something about single events, as pairs of an ML index and a value. Such a line is no event either. */
function readPairs<Value>(lines: string[], name: 'marks' | 'outcomes', isValue: (value: unknown) => value is Value): Map<number, Value> {
  return new Map(lines.flatMap((line) => {
    const pairs = (JSON.parse(line) as Record<string, unknown>)[name];
    if (pairs === undefined) return [];
    if (!Array.isArray(pairs)) throw new Error(`Invalid ${name} returned by ML service.`);
    return pairs.map((entry: unknown): [number, Value] => {
      const [index, value] = Array.isArray(entry) ? entry as unknown[] : [];
      if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || !isValue(value)) throw new Error(`Invalid ${name} returned by ML service.`);
      return [index, value];
    });
  }));
}

/** Which events are errors or repairs. */
export const readResultMarks = (lines: string[]): Map<number, Mark> => readPairs(lines, 'marks', isMark);

/** Which events worked. */
export const readResultOutcomes = (lines: string[]): Map<number, Outcome> => readPairs(lines, 'outcomes', isOutcome);

/** The program that Model 0 named for an event, by its ML index. */
export function readResultPrograms(lines: string[]): Map<number, string> {
  return new Map(lines.flatMap((line) => {
    const { idx, program } = JSON.parse(line) as { idx?: unknown; program?: unknown };
    return typeof idx === 'number' && isProgram(program) ? [[idx, program] as const] : [];
  }));
}

/**
 * Preserve the original ML event.idx alongside the parsed events.
 * Older results without idx remain readable, but cannot be trace-linked.
 */
export function readResultEventsWithIndexes(lines: string[]): {
  events: SessionEvent[];
  eventIndexes: (number | null)[];
} {
  const events: SessionEvent[] = [];
  const eventIndexes: (number | null)[] = [];
  const seen = new Set<number>();

  for (const line of lines) {
    const item = JSON.parse(line) as {
      idx?: unknown;
      summary?: unknown;
      depth?: unknown;
      xml?: unknown;
      branch?: unknown;
      marks?: unknown;
      outcomes?: unknown;
    };
    if (item.branch !== undefined || item.marks !== undefined || item.outcomes !== undefined) continue;

    const depth = Number(item.depth);
    if (!Number.isInteger(depth) || typeof item.summary !== 'string') {
      throw new Error('Invalid event annotation returned by ML service.');
    }

    let eventIndex: number | null = null;
    if (item.idx !== undefined) {
      if (
        typeof item.idx !== 'number' ||
        !Number.isSafeInteger(item.idx) ||
        item.idx < 0 ||
        seen.has(item.idx)
      ) {
        throw new Error('Invalid or duplicate ML event index.');
      }
      eventIndex = item.idx;
      seen.add(item.idx);
    }

    events.push({
      label: item.summary,
      depth,
      content: typeof item.xml === 'string' ? item.xml : null,
    });
    eventIndexes.push(eventIndex);
  }

  return { events, eventIndexes };
}

/** Backward-compatible reader for callers that only need events. */
export function readResultEvents(lines: string[]): SessionEvent[] {
  return readResultEventsWithIndexes(lines).events;
}

export function readModels(value: unknown): AnalysisModels {
  const modelUse = (entry: unknown): ModelUse | null => {
    const candidate = entry as Partial<ModelUse> | null | undefined;
    return typeof candidate?.model === 'string' && typeof candidate.backend === 'string' ? { backend: candidate.backend, model: candidate.model } : null;
  };
  const models = value as Partial<Record<keyof AnalysisModels, unknown>> | null | undefined;
  return { boundaries: modelUse(models?.boundaries), annotate: modelUse(models?.annotate) };
}
