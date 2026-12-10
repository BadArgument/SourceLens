import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AssistantMessage, Context, JsonObject, ToolCall } from '@earendil-works/pi-ai';
import { runAgent, type AgentClient, type AgentRequestOptions } from '../src/agent.js';
import type { Candidate, Task } from '../src/types.js';

const usage = {
  input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function call(id: string, name: string, arguments_: JsonObject): ToolCall {
  return { type: 'toolCall', id, name, arguments: arguments_ };
}

function reply(content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason'] = 'toolUse'): AssistantMessage {
  return { role: 'assistant', content, api: 'mock', provider: 'mock', model: 'mock', usage, stopReason, timestamp: Date.now() };
}

class Client implements AgentClient {
  readonly contexts: Context[] = [];
  private index = 0;
  constructor(private readonly replies: AssistantMessage[]) {}
  async complete(context: Context, _options: AgentRequestOptions): Promise<AssistantMessage> {
    this.contexts.push(structuredClone(context));
    const value = this.replies[this.index++];
    if (value === undefined) throw new Error('missing mock reply');
    return value;
  }
}

async function fixture(): Promise<{ directory: string; task: Task; candidates: Candidate[] }> {
  const directory = await mkdtemp(join(tmpdir(), 'agent-test-'));
  await writeFile(join(directory, 'a.ts'), 'const secret = 1;\n');
  return {
    directory,
    task: {
      version: 1, id: 'test', inputs: { paths: [directory], roots: [{ id: 'repo', path: directory }], include: ['**/*'], exclude: [] },
      recall: { rules: [] }, agent: { model: { api: 'openai-completions', baseUrl: 'local', id: 'mock', apiKey: 'MOCK_KEY' }, prompt: 'Review candidates and report evidence.', shardSize: 10 },
      schema: { type: 'object', required: ['index', 'kind'], additionalProperties: false, properties: { index: { type: 'integer', minimum: 0 }, kind: { const: 'hit' } } },
      scheduler: { concurrency: 1, requestsPerMinute: 10, tokensPerMinute: 10000, maxAttempts: 1, retryDelayMs: 0 },
      postprocess: null, stateDirectory: join(directory, '.state'),
    },
    candidates: [{ id: 'candidate', rootId: 'repo', file: 'a.ts', sourceHash: 'hash', matches: [{ ruleId: 'rule', startLine: 1, endLine: 1 }] }],
  };
}

test('runAgent exposes only candidate metadata, executes read, and accepts a validated submit', async t => {
  const data = await fixture();
  t.after(() => rm(data.directory, { recursive: true, force: true }));
  const client = new Client([
    reply([call('read-1', 'read', { rootId: 'repo', path: 'a.ts' })]),
    reply([call('submit-1', 'submit', { items: [{ index: 0, kind: 'hit' }] })]),
  ]);
  data.candidates[0].matches.push(
    { ruleId: 'second', startLine: 3, endLine: 5 },
    { ruleId: 'duplicate', startLine: 1, endLine: 1 },
  );
  const result = await runAgent(data.task, data.candidates, { client });
  assert.deepEqual(result.items, [{ index: 0, kind: 'hit' }]);
  assert.equal(result.snapshots.length, 1);
  const initial = client.contexts[0]?.messages[0];
  assert.equal(initial?.role, 'user');
  const initialText = initial?.role === 'user' && typeof initial.content === 'string' ? initial.content : '';
  assert.equal(initialText, `Candidate files and line ranges:\n${join(data.directory, 'a.ts')}:1-1, 3-5`);
  assert.doesNotMatch(initialText, /sourceHash|"matches"|"candidates"/);
  assert.doesNotMatch(initialText, /const secret/);
  const second = client.contexts[1]?.messages.at(-1);
  assert.equal(second?.role, 'toolResult');
  if (second?.role === 'toolResult') {
    assert.equal(second.toolCallId, 'read-1');
    assert.equal(second.isError, false);
    assert.match(second.content[0]?.type === 'text' ? second.content[0].text : '', /const secret/);
  }
});

test('runAgent returns invalid tool arguments as errors and allows a repaired call', async t => {
  const data = await fixture();
  t.after(() => rm(data.directory, { recursive: true, force: true }));
  const client = new Client([
    reply([call('bad', 'read', { rootId: 'repo' })]),
    reply([call('fixed', 'read', { rootId: 'repo', path: 'a.ts' })]),
    reply([call('done', 'submit', { items: [{ index: 0, kind: 'hit' }] })]),
  ]);
  const result = await runAgent(data.task, data.candidates, { client });
  assert.equal(result.items.length, 1);
  const error = client.contexts[1]?.messages.at(-1);
  assert.equal(error?.role, 'toolResult');
  if (error?.role === 'toolResult') assert.equal(error.isError, true);
});

test('runAgent validates submissions and completes on the first valid submit', async t => {
  const data = await fixture();
  t.after(() => rm(data.directory, { recursive: true, force: true }));
  await assert.rejects(runAgent(data.task, data.candidates, { client: new Client([reply([{ type: 'text', text: 'result' }], 'stop')]) }), /did not call submit/);
  for (const calls of [
    [call('one', 'submit', { items: [] }), call('two', 'submit', { items: [] })],
    [call('submit', 'submit', { items: [] }), call('read', 'read', { rootId: 'repo', path: 'a.ts' })],
  ]) {
    const client = new Client([reply(calls), reply([call('fixed', 'submit', { items: [] })])]);
    assert.deepEqual((await runAgent(data.task, data.candidates, { client })).items, []);
    assert.equal(client.contexts.length, 1);
  }
  const invalid = new Client([
    reply([call('invalid', 'submit', { items: [{ index: -1, kind: 'wrong' }] })]),
    reply([call('valid', 'submit', { items: [{ index: 0, kind: 'hit' }] })]),
  ]);
  assert.deepEqual((await runAgent(data.task, data.candidates, { client: invalid })).items, [{ index: 0, kind: 'hit' }]);
});

test('runAgent preserves ordinary tool errors without blocking subsequent submit', async t => {
  const data = await fixture();
  t.after(() => rm(data.directory, { recursive: true, force: true }));
  const client = new Client([
    reply([call('missing', 'read', { rootId: 'repo', path: 'missing.ts' })]),
    reply([call('unrelated', 'ls', { rootId: 'repo', path: '.' })]),
    reply([call('hide', 'submit', { items: [] })]),
  ]);
  assert.deepEqual((await runAgent(data.task, data.candidates, { client })).items, []);
  const error = client.contexts[2].messages.find(message => message.role === 'toolResult' && message.toolCallId === 'missing');
  assert.ok(error?.role === 'toolResult' && error.isError);
  assert.ok(!JSON.stringify(client.contexts).includes('empty submit cannot resolve a tool error'));
});

test('runAgent allows an empty submit after the same failed call is repaired', async t => {
  const data = await fixture();
  t.after(() => rm(data.directory, { recursive: true, force: true }));
  const missing = join(data.directory, 'later.ts');
  let turn = 0;
  const client: AgentClient = {
    complete: async () => {
      turn++;
      if (turn === 1) return reply([call('missing', 'read', { rootId: 'repo', path: 'later.ts' })]);
      if (turn === 2) {
        await writeFile(missing, 'created\n');
        return reply([call('fixed', 'read', { rootId: 'repo', path: 'later.ts' })]);
      }
      return reply([call('done', 'submit', { items: [] })]);
    },
  };
  assert.deepEqual((await runAgent(data.task, data.candidates, { client })).items, []);
});

test('runAgent aborts a hanging client when the external signal aborts', async t => {
  const data = await fixture();
  t.after(() => rm(data.directory, { recursive: true, force: true }));
  const controller = new AbortController();
  const client: AgentClient = { complete: async () => new Promise(() => undefined) };
  setTimeout(() => controller.abort(new Error('cancelled')), 5);
  await assert.rejects(runAgent(data.task, data.candidates, { client, signal: controller.signal }), /cancelled/);
});

test('system prompt contains the complete enforced submit contract without user duplication', async t => {
  const data = await fixture();
  t.after(() => rm(data.directory, { recursive: true, force: true }));
  data.task.agent.prompt = 'Inspect actual field usage.';
  const client = new Client([reply([call('done', 'submit', { items: [] })])]);
  await runAgent(data.task, data.candidates, { client });
  const context = client.contexts[0];
  const prompt = context.systemPrompt ?? '';
  for (const rule of ['ALL candidate', 'exclusively by calling submit', 'exactly one required property',
    'Every item must satisfy', 'at most one submit call per response', 'final tool call',
    'completes the task immediately', 'confirming there are no hits', 'unresolved tool error',
    'correct them and call submit again', 'Plain text',
    'batch will fail without a valid submit', 'takes precedence']) {
    assert.ok(prompt.includes(rule), rule);
  }
  const submit = context.tools?.find(tool => tool.name === 'submit');
  assert.ok(prompt.includes("submit tool's parameter schema"));
  assert.ok(!prompt.includes('Complete submit argument JSON Schema'));
  assert.ok(!prompt.includes(JSON.stringify(data.task.schema)));
  assert.deepEqual((submit?.parameters as { properties: { items: { items: unknown } } }).properties.items.items, data.task.schema);
  assert.ok(prompt.endsWith(data.task.agent.prompt));
});


test('invalid submit can be corrected to an empty result', async t => {
  const data = await fixture(); t.after(() => rm(data.directory, { recursive: true, force: true }));
  const client = new Client([
    reply([call('bad', 'submit', { items: 'invalid' })]),
    reply([call('fixed', 'submit', { items: [] })]),
  ]);
  assert.deepEqual((await runAgent(data.task, data.candidates, { client })).items, []);
});

test('submit schema rejects malformed arguments without coercion or property removal', async t => {
  const data = await fixture(); t.after(() => rm(data.directory, { recursive: true, force: true }));
  const invalid = [
    {}, { items: {} }, { items: [], extra: true },
    { items: [{ index: '0', kind: 'hit' }] },
    { items: [{ index: 0 }] },
    { items: [{ index: -1, kind: 'hit' }] },
    { items: [{ index: 0, kind: 'miss' }] },
    { items: [{ index: 0, kind: 'hit', extra: true }] },
  ];
  for (const args of invalid) {
    const before = JSON.stringify(args);
    const client = new Client([
      reply([call('invalid', 'submit', args)]),
      reply([call('valid', 'submit', { items: [{ index: 0, kind: 'hit' }] })]),
    ]);
    assert.deepEqual((await runAgent(data.task, data.candidates, { client })).items, [{ index: 0, kind: 'hit' }]);
    assert.equal(JSON.stringify(args), before);
    assert.ok(client.contexts[1].messages.some(message => message.role === 'toolResult' && message.toolCallId === 'invalid' && message.isError));
  }
});
