// Ours
import { errorResponse, jsonBody, jsonResponse, pathParameter, SIGNED_IN_ERRORS, STRING, UUID_STRING } from './builders';
import type { JsonSchema, OpenApiPaths } from './types';

const GAME = 'Annotation game';
const SESSION_ID = pathParameter('terminalSessionId', 'The session id.');
const INTEGER: JsonSchema = { type: 'integer' };
const SCORE: JsonSchema = { type: 'object', properties: { points: INTEGER, today: INTEGER, answers: INTEGER, shaped: INTEGER, corrected: INTEGER, rank: { type: 'object', properties: { name: STRING, next: { ...STRING, nullable: true }, missing: INTEGER, progress: { type: 'number' } } } } };
const QUESTION: JsonSchema = { type: 'string', enum: ['event', 'text', 'mark', 'program'] };
const ACCESS_ERRORS = {
  ...SIGNED_IN_ERRORS,
  '403': errorResponse('The session is shared with you without the right to annotate it.'),
  '404': errorResponse('Not found, or not shared with you.'),
};

export const GAME_PATHS: OpenApiPaths = {
  '/api/game': {
    get: {
      tags: [GAME],
      summary: 'Your score, and the recordings you can play',
      responses: {
        '200': jsonResponse('Score and recordings.', { type: 'object', properties: { score: SCORE, sessions: { type: 'array', items: { type: 'object', properties: { id: UUID_STRING, title: STRING, isOwner: { type: 'boolean' }, answers: INTEGER } } } } }),
        ...SIGNED_IN_ERRORS,
      },
    },
  },
  '/api/game/{terminalSessionId}': {
    get: {
      tags: [GAME],
      summary: 'Which questions about the annotations of a recording are answered',
      parameters: [SESSION_ID],
      responses: { '200': jsonResponse('Answered questions.', { type: 'object', properties: { answered: { type: 'array', items: { type: 'object', properties: { annotationId: UUID_STRING, question: QUESTION } } } } }), ...ACCESS_ERRORS },
    },
    post: {
      tags: [GAME],
      summary: 'Answer one question',
      description: 'Changes the annotation at once and counts the points; the history records the change. event: answer yes, split (with atMs) or join (with previousId). text, mark and program: send the value that is right, changed or not. answer create makes a new event from startMs and endMs. Each question about an annotation gives points once.',
      parameters: [SESSION_ID],
      requestBody: jsonBody({ type: 'object', properties: {
        annotationId: UUID_STRING, expectedVersion: INTEGER, question: QUESTION, answer: { type: 'string', enum: ['yes', 'split', 'join', 'create'] },
        text: STRING, mark: { type: 'string', enum: ['error', 'repair'], nullable: true }, program: STRING, atMs: INTEGER, previousId: UUID_STRING,
        layerId: { ...UUID_STRING, nullable: true }, startMs: INTEGER, endMs: INTEGER,
      } }),
      responses: { '200': jsonResponse('Points for this answer and the new score.', { type: 'object', properties: { points: INTEGER, score: SCORE } }), '400': errorResponse('Not an answer to the question.'), '409': errorResponse('Someone else changed the annotation first.'), ...ACCESS_ERRORS },
    },
  },
};
