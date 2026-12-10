import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { recall } from '../src/recall.js';
import { taskFixture } from './fixtures/task.js';
import { loadTask } from '../src/config.js';

test('Python generator recall and multiple rules merge into indexes without source text', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'recall-python-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'source'));
  await writeFile(join(directory, 'source', 'generate.py'), 'FIELDS = ["author_id"]\ncommon_info(FIELDS)\n');
  await writeFile(join(directory, 'source', '.env'), 'CommonInfo secret');
  await writeFile(join(directory, 'prompt.md'), 'Check indexes');
  const config = join(directory, 'task.json');
  await writeFile(config, JSON.stringify({ version: 1, id: 'python', inputs: { paths: ['./source'], include: ['**/*'] },
    recall: { rules: ['first', 'second'].map(id => ({ id, language: 'Python', include: ['**/*.py'], rule: { all: [{ kind: 'module' }, { regex: 'common_info' }] } })) },
    agent: { model: { api: 'openai-completions', baseUrl: 'unused', id: 'mock', apiKey: 'KEY' }, prompt: 'Review candidates.', shardSize: 20 },
    schema: { type: 'object' }, scheduler: { concurrency: 1 }, postprocess: { $var: ['raw'] },
  }));
  const result = await recall(await loadTask(config));
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].matches.length, 2);
  assert.equal(result.candidates[0].file, 'generate.py');
  assert.ok(!JSON.stringify(result.candidates).includes('FIELDS'));
  assert.ok(result.coverage.skipped.some(file => file.file === '.env'));
});

test('full recall includes keyword-free, empty and configuration files and records binary exclusions', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'recall-all-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'source'));
  for (const [file, text] of [['alias.inc', 'using Record = ExternalType;'], ['config.json', '{"fields":["author_id"]}'], ['empty', ''], ['binary', '\0payload']]) {
    await writeFile(join(directory, 'source', file), text);
  }
  const config = join(directory, 'task.json');
  await writeFile(config, JSON.stringify({ version: 1, id: 'all', inputs: { paths: ['./source'] }, recall: { mode: 'all' },
    agent: { model: { api: 'openai-completions', baseUrl: 'unused', id: 'mock', apiKey: 'KEY' }, prompt: 'Review.', shardSize: 8 },
    schema: { type: 'object' }, scheduler: { concurrency: 8 }, postprocess: { $var: ['raw'] } }));
  const task = await loadTask(config);
  const result = await recall(task);
  assert.deepEqual(result.candidates.map(candidate => candidate.file), ['alias.inc', 'config.json', 'empty']);
  assert.equal(result.coverage.scanned, 4);
  assert.ok(result.coverage.skipped.some(entry => entry.file === 'binary' && entry.reason.includes('binary')));
  assert.ok(result.candidates.every(candidate => candidate.matches[0].startLine === 1));
  const { symlink } = await import('node:fs/promises');
  await symlink('alias.inc', join(directory, 'source', 'linked'));
  await assert.rejects(recall(task), /symlink/);
});

test('structural rules exclude unrelated calls and detect named or aliased consumers', async t => {
  const { task } = await taskFixture(t, {
    'unrelated.cpp': 'int read(const Other& value) { return value.id(); }',
    'unrelated.py': 'fields = [name for name in SPECS]\nresult = fetch(request, fields=fields)\n',
    'alias.py': 'from fixture_ops import read_fields as fetch\nresult = fetch(request, fields=fields)\n',
    'consumer.py': 'result = read_fields(request, fields=names)\n',
    'dag.json': '{"nodes":[{"op":"RecordReader","attrs":{"fields":["id"]}}]}',
  });
  const result = await recall(task);
  assert.deepEqual(result.candidates.map(candidate => candidate.file), ['alias.py', 'consumer.py', 'dag.json']);
  assert.ok(result.candidates.find(candidate => candidate.file === 'alias.py')?.matches.some(match => match.ruleId.endsWith('/python-consumer-import')));
});

test('structural rules cover mock consumer entry points across languages', async t => {
  const { task } = await taskFixture(t, {
    'dsl/source.py': 'from fixture_ops import read_fields\nvalue = read_fields(request, fields=["id"])\n',
    'src/reader.cpp': 'int read(const RecordMessage& message) { return message.id(); }',
    'src/reader.h': 'class Reader { RecordMessage* message; };',
  });
  const result = await recall(task);
  assert.deepEqual(result.candidates.map(candidate => candidate.file), ['dsl/source.py', 'src/reader.cpp', 'src/reader.h']);
  assert.ok(result.candidates[0].matches.some(match => match.ruleId.endsWith('/python-consumer-call')));
  assert.ok(result.candidates[0].matches.some(match => match.ruleId.endsWith('/python-consumer-import')));
  assert.ok(result.candidates[1].matches.some(match => match.ruleId.endsWith('/cpp-message-type')));
});
