import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fetchAnnotationInferencePage, fetchInferencePage, InspectorFetchError, thinkingText } from '../app/lib/editor/inference-inspector-client.ts';

const session = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const annotation = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const trace = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const group = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
function payload() {
  return {
    sessionId: session, annotationId: annotation, origin: 'ai', aiJobId: null, aiEventIndex: 2,
    model1: { page: 0, pageSize: 5, hasMore: false, nextPage: null, attempts: [{
      id: trace, requestGroupId: group, attemptNo: 2, eventIndex: 2, chunkIndex: null,
      backend: 'llamacpp', model: 'synthetic', status: 'failed',
      promptText: 'EXACT PRIVATE PROMPT', reasoningText: null, answerText: 'partial',
      promptTokens: 123, reasoningTokens: null, completionTokens: 9, totalTokens: 132,
      finishReason: 'length', thinkingEnabled: false, requestSettings: { max_tokens: 2000 },
      responseUsage: { prompt_tokens: 123 }, errorText: 'private error',
      startedAt: '2026-01-01T10:00:00Z', finishedAt: null,
    }] },
  };
}
function reply(body: unknown = payload(), status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

test('safe same-origin GET and exact prompt', async () => {
  let url = ''; let init: RequestInit = {};
  const fetchMock = (async (input: string, options: RequestInit) => {
    url = input; init = options; return reply();
  }) as unknown as typeof fetch;
  const result = await fetchAnnotationInferencePage(session, annotation, 0, undefined, fetchMock);
  assert.equal(url, `/api/terminal-sessions/${session}/annotations/${annotation}/inference?page=0&model=model1`);
  assert.equal(init.credentials, 'same-origin');
  assert.equal(init.cache, 'no-store');
  assert.equal(init.redirect, 'error');
  assert.equal(result.model1?.attempts[0].promptText, 'EXACT PRIVATE PROMPT');
  assert.equal(result.model1?.attempts[0].reasoningText, null);
});

test('Model 0 is asked for by name and must be what comes back', async () => {
  let url = '';
  const { model1, ...rest } = payload();
  const answer = (body: unknown) => (async (input: string) => {
    url = input; return reply(body);
  }) as unknown as typeof fetch;
  const model0 = { ...model1, attempts: [{ ...model1.attempts[0], eventIndex: null, chunkIndex: 3 }] };

  const result = await fetchAnnotationInferencePage(session, annotation, 0, undefined, answer({ ...rest, model0 }), 'model0');
  assert.match(url, /\?page=0&model=model0$/);
  assert.equal(result.model0?.attempts[0].chunkIndex, 3);

  await assert.rejects(
    fetchAnnotationInferencePage(session, annotation, 0, undefined, answer(payload()), 'model0'),
    InspectorFetchError,
  );
});

test('the inspector offers both models and is in English', () => {
  const ui = readFileSync(new URL('../app/components/editor/InferenceInspector.tsx',import.meta.url),'utf8');
  assert.match(ui, /id: 'model0'/);
  assert.match(ui, /id: 'model1'/);
  assert.doesNotMatch(ui, /[äöüß]|Antwort|Modell/);
});

test('bad IDs and pages fail before HTTP', async () => {
  let calls = 0;
  const mock = (async () => { calls++; return reply(); }) as unknown as typeof fetch;
  for (const [id, page] of [['../other',0],[session,-1],[session,1000],[session,1.5]] as const) {
    await assert.rejects(fetchAnnotationInferencePage(id, annotation, page, undefined, mock), InspectorFetchError);
  }
  assert.equal(calls,0);
});

test('401/403/404 are access failures with no private body', async () => {
  for (const status of [401,403,404]) {
    await assert.rejects(
      fetchAnnotationInferencePage(session, annotation, 0, undefined, (async () => reply({},status)) as unknown as typeof fetch),
      (e: unknown) => e instanceof InspectorFetchError && e.kind === 'access',
    );
  }
});

test('HTTP 500 never reflects private response', async () => {
  await assert.rejects(
    fetchAnnotationInferencePage(session, annotation, 0, undefined,
      (async () => new Response('PRIVATE SECRET', { status: 500 })) as unknown as typeof fetch),
    (e: unknown) => e instanceof InspectorFetchError && !e.message.includes('PRIVATE'),
  );
});

test('reject mismatched annotation and six attempts', async () => {
  const wrong = payload(); wrong.annotationId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  await assert.rejects(fetchAnnotationInferencePage(session, annotation, 0, undefined, (async () => reply(wrong)) as unknown as typeof fetch), InspectorFetchError);
  const six = payload();
  six.model1.attempts = Array.from({ length: 6 }, () => payload().model1.attempts[0]);
  await assert.rejects(fetchAnnotationInferencePage(session, annotation, 0, undefined, (async () => reply(six)) as unknown as typeof fetch), InspectorFetchError);
});

test('a running job is asked for by job and event, and must be what comes back', async () => {
  let url = '';
  const live = { ...payload(), annotationId: null, aiJobId: trace, aiEventIndex: 2 };
  const answer = (async (input: string) => { url = input; return reply(live); }) as unknown as typeof fetch;
  const page = await fetchInferencePage({ jobId: trace, eventIndex: 2 }, 0, undefined, 'model1', answer);
  assert.equal(url, `/api/terminal-session-jobs/${trace}/inference?event=2&page=0&model=model1`);
  assert.equal(page.model1?.attempts.length, 1);
  await assert.rejects(fetchInferencePage({ jobId: trace, eventIndex: 3 }, 0, undefined, 'model1', answer), InspectorFetchError);
  await assert.rejects(fetchInferencePage({ jobId: '../x', eventIndex: 2 }, 0, undefined, 'model1', answer), InspectorFetchError);
});

test('thinking that is missing is explained', () => {
  const attempt = payload().model1.attempts[0];
  assert.match(thinkingText(attempt), /was off/);
  assert.match(thinkingText({ ...attempt, thinkingEnabled: true }), /No thinking available/);
  assert.equal(thinkingText({ ...attempt, reasoningText: 'Because' } as unknown as typeof attempt), 'Because');
  assert.equal(thinkingText({ ...attempt, answerText: '<think>Hm.</think>\n{}' }), 'Hm.');
});

test('reject non-JSON and invalid JSON', async () => {
  await assert.rejects(fetchAnnotationInferencePage(session, annotation, 0, undefined,
    (async () => new Response('text', { headers: { 'Content-Type':'text/plain' } })) as unknown as typeof fetch), InspectorFetchError);
  await assert.rejects(fetchAnnotationInferencePage(session, annotation, 0, undefined,
    (async () => new Response('{bad', { headers: { 'Content-Type':'application/json' } })) as unknown as typeof fetch), InspectorFetchError);
});

test('reject incomplete attempt and wrong cursor', async () => {
  const bad = payload(); bad.model1.attempts[0].promptText = null as unknown as string;
  await assert.rejects(fetchAnnotationInferencePage(session, annotation, 0, undefined, (async () => reply(bad)) as unknown as typeof fetch), InspectorFetchError);
  const cursor = payload(); cursor.model1.hasMore = true;
  await assert.rejects(fetchAnnotationInferencePage(session, annotation, 0, undefined, (async () => reply(cursor)) as unknown as typeof fetch), InspectorFetchError);
});

test('abort signal propagates cancellation', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(fetchAnnotationInferencePage(session, annotation, 0, controller.signal,
    (async () => { throw new DOMException('Aborted','AbortError'); }) as unknown as typeof fetch),
    (e: unknown) => e instanceof DOMException && e.name === 'AbortError');
});

test('Inspector has three tabs, retry and unavailable-thinking states', () => {
  const ui = readFileSync(new URL('../app/components/editor/InferenceInspector.tsx',import.meta.url),'utf8');
  assert.match(ui, /\['prompt', 'Prompt'\]/);
  assert.match(ui, /\['thinking', 'Thinking'\]/);
  assert.match(ui, /\['answer', 'Answer'\]/);
  assert.match(ui, /Try again/);
  assert.match(ui, /controller\.abort\(\)/);
});

test('annotation selection and session ID are connected', () => {
  const form = readFileSync(new URL('../app/components/editor/AnnotationForm.tsx',import.meta.url),'utf8');
  const view = readFileSync(new URL('../app/components/editor/SessionEditorView.tsx',import.meta.url),'utf8');
  assert.match(form, /annotation\.origin === 'ai'/);
  assert.match(form, /<AnnotationInference\b/);
  assert.match(form, /source=\{\{ sessionId, annotationId: annotation\.id \}\}/);
  assert.match(view, /<AnnotationForm\s+sessionId=\{session\.id\}/);
});
