import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';
import { FileTools } from '../src/tools.js';

type Output = { content: string; rootId: string; path: string; hash: string; truncated: boolean; nextLine?: number };

async function fixture(): Promise<{ directory: string; tools: FileTools }> {
  const directory = await mkdtemp(join(tmpdir(), 'file-tools-'));
  await mkdir(join(directory, 'src'));
  await mkdir(join(directory, 'private'));
  await writeFile(join(directory, 'src', 'a.ts'), 'alpha\nbeta\nalpha two\n');
  await writeFile(join(directory, 'private', 'token.txt'), 'TOP_SECRET\n');
  await writeFile(join(directory, '.env'), 'PASSWORD=secret\n');
  return { directory, tools: new FileTools([{ id: 'repo', path: directory }], ['private/**']) };
}

async function output(tools: FileTools, name: string, args: Record<string, unknown>): Promise<Output> {
  return await tools.execute(name, args) as unknown as Output;
}

test('read uses line ranges, snapshots, and detects mutable sources', async t => {
  const { directory, tools } = await fixture();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const result = await output(tools, 'read', { rootId: 'repo', path: 'src/a.ts', offset: 2, limit: 1 });
  assert.match(result.content as string, /^beta/);
  assert.equal(result.truncated, true);
  assert.equal(result.nextLine, 3);
  assert.equal(tools.snapshots.length, 1);
  await writeFile(join(directory, 'src', 'a.ts'), 'changed\n');
  await assert.rejects(tools.verifySnapshots(), /source changed/);
  await assert.rejects(output(tools, 'read', { rootId: 'repo', path: 'src/a.ts' }), /source changed/);
});

test('allows outside paths, absolute paths, symlinks, and symlink roots', async t => {
  const { directory, tools } = await fixture();
  const outside = await mkdtemp(join(tmpdir(), 'file-tools-outside-'));
  await writeFile(join(outside, 'secret'), 'secret');
  await symlink(join(outside, 'secret'), join(directory, 'link'));
  const linkedRoot = join(tmpdir(), `file-tools-root-${Date.now()}`);
  await symlink(directory, linkedRoot);
  t.after(async () => { await rm(directory, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); await rm(linkedRoot, { force: true }); });
  assert.equal((await output(tools, 'read', { rootId: 'repo', path: relative(directory, join(outside, 'secret')) })).content, 'secret');
  assert.match((await output(tools, 'read', { rootId: 'repo', path: join(directory, 'src/a.ts') })).content, /alpha/);
  assert.equal((await output(tools, 'read', { rootId: 'repo', path: 'link' })).content, 'secret');
  const linked = new FileTools([{ id: 'repo', path: linkedRoot }], []);
  assert.match((await output(linked, 'ls', { rootId: 'repo', path: '.' })).content, /src/);
});

test('tools resolve paths from home without requiring input roots', async t => {
  const { directory } = await fixture();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tools = new FileTools([], []);
  const file = join(directory, 'src/a.ts');
  for (const path of [file, relative(homedir(), file), `~/${relative(homedir(), file)}`]) {
    const result = await output(tools, 'read', { path });
    assert.match(result.content, /alpha/);
    assert.equal(result.path, file);
  }
  assert.match((await output(tools, 'ls', { path: directory })).content, /src/);
  assert.equal((await output(tools, 'find', { path: directory, pattern: '*.ts' })).content, 'src/a.ts');
  assert.match((await output(tools, 'grep', { path: file, pattern: 'alpha' })).content, /alpha/);
  await tools.verifySnapshots();
});

test('ls, find, and grep recursively hide excluded and sensitive files', async t => {
  const { directory, tools } = await fixture();
  t.after(() => rm(directory, { recursive: true, force: true }));
  const listed = await output(tools, 'ls', { rootId: 'repo', path: '.' });
  assert.doesNotMatch(listed.content, /\.env|private/);
  const found = await output(tools, 'find', { rootId: 'repo', pattern: '*.ts' });
  assert.equal(found.content, 'src/a.ts');
  const matched = await output(tools, 'grep', { rootId: 'repo', path: '.', pattern: 'alpha', context: 0 });
  assert.match(matched.content, /src\/a\.ts:1: alpha/);
  assert.doesNotMatch(matched.content, /TOP_SECRET|PASSWORD/);
  const noHit = await output(tools, 'grep', { rootId: 'repo', path: '.', pattern: 'no such text' });
  assert.equal(noHit.content, 'No matches found');
  await assert.rejects(output(tools, 'read', { rootId: 'repo', path: '.env' }), /excluded/);
  await assert.rejects(output(tools, 'read', { rootId: 'repo', path: 'private/token.txt' }), /excluded/);
});

