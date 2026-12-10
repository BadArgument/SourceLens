import test from 'node:test';
import assert from 'node:assert/strict';
import { startArgs } from '../src/start.js';

test('npm start requires an explicit task file', () => {
  assert.throws(() => startArgs([]), /Usage:/);
  assert.throws(() => startArgs(['--no-cache']), /Usage:/);
});

test('npm start accepts a positional config file', () => {
  assert.deepEqual(startArgs(['predict.yaml']), ['run', 'predict.yaml']);
});

test('npm start selects the positional config with and without the argument separator', async t => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const directory = await mkdtemp(join(tmpdir(), 'npm-start-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = join(directory, 'invalid.yaml');
  await writeFile(config, '{}');
  for (const args of [['start', config], ['start', '--', config]]) {
    const result = spawnSync('npm', args, { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid task configuration/);
    assert.doesNotMatch(result.stderr, /Unknown CLI argument/);
    assert.equal(result.stdout, '');
  }
});

test('npm start forwards no-cache without a resume option', () => {
  assert.deepEqual(startArgs(['predict.yaml', '--no-cache']), ['run', 'predict.yaml', '--no-cache']);

});


test('npm start without a task fails with usage and no stdout', async () => {
  const { spawnSync } = await import('node:child_process');
  const result = spawnSync('npm', ['start'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Usage: npm start <task.yaml>/);
  assert.equal(result.stdout, '');
});
