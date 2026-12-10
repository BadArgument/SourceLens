import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { loadTask } from '../src/config.js';

async function fixture(overrides = ''): Promise<{ directory: string; config: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'code-ast-filter-'));
  const config = join(directory, 'task.yaml');
  await writeFile(config, `
version: 1
id: demo
inputs:
  paths:
    - ./project
    - ./packages/lib
recall:
  rules:
    - id: calls
      language: TypeScript
      rule:
        pattern: console.log($A)
agent:
  model:
    api: openai-completions
    baseUrl: https://example.invalid
    id: model-id
    apiKey: MODEL_API_KEY
  prompt: |
    Review the input.
    Report evidence.
  shardSize: 10
scheduler:
  concurrency: 4
schema:
  type: object
  additionalProperties: true
postprocess:
  $var: [raw]
${overrides}`);
  return { directory, config };
}

test('loadTask applies defaults and resolves paths relative to the config', async t => {
  const { directory, config } = await fixture();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const task = await loadTask(config);
  assert.deepEqual(task.inputs.paths, [resolve(directory, 'project'), resolve(directory, 'packages/lib')]);
  assert.deepEqual(task.inputs.roots, [
    { id: 'input-0', path: resolve(directory, 'project') },
    { id: 'input-1', path: resolve(directory, 'packages/lib') },
  ]);
  assert.deepEqual(task.inputs.include, ['**/*']);
  assert.deepEqual(task.inputs.exclude, ['**/.git/**', '**/node_modules/**']);
  assert.deepEqual(task.scheduler, { concurrency: 4, requestsPerMinute: 20, tokensPerMinute: 120000, maxAttempts: 3, retryDelayMs: 1000 });
  assert.deepEqual(task.postprocess, { $var: ['raw'] });
  assert.ok(!('provider' in task.agent.model));
  assert.equal(task.agent.model.api, 'openai-completions');
  assert.equal(task.agent.model.baseUrl, 'https://example.invalid');
  assert.equal(task.agent.prompt, 'Review the input.\nReport evidence.\n');
  assert.equal(task.stateDirectory, resolve(directory, '.state/demo'));
  assert.ok(!('output' in task));
  assert.ok(!('state' in task));
  assert.equal(task.agent.model.apiKey, 'MODEL_API_KEY');
});

test('loadTask requires scheduler concurrency', async t => {
  const { directory, config } = await fixture();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = await readFile(config, 'utf8');
  await writeFile(config, source.replace('scheduler:\n  concurrency: 4\n', 'scheduler: {}\n'));
  await assert.rejects(loadTask(config), /concurrency/);
});

test('loadTask rejects unknown keys and user-supplied roots', async t => {
  const unknown = await fixture('unknown: true\n');
  t.after(() => rm(unknown.directory, { recursive: true, force: true }));
  await assert.rejects(loadTask(unknown.config), /additional properties/);

  const roots = await fixture();
  t.after(() => rm(roots.directory, { recursive: true, force: true }));
  const rootsSource = await readFile(roots.config, 'utf8');
  await writeFile(roots.config, rootsSource.replace('  paths:\n    - ./project\n    - ./packages/lib\n', '  roots:\n    - { id: source, path: ./project }\n'));
  await assert.rejects(loadTask(roots.config), /Invalid task configuration/);
});

test('loadTask validates expression syntax and schemas', async t => {
  const badOperator = await fixture();
  t.after(() => rm(badOperator.directory, { recursive: true, force: true }));
  const operatorSource = await readFile(badOperator.config, 'utf8');
  await writeFile(badOperator.config, operatorSource.replace('$var: [raw]', '$unknown: [raw]'));
  await assert.rejects(loadTask(badOperator.config), /unknown|unsupported/i);

  const badArity = await fixture();
  t.after(() => rm(badArity.directory, { recursive: true, force: true }));
  const aritySource = await readFile(badArity.config, 'utf8');
  await writeFile(badArity.config, aritySource.replace('$var: [raw]', '$fold: [[], null]'));
  await assert.rejects(loadTask(badArity.config), /fold|arity|argument/i);

  const badSchema = await fixture();
  t.after(() => rm(badSchema.directory, { recursive: true, force: true }));
  const schemaSource = await readFile(badSchema.config, 'utf8');
  await writeFile(badSchema.config, schemaSource.replace('  type: object\n  additionalProperties: true', '  type: definitely-not-a-json-schema-type'));
  await assert.rejects(loadTask(badSchema.config), /Invalid submit schema/);
});

test('loadTask requires a nonblank inline prompt and rejects promptFile', async t => {
  for (const replacement of ['  prompt: ""', '  prompt: "   "', '  promptFile: ./prompt.md', '']) {
    const { directory, config } = await fixture();
    t.after(() => rm(directory, { recursive: true, force: true }));
    const source = await readFile(config, 'utf8');
    await writeFile(config, source.replace('  prompt: |\n    Review the input.\n    Report evidence.', replacement));
    await assert.rejects(loadTask(config), /Invalid task configuration/);
  }
});

test('loadTask preserves literal prompt text without expanding environment variables', async t => {
  const { directory, config } = await fixture();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = await readFile(config, 'utf8');
  await writeFile(config, source.replace('Review the input.', '${PROMPT}'));
  assert.equal((await loadTask(config)).agent.prompt, '${PROMPT}\nReport evidence.\n');
});


test('loadTask rejects output and state configuration', async t => {
  for (const key of ['output', 'state', 'stateDirectory']) {
    const { directory, config } = await fixture(`${key}: {}\n`);
    t.after(() => rm(directory, { recursive: true, force: true }));
    await assert.rejects(loadTask(config), /additional properties/);
  }
});


test('loadTask rejects obsolete model provider configuration', async t => {
  const { directory, config } = await fixture();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = await readFile(config, 'utf8');
  await writeFile(config, source.replace('  model:', '  model:\n    provider: custom'));
  await assert.rejects(loadTask(config), /additional properties/);
});


test('loadTask rejects obsolete hit wrapper', async t => {
  const { directory, config } = await fixture('hit: {schema: {type: object}}\n');
  t.after(() => rm(directory, { recursive: true, force: true }));
  await assert.rejects(loadTask(config), /additional properties/);
});

test('loadTask reads literal inline apiKey and rejects empty or obsolete key settings', async t => {
  const { directory, config } = await fixture();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = await readFile(config, 'utf8');
  await writeFile(config, source.replace('apiKey: MODEL_API_KEY', 'apiKey: "${LOCAL_KEY}"'));
  assert.equal((await loadTask(config)).agent.model.apiKey, '${LOCAL_KEY}');
  for (const replacement of ['apiKey: ""', 'apiKey: "   "', 'apiKeyEnv: MODEL_API_KEY']) {
    await writeFile(config, source.replace('apiKey: MODEL_API_KEY', replacement));
    await assert.rejects(loadTask(config), /Invalid task configuration/);
  }
});
