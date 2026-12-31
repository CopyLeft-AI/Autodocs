"use client";

import { useEffect, useState } from 'react';
import { messageOf, request } from '@/app/lib/editor/api';
import type { GameScore } from '@/app/lib/game/score';

/** The person's own score in the annotation game. Nobody else sees it. */
export function ScoreCard() {
  const [score, setScore] = useState<GameScore | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    request<{ score: GameScore }>('GET', '/api/game').then((answer) => setScore(answer.score), (reason: unknown) => setError(messageOf(reason)));
  }, []);

  const facts: Array<[string, number]> = score
    ? [['Last 24 hours', score.today], ['Questions answered', score.answers], ['Events cut, joined or made', score.shaped], ['Details corrected', score.corrected]]
    : [];

  return (
    <div className="bg-card rounded-xl border border-border p-6">
      <h3 className="mb-4 text-foreground">Annotation game</h3>
      {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
      {!score && !error && <p className="text-sm text-muted-foreground">Loading your score...</p>}
      {score && (
        <>
          <div className="flex items-baseline gap-3">
            <span className="text-4xl text-foreground" data-testid="score">{score.points.toLocaleString('en-US')}</span>
            <span className="text-sm text-muted-foreground">points</span>
            <span className="ml-auto font-mono text-sm text-primary">{score.rank.name}</span>
          </div>
          <div className="mt-3 h-2 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label="Way to the next rank" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(score.rank.progress * 100)}>
            <div className="h-full rounded-full bg-primary" style={{ width: `${score.rank.progress * 100}%` }} />
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            {score.rank.next ? `${score.rank.missing} points to ${score.rank.next}` : 'Highest rank'}
          </p>
          <dl className="mt-5 grid grid-cols-2 gap-4 sm:grid-cols-4">
            {facts.map(([label, value]) => (
              <div key={label}>
                <dt className="text-xs text-muted-foreground">{label}</dt>
                <dd className="mt-1 text-foreground">{value.toLocaleString('en-US')}</dd>
              </div>
            ))}
          </dl>
          <p className="mt-5 text-xs text-muted-foreground">Only you see this. You play in a terminal, with the program in annotation-game.</p>
        </>
      )}
    </div>
  );
}
