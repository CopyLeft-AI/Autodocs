import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const source = new URL('../app/lib/server/recordings/analysis-options.ts', import.meta.url);
const dialog = new URL('../app/components/AnalysisDialog.tsx', import.meta.url);
const tmp = mkdtempSync(join(tmpdir(), 'autodocs-allow-thinking-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

let text = readFileSync(source, 'utf8');
for (const from of [
  "from '@/app/lib/server/ml-jobs'",
  "from '@/app/lib/server/permissions'",
  "from '@/app/lib/server/processing-mode'",
  "from './errors'",
]) {
  assert.equal(text.split(from).length - 1, 1, `Import changed: ${from}`);
  text = text.replace(from, "from './mocks.mjs'");
}
writeFileSync(join(tmp, 'options.ts'), text);
writeFileSync(join(tmp, 'mocks.mjs'), `
export class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export function readMlConfig() { throw new Error('not called'); }
export function getPermissions() { throw new Error('not called'); }
export function isLocalCpuJobsEnabled() { throw new Error('not called'); }
`);
const options = await import(pathToFileURL(join(tmp, 'options.ts')).href);
const choices = {
  canUseAnyModel: false,
  boundaries: { backend: 'llamacpp', defaultModel: 'm0', models: ['m0'] },
  annotate: { backend: 'llamacpp', defaultModel: 'm1', models: ['m1'] },
};

test('unchecked option passes false through Next.js validation', () => {
  assert.equal(options.checkAnalysisOptions({ allowThinking: false }, choices).allowThinking, false);
});
test('checked option passes true through Next.js validation', () => {
  assert.equal(options.checkAnalysisOptions({ allowThinking: true }, choices).allowThinking, true);
});
test('legacy jobs without the field still validate', () => {
  assert.equal(options.checkAnalysisOptions({}, choices).allowThinking, undefined);
});
test('invalid non-booleans fail closed', () => {
  for (const invalid of ['true', 1, null, [], {}]) {
    assert.throws(
      () => options.checkAnalysisOptions({ allowThinking: invalid }, choices),
      (error: unknown) => error instanceof Error && (error as {status?: number}).status === 400,
    );
  }
});
test('no caller-controlled budget or server address is forwarded', () => {
  const result = options.checkAnalysisOptions({
    allowThinking: true,
    thinkingBudgetModel0: 999999,
    thinkingBudgetModel1: 999999,
    baseUrl: 'https://malicious.example',
    apiKey: 'secret',
  }, choices);
  assert.deepEqual(result, { allowThinking: true });
});
test('existing dialog has an unchecked checkbox and sends its value', () => {
  const code = readFileSync(dialog, 'utf8');
  assert.match(code, /\[allowThinking, setAllowThinking\] = useState\(false\)/);
  assert.match(code, /type="checkbox" checked=\{allowThinking\}/);
  assert.match(code, /const options: AnalysisOptions = \{\s*allowThinking,/);
  // llama.cpp does not read the effort, so the dialog offers it only for Ollama.
  assert.match(code, /hasEffort = choices\?\.annotate\.backend === 'ollama'/);
  assert.match(code, /\{hasEffort && \(/);
});
