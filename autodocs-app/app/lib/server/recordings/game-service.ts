// External
import type { PoolClient } from 'pg';

// Ours
import type { Annotation } from '@/app/lib/annotations/types';
import { pointsFor, rankOf, type Answered, type AnswerKind, type GameScore, type GameSession, type Question } from '@/app/lib/game/score';
import { db } from '@/app/lib/server/db';
import { requireAccess, transaction } from './access';
import { createAnnotationWith, deleteAnnotationWith, updateAnnotationWith } from './annotation-service';
import { insertLayer, selectAnnotation, type Actor } from './annotation-store';
import { RequestError } from './errors';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function readScore(userId: string): Promise<GameScore> {
  const counted = (await db.query<Omit<GameScore, 'rank'>>(
    `SELECT COALESCE(SUM(points), 0)::int AS points,
            COALESCE(SUM(points) FILTER (WHERE created_at > NOW() - INTERVAL '24 hours'), 0)::int AS today,
            COUNT(*)::int AS answers,
            (COUNT(*) FILTER (WHERE answer IN ('split', 'join', 'create')))::int AS shaped,
            (COUNT(*) FILTER (WHERE answer = 'change'))::int AS corrected
     FROM annotation_game_answers WHERE user_id = $1`,
    [userId],
  )).rows[0];
  return { ...counted, rank: rankOf(counted.points) };
}

/** Recordings whose annotations this person may change: their own, and shared ones with that right. */
export async function listGameSessions(userId: string): Promise<GameSession[]> {
  return (await db.query<GameSession>(
    `SELECT ts.id, ts.title, tsa.owner AS "isOwner",
            (SELECT COUNT(*) FROM annotation_game_answers g WHERE g.terminal_session_id = ts.id AND g.is_current)::int AS answers
     FROM terminal_sessions ts JOIN terminal_session_access tsa ON tsa.terminal_session_id = ts.id
     WHERE tsa.user_id = $1 AND (tsa.owner OR tsa.can_annotate)
     ORDER BY tsa.owner DESC, ts.created_at DESC`,
    [userId],
  )).rows;
}

export async function listAnswered(userId: string, sessionId: string): Promise<Answered[]> {
  await requireAccess(userId, sessionId, 'annotate');
  return (await db.query<Answered>(
    'SELECT annotation_id AS "annotationId", question FROM annotation_game_answers WHERE terminal_session_id = $1 AND is_current',
    [sessionId],
  )).rows;
}

interface Result { annotationId: string; question: Question; answer: AnswerKind }

/** What one answer does to the annotations. The history of the recording shows each change. */
async function apply(client: PoolClient, actor: Actor, sessionId: string, body: Record<string, unknown>): Promise<Result> {
  if (body.answer === 'create') {
    const layerId = body.layerId ?? (await insertLayer(client, sessionId, 'Annotations')).id;
    const created = await createAnnotationWith(client, actor, sessionId, { layerId, startMs: body.startMs, endMs: body.endMs });
    return { annotationId: created.id, question: 'event', answer: 'create' };
  }

  const id = body.annotationId;
  if (typeof id !== 'string' || !UUID.test(id)) throw new RequestError(400, 'annotationId is required.');
  const { expectedVersion, question } = body;
  const annotation = await selectAnnotation(client, sessionId, id);
  if (!annotation) throw new RequestError(404, 'Annotation not found.');
  if (annotation.version !== expectedVersion) throw new RequestError(409, 'Someone else changed this annotation.');
  const change = (changes: Partial<Annotation>) => updateAnnotationWith(client, actor, sessionId, id, { ...changes, expectedVersion });
  const changed = (after: Annotation): AnswerKind => (after.version === annotation.version ? 'yes' : 'change');

  if (question === 'event') {
    if (body.answer === 'yes') return { annotationId: id, question, answer: 'yes' };
    if (body.answer === 'split') {
      const atMs = body.atMs;
      if (typeof atMs !== 'number' || atMs <= annotation.startMs || atMs > annotation.endMs) throw new RequestError(400, 'The cut must be inside the event.');
      await change({ endMs: atMs - 1 });
      await createAnnotationWith(client, actor, sessionId, { layerId: annotation.layerId, startMs: atMs, endMs: annotation.endMs, depth: 0, program: annotation.program });
      // The text was written for both parts.
      await askAgain(client, id);
      return { annotationId: id, question, answer: 'split' };
    }
    if (body.answer === 'join') {
      const previous = typeof body.previousId === 'string' && UUID.test(body.previousId) ? await selectAnnotation(client, sessionId, body.previousId) : null;
      if (!previous || previous.layerId !== annotation.layerId || previous.id === id || previous.startMs > annotation.startMs) throw new RequestError(400, 'Only the event before can be joined.');
      await deleteAnnotationWith(client, actor, sessionId, id);
      await updateAnnotationWith(client, actor, sessionId, previous.id, { endMs: Math.max(previous.endMs, annotation.endMs), expectedVersion: previous.version });
      await askAgain(client, previous.id);
      return { annotationId: id, question, answer: 'join' };
    }
  }
  if (question === 'text' && typeof body.text === 'string' && body.text.trim()) return { annotationId: id, question, answer: changed(await change({ text: body.text.trim() })) };
  if (question === 'mark' && body.mark !== undefined) return { annotationId: id, question, answer: changed(await change({ mark: body.mark as Annotation['mark'] })) };
  if (question === 'program' && typeof body.program === 'string') return { annotationId: id, question, answer: changed(await change({ program: body.program.trim() })) };
  throw new RequestError(400, 'This is no answer to the question.');
}

async function askAgain(client: PoolClient, annotationId: string): Promise<void> {
  await client.query('UPDATE annotation_game_answers SET is_current = FALSE WHERE annotation_id = $1', [annotationId]);
}

/** Take one answer: change the annotation and count the points, both or neither. */
export async function answerQuestion(actor: Actor, sessionId: string, body: Record<string, unknown>): Promise<{ points: number; score: GameScore }> {
  const points = await transaction(async (client) => {
    await requireAccess(actor.id, sessionId, 'annotate', client);
    const { annotationId, question, answer } = await apply(client, actor, sessionId, body);
    // A question that was asked again counts as answered, but gives no points a second time.
    const row = (await client.query<{ points: number; isNew: boolean }>(
      `INSERT INTO annotation_game_answers (user_id, terminal_session_id, annotation_id, question, answer, points)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (annotation_id, question) DO UPDATE SET is_current = TRUE
       RETURNING points, (xmax = 0) AS "isNew"`,
      [actor.id, sessionId, annotationId, question, answer, pointsFor(answer)],
    )).rows[0];
    return row.isNew ? row.points : 0;
  });
  return { points, score: await readScore(actor.id) };
}
