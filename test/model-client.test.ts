import test from 'node:test';
import assert from 'node:assert/strict';
import { taskFixture } from './fixtures/task.js';
import { createReviewConfig } from '../src/config/review.js';
import { resolveModel } from '../src/model-client.js';

test('full model metadata is validated and preserved without credentials', async t => {
  const { task } = await taskFixture(t);
  const model = { ...task.agent.model, name: 'Fixture model', type: 'chat' as const,
    contextWindow: 272000, maxTokens: 16384, reasoning: true, input: ['text', 'image'] as ('text' | 'image')[],
    headers: { 'X-Fixture': 'test' },
    thinkingLevelMap: { off: null, high: 'high' }, promptCache: { short: 300 },
    inputLimits: { maxRequestBytes: 1000000 }, samplingParams: { top_p: 0.9 },
    samplingParamsByThinkingLevel: { high: { temperature: 0.5 } }, compat: { supportsStrictMode: true } };
  const input = { agent: { ...task.agent, model, request: { reasoning: 'high', temperature: 0.5, cacheRetention: 'short' } },
    schema: task.schema, scheduler: task.scheduler };
  const review = createReviewConfig().read(input, { base: '.' });
  const resolved = resolveModel(review.agent.model);
  assert.equal(resolved.name, model.name);
  assert.equal(resolved.maxTokens, 16384);
  assert.equal(resolved.contextWindow, 272000);
  assert.deepEqual(resolved.compat, model.compat);
  assert.deepEqual(resolved.input, model.input);
  assert.deepEqual(resolved.headers, model.headers);
  assert.deepEqual(review.agent.request, input.agent.request);
  assert.ok(!('apiKey' in resolved));
  for (const invalid of [{ maxTokens: 0 }, { contextWindow: -1 }, { input: ['audio'] }, { headers: { test: 1 } }]) {
    assert.throws(() => createReviewConfig().read({ ...input, agent: { ...input.agent, model: { ...model, ...invalid } } }, { base: '.' }), /Invalid task configuration/);
  }
});

test('minimal model configuration retains backward-compatible defaults', async t => {
  const { task } = await taskFixture(t);
  const model = resolveModel(task.agent.model);
  assert.equal(model.name, task.agent.model.id);
  assert.equal(model.maxTokens, 4096);
  assert.equal(model.contextWindow, 128000);
  assert.equal(model.reasoning, false);
});
