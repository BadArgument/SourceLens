import test from 'node:test';
import assert from 'node:assert/strict';
import { createRecallConfig, astGrepSourceConfig } from '../src/config/recall.js';
import { createReviewConfig, agentSchema } from '../src/config/review.js';
import { createPostprocessConfig } from '../src/config/postprocess.js';

const context = { base: '/tmp/task' };

test('recall module composes registered source schemas and rejects duplicate ids', () => {
  const module = createRecallConfig([astGrepSourceConfig]);
  const source = { id: 'code', type: 'ast-grep', rules: [{ id: 'call', language: 'Cpp', ruleFile: './rule.yaml' }] };
  const input = { inputs: { paths: ['./repo'] }, sources: [source] };
  const task = module.read(input, context);
  assert.equal(task.inputs.paths[0], '/tmp/task/repo');
  assert.equal(task.recall.sources?.[0].rules[0].ruleFile, '/tmp/task/rule.yaml');
  assert.throws(() => module.read({ ...input, sources: [source, source] }, context), /Duplicate recall source/);
  assert.throws(() => createRecallConfig([]).read(input, context), /Invalid task configuration/);
});

test('review module accepts an extended model schema and owns scheduler defaults', () => {
  const modelSchema = { ...agentSchema.properties.model,
    properties: { ...agentSchema.properties.model.properties, region: { const: 'local' } } };
  const module = createReviewConfig(modelSchema);
  const input = { agent: { model: { api: 'openai-responses', baseUrl: 'unused', id: 'test', apiKey: 'KEY', region: 'local' },
    prompt: 'Review.', shardSize: 1 }, schema: { type: 'object' }, scheduler: { concurrency: 2 } };
  assert.equal(module.read(input, context).scheduler.maxAttempts, 3);
  assert.throws(() => module.read({ ...input, agent: { ...input.agent, model: { ...input.agent.model, region: 'remote' } } }, context), /Invalid task configuration/);
});

test('transform module validates configurable shape and expression grammar', () => {
  const module = createPostprocessConfig({ type: 'object' });
  assert.deepEqual(module.read({ $var: ['raw'] }, context), { $var: ['raw'] });
  assert.throws(() => module.read([], context), /Invalid task configuration/);
  assert.throws(() => module.read({ $unknown: [] }, context), /unknown|unsupported/i);
});