test('grep treats option-looking patterns as data', async t => {
  const { directory, tools } = await fixture();
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'src', 'options.txt'), '--help\n-e\n');
  const result = await output(tools, 'grep', { rootId: 'repo', path: 'src/options.txt', pattern: '--help', context: 0 });
  assert.match(result.content, /--help/);
});

test('read truncates oversized output and returns a continuation line', async t => {
  const { directory, tools } = await fixture();
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'large.txt'), Array.from({ length: 20_000 }, (_, index) => `line-${index.toString().padStart(5, '0')}`).join('\n'));
  const result = await output(tools, 'read', { rootId: 'repo', path: 'large.txt', limit: 20_000 });
  assert.equal(result.truncated, true);
  assert.ok(result.content.length <= 64 * 1024);
  assert.ok((result.nextLine ?? 0) > 1);
});

test('directory snapshots detect newly added files', async t => {
  const { directory, tools } = await fixture();
  t.after(() => rm(directory, { recursive: true, force: true }));
  await output(tools, 'find', { rootId: 'repo', path: '.', pattern: '*' });
  await writeFile(join(directory, 'new.ts'), 'new\n');
  await assert.rejects(tools.verifySnapshots(), /directory changed/);
  assert.equal(await readFile(join(directory, 'new.ts'), 'utf8'), 'new\n');
});

test('grep defaults to extended regular expressions and preserves literal mode', async t => {
  const { directory, tools } = await fixture();
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'src', 'regex.txt'), 'author_id\nproduct_123\nauthor_id|product_[0-9]+\n');
  const args = { rootId: 'repo', path: 'src/regex.txt', pattern: '^(author_id|product_[0-9]+)$', context: 0 };
  const matched = await output(tools, 'grep', args);
  assert.match(matched.content, /regex.txt:1: author_id/);
  assert.match(matched.content, /regex.txt:2: product_123/);
  assert.doesNotMatch(matched.content, /regex.txt:3:/);
  const literal = await output(tools, 'grep', { ...args, pattern: 'author_id|product_[0-9]+', literal: true });
  assert.match(literal.content, /regex.txt:3:/);
  await assert.rejects(output(tools, 'grep', { ...args, pattern: '(' }), /grep failed/);
});

test('find and grep honor relative glob scope, context, case and match limits', async t => {
  const { directory, tools } = await fixture();
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'src', 'nested'));
  await writeFile(join(directory, 'src', 'nested', 'b.ts'), 'before\nTARGET\nafter\ntarget\nend\n');
  await writeFile(join(directory, 'src', 'nested', 'b.txt'), 'TARGET\n');
  const files = await output(tools, 'find', { rootId: 'repo', path: 'src', pattern: './*.ts' });
  assert.match(files.content, /nested\/b.ts/);
  const scoped = await output(tools, 'find', { rootId: 'repo', path: 'src', pattern: 'nested/*.ts', limit: 1 });
  assert.equal(scoped.content, 'nested/b.ts');
  const matches = await output(tools, 'grep', { rootId: 'repo', path: 'src', glob: './*.ts', pattern: '^target$', ignoreCase: true, context: 1, limit: 1 });
  assert.match(matches.content, /nested\/b.ts:2: TARGET/);
  assert.match(matches.content, /nested\/b.ts-1- before/);
  assert.match(matches.content, /nested\/b.ts-3- after/);
  assert.doesNotMatch(matches.content, /b.txt|b.ts:4:/);
  assert.equal(matches.truncated, true);
  const caseSensitive = await output(tools, 'grep', { rootId: 'repo', path: 'src', glob: 'nested/*.ts', pattern: '^target$' });
  assert.match(caseSensitive.content, /b.ts:4: target/);
  assert.doesNotMatch(caseSensitive.content, /b.ts:2:/);
  const absent = await output(tools, 'grep', { rootId: 'repo', path: 'src/nested/b.ts', pattern: '^missing$' });
  assert.equal(absent.content, 'No matches found');
  await assert.rejects(output(tools, 'grep', { rootId: 'repo', path: 'src/nested/b.ts', pattern: '[' }), /grep failed with exit code.*:/);
});
