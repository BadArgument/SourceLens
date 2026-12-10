import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AssistantMessage, Context } from '@earendil-works/pi-ai';
import { loadTask } from '../src/config.js';
import { recallStage, reviewStage, exportStage } from '../src/pipeline.js';
import type { AgentClient } from '../src/agent.js';

async function fixture(): Promise<{ directory: string; config: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'pipeline-test-'));
  await mkdir(join(directory, 'source'));
  await writeFile(join(directory, 'source', 'a.cpp'), 'void a() { CommonInfo item; }\n');
  await writeFile(join(directory, 'source', 'b.h'), 'struct CommonInfo {};\n');
  await writeFile(join(directory, 'source', 'ignore.cpp'), 'void irrelevant() {}\n');
  const config = join(directory, 'task.json');
  await writeFile(config, JSON.stringify({ version: 1, id: 'integration',
    inputs: { paths: ['./source'], include: ['**/*.cpp', '**/*.h'] },
    recall: { rules: [{ id: 'common-info', language: 'Cpp', rule: { all: [{ kind: 'translation_unit' }, { regex: 'CommonInfo' }] } }] },
    agent: { model: { api: 'openai-completions', baseUrl: 'unused', id: 'mock', apiKey: 'NO_NETWORK' }, prompt: 'Report only verified hits.', shardSize: 1 },
    schema: { type: 'object', required: ['name'], additionalProperties: false, properties: { name: { type: 'string' } } },
    scheduler: { concurrency: 2, requestsPerMinute: 100, tokensPerMinute: 100000, maxAttempts: 2, retryDelayMs: 0 },
    postprocess: { names: { $sort: [{ $unique: [{ $map: [{ $var: ['raw'] }, { $fn: [['item'], { $get: [{ $var: ['item'] }, 'name'] }] }] }] }] } },
  }));
  return { directory, config };
}
const reply = (items: unknown[]): AssistantMessage => ({ role: 'assistant',
  content: [{ type: 'toolCall', id: 'submit', name: 'submit', arguments: { items } }],
  api: 'test', provider: 'test', model: 'mock', stopReason: 'toolUse', timestamp: Date.now(),
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});
function filename(context: Context): string {
  assert.ok(context.systemPrompt?.startsWith('Framework analysis instructions:'));
  assert.ok(context.systemPrompt?.includes('Return results exclusively by calling submit'));
  assert.ok(context.systemPrompt?.endsWith('Task-specific analysis instructions:\nReport only verified hits.'));
  const message = context.messages[0];
  assert.equal(message.role, 'user');
  assert.equal(typeof message.content, 'string');
  const text = message.content as string;
  assert.doesNotMatch(text, /void a\(\)/);
  const indexes = text.split('Candidate files and line ranges:\n')[1].split('\n');
  assert.equal(indexes.length, 1);
  const match = /^(.+):(\d+-\d+(?:, \d+-\d+)*)$/.exec(indexes[0]);
  assert.ok(match);
  return match[1].split('/').at(-1)!;
}

test('real ast-grep recalls C++ headers; independent batches submit and JSON template applies', async t => {
  const data = await fixture(); t.after(() => rm(data.directory, { recursive: true, force: true }));
  const task = await loadTask(data.config);
  assert.equal(await recallStage(task), 2);
  const client: AgentClient = { complete: async context => reply([{ name: filename(context) }]) };
  const results = await reviewStage(task, { client });
  assert.deepEqual(results.map(result => result.status), ['submitted', 'submitted']);
  assert.deepEqual(await exportStage(task), { names: ['a.cpp', 'b.h'] });
  await assert.rejects(readFile(join(data.directory, 'output.json')), /ENOENT/);
  const javascript = await readFile(join(task.stateDirectory, 'postprocess.js'), 'utf8');
  assert.match(javascript, /^export default/);
  const cli = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'export', data.config], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout), { names: ['a.cpp', 'b.h'] });
  const npm = spawnSync('npm', ['run', 'dev', '--', 'export', data.config], { encoding: 'utf8', env: { ...process.env, npm_config_loglevel: '' } });
  assert.equal(npm.status, 0, npm.stderr);
  assert.deepEqual(JSON.parse(npm.stdout), { names: ['a.cpp', 'b.h'] });
  assert.match(cli.stderr, /postprocess \[.*\] 1\/1 100%.*done/);
  assert.ok(!cli.stderr.includes(String.fromCharCode(27)));
  await assert.rejects(readFile(join(task.stateDirectory, 'output.preview.json')), /ENOENT/);
  let requests = 0;
  await reviewStage(task, { client: { complete: async () => { requests++; throw new Error('cache should be reused'); } } });
  assert.equal(requests, 0);
});

test('failed batches do not block other work, exhaust bounded retries, then resume without redoing success', async t => {
  const data = await fixture(); t.after(() => rm(data.directory, { recursive: true, force: true }));
  const task = await loadTask(data.config); await recallStage(task);
  const counts = new Map<string, number>();
  const client: AgentClient = { complete: async context => {
    const file = filename(context); counts.set(file, (counts.get(file) ?? 0) + 1);
    if (file === 'a.cpp') throw new Error('simulated failure');
    return reply([{ name: file }]);
  } };
  const results = await reviewStage(task, { client });
  assert.equal(results.filter(result => result.status === 'failed').length, 1);
  assert.equal(counts.get('a.cpp'), 2); assert.equal(counts.get('b.h'), 1);
  await assert.rejects(exportStage(task), /Incomplete batches/);
  const restarted: string[] = [];
  await reviewStage(task, { client: { complete: async context => {
    const file = filename(context); restarted.push(file); return reply([{ name: file }]);
  } } });
  assert.deepEqual(restarted, ['a.cpp']);
  assert.deepEqual(await exportStage(task), { names: ['a.cpp', 'b.h'] });
});

