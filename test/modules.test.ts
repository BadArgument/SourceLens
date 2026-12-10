import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { taskFixture } from './fixtures/task.js';
import { reviewPlan } from '../src/review-plan.js';
import { StateStore } from '../src/state-store.js';
import { hash } from '../src/util.js';
import type { Candidate } from '../src/types.js';

test('review plans preserve checkpoint fingerprints and batch boundaries', async t => {
  const { task } = await taskFixture(t);
  task.agent.shardSize = 2;
  const candidates: Candidate[] = [0, 1, 2].map(index => ({
    id: String(index), rootId: 'repo', file: `${index}.cpp`, sourceHash: 'hash', matches: [],
  }));
  const plan = reviewPlan(task, candidates);
  const config = { prompt: task.agent.prompt, agent: task.agent, schema: task.schema, inputs: task.inputs };
  assert.equal(plan.key, hash(JSON.stringify({ candidates, ...config })));
  assert.deepEqual(plan.batches.map(batch => batch.candidates.length), [2, 1]);
  for (const batch of plan.batches) assert.equal(batch.id, hash(JSON.stringify({ indexes: batch.candidates, ...config })));
  task.agent.prompt += 'changed';
  assert.notEqual(reviewPlan(task, candidates).key, plan.key);
  assert.deepEqual(reviewPlan(task, []).batches, []);
});

test('state store preserves the existing checkpoint layout and tolerates invalid batch caches', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'state-store-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new StateStore(directory);
  assert.equal(await store.readBatch('missing'), undefined);
  await assert.rejects(store.read('missing'), /ENOENT/);
  await store.write('review-key', 'key');
  assert.equal(await store.read('review-key'), 'key');
  await store.writeBatch('batch', { status: 'submitted', items: [] });
  assert.deepEqual(await store.readBatch('batch'), { status: 'submitted', items: [] });
  await store.writePostprocess('export default () => [];');
  assert.equal(await readFile(join(directory, 'postprocess.js'), 'utf8'), 'export default () => [];');
});
