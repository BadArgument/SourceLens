import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { stringify } from 'yaml';
import { loadTask } from '../src/config.js';
import { recall } from '../src/recall.js';
import { taskFixture } from './fixtures/task.js';

test('single-file mock task loads its embedded stages', async t => {
  const { task } = await taskFixture(t);
  assert.equal(task.recall.sources?.[0].type, 'ast-grep');
  assert.ok(task.agent.prompt.trim());
  assert.ok(task.schema);
  assert.ok(task.postprocess);
  await assert.rejects(recall(task, undefined, []), /Unsupported recall source/);
});

test('multiple sources merge mock file candidates and retain source identifiers', async t => {
  const { task } = await taskFixture(t);
  const source = task.recall.sources![0];
  task.recall.sources = [{ ...source, id: 'first' }, { ...source, id: 'second' }];
  const result = await recall(task);
  assert.equal(result.candidates.length, 1);
  for (const candidate of result.candidates) {
    assert.ok(candidate.matches.some(match => match.ruleId.startsWith('first/')));
    assert.ok(candidate.matches.some(match => match.ruleId.startsWith('second/')));
  }
});

test('mock YAML groups inputs and review settings in their stage modules', async t => {
  const { document, config } = await taskFixture(t);
  assert.ok(document.recall.inputs && document.recall.sources);
  assert.ok(document.review.agent && document.review.schema && document.review.scheduler);
  assert.ok(!('inputs' in document) && !('agent' in document) && !('schema' in document) && !('scheduler' in document));
  await writeFile(config, stringify({ ...document, agent: document.review.agent }));
  await assert.rejects(loadTask(config), /additional properties/);
  const review = { agent: document.review.agent, scheduler: document.review.scheduler };
  await writeFile(config, stringify({ ...document, review }));
  await assert.rejects(loadTask(config), /required property 'schema'/);
});