test('a batch without submit fails and is resubmitted instead of accepting text', async t => {
  const data = await fixture(); t.after(() => rm(data.directory, { recursive: true, force: true }));
  const task = await loadTask(data.config); await recallStage(task);
  const calls = new Map<string, number>();
  const results = await reviewStage(task, { client: { complete: async context => {
    const file = filename(context);
    const attempt = (calls.get(file) ?? 0) + 1; calls.set(file, attempt);
    if (file === 'a.cpp' && attempt === 1) {
      return { ...reply([]), stopReason: 'stop', content: [{ type: 'text', text: 'Finished without submitting.' }] };
    }
    return reply([{ name: file }]);
  } } });
  assert.equal(calls.get('a.cpp'), 2);
  assert.equal(calls.get('b.h'), 1);
  assert.ok(results.every(result => result.status === 'submitted'));
  assert.deepEqual(await exportStage(task), { names: ['a.cpp', 'b.h'] });
});

test('source or task changes invalidate export instead of writing stale results', async t => {
  const data = await fixture(); t.after(() => rm(data.directory, { recursive: true, force: true }));
  const task = await loadTask(data.config); await recallStage(task);
  await reviewStage(task, { client: { complete: async context => reply([{ name: filename(context) }]) } });
  await writeFile(join(data.directory, 'source', 'a.cpp'), 'void changed() {}\n');
  await assert.rejects(exportStage(task), /Input changed/);
});


test('changing the inline prompt invalidates previously submitted batches', async t => {
  const data = await fixture(); t.after(() => rm(data.directory, { recursive: true, force: true }));
  const task = await loadTask(data.config);
  await recallStage(task);
  await reviewStage(task, { client: { complete: async () => reply([{ name: 'verified' }]) } });
  task.agent.prompt += '\nRequire additional evidence.';
  await assert.rejects(exportStage(task), /Review configuration changed/);
});

test('full recall invalidates results when a new keyword-free file is added', async t => {
  const data = await fixture(); t.after(() => rm(data.directory, { recursive: true, force: true }));
  const task = await loadTask(data.config);
  task.recall = { mode: 'all', rules: [] };
  await recallStage(task);
  await reviewStage(task, { client: { complete: async () => reply([]) } });
  await writeFile(join(data.directory, 'source', 'new.cpp'), 'int value = 0;');
  await assert.rejects(exportStage(task), /inventory changed/);
});

test('early stop without submit exhausts retries and persists a failed batch', async t => {
  const data = await fixture(); t.after(() => rm(data.directory, { recursive: true, force: true }));
  const task = await loadTask(data.config);
  await recallStage(task);
  const counts = new Map<string, number>();
  const results = await reviewStage(task, { client: { complete: async context => {
    const file = filename(context);
    counts.set(file, (counts.get(file) ?? 0) + 1);
    if (file === 'a.cpp') return { ...reply([]), stopReason: 'stop', content: [{ type: 'text', text: 'Done.' }] };
    return reply([]);
  } } });
  assert.equal(counts.get('a.cpp'), task.scheduler.maxAttempts);
  assert.equal(counts.get('b.h'), 1);
  const failed = results.find(result => result.status === 'failed');
  assert.ok(failed);
  assert.equal(failed.attempts, task.scheduler.maxAttempts);
  assert.match(failed.error ?? '', /did not call submit/);
  const saved = JSON.parse(await readFile(join(task.stateDirectory, 'batches', `${failed.id}.json`), 'utf8'));
  assert.equal(saved.status, 'failed');
  assert.equal(saved.attempts, task.scheduler.maxAttempts);
  await assert.rejects(exportStage(task), /Incomplete batches/);
});

test('review progress reports batches, successful documents and generated items including resumed results', async t => {
  const data = await fixture(); t.after(() => rm(data.directory, { recursive: true, force: true }));
  const task = await loadTask(data.config);
  await recallStage(task);
  const events: import('../src/progress.js').Progress[] = [];
  await reviewStage(task, { onProgress: progress => events.push(progress),
    client: { complete: async () => reply([{ name: 'field' }]) } });
  assert.equal(events.at(-1)?.completed, 2);
  assert.equal(events.at(-1)?.documents, 2);
  assert.equal(events.at(-1)?.totalDocuments, 2);
  assert.equal(events.at(-1)?.items, 2);
  const resumed: import('../src/progress.js').Progress[] = [];
  await reviewStage(task, { onProgress: progress => resumed.push(progress),
    client: { complete: async () => { throw new Error('cache should be used'); } } });
  assert.equal(resumed.at(-1)?.documents, 2);
  assert.equal(resumed.at(-1)?.items, 2);
});

test('disabled cache ignores successful cached batches and regenerates items', async t => {
  const data = await fixture(); t.after(() => rm(data.directory, { recursive: true, force: true }));
  const task = await loadTask(data.config);
  await recallStage(task);
  await reviewStage(task, { client: { complete: async () => reply([{ name: 'cached' }]) } });
  let calls = 0;
  await reviewStage(task, { cache: false, client: { complete: async () => { calls++; return reply([{ name: 'fresh' }]); } } });
  assert.equal(calls, 2);
  assert.deepEqual(await exportStage(task), { names: ['fresh'] });
});
