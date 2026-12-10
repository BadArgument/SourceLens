import { fail } from './errors.js';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import picomatch from 'picomatch';
import type { Json, Root, Snapshot } from './types.js';
import { hash } from './util.js';

const MAX_CALLS = 40;
const MAX_OUTPUT = 50 * 1024;
const MAX_LINES = 2_000;
const MAX_TOTAL = 512 * 1024;
const GREP_LINE = 500;
const TIMEOUT = 20_000;
const SENSITIVE = [
  '.env', '.env.*', '**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/*.p12', '**/*.pfx',
  'id_rsa', 'id_ed25519', '**/id_rsa', '**/id_ed25519', '.git/**', '**/.git/**',
];

type SerializableSnapshot = Snapshot & { kind?: 'file' | 'directory'; recursive?: boolean };
type Result = { content: string; rootId: string; path: string; hash: string; truncated: boolean; nextLine?: number };
type Entry = { absolute: string; relative: string };

export class FileTools {
  snapshots: Snapshot[] = [];
  private readonly roots = new Map<string, Root>();
  private readonly excluded: (path: string) => boolean;
  private calls = 0;
  private totalOutput = 0;

  constructor(roots: Root[], exclude: string[]) {
    for (const root of roots) {
      if (this.roots.has(root.id)) fail(`duplicate rootId: ${root.id}`);
      this.roots.set(root.id, { id: root.id, path: resolve(root.path) });
    }
    const matches = picomatch([...exclude, ...SENSITIVE], { dot: true });
    this.excluded = path => {
      const normalized = path.replaceAll(sep, '/');
      return matches(normalized) || matches(`${normalized}/__entry__`);
    };
  }

  async execute(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Json> {
    if (++this.calls > MAX_CALLS) fail('tool call limit exceeded');
    if (!['read', 'ls', 'find', 'grep'].includes(name)) fail(`unknown tool: ${name}`);
    const rootId = this.string(args, 'rootId');
    const path = args.path === undefined && name !== 'read' ? '.' : this.string(args, 'path');
    const target = await this.authorize(rootId, path);
    let result: Result;
    if (name === 'read') result = await this.read(rootId, target.relative, target.absolute, args, signal);
    else if (name === 'ls') result = await this.ls(rootId, target.relative, target.absolute, args, signal);
    else if (name === 'find') result = await this.find(rootId, target.relative, target.absolute, args, signal);
    else result = await this.grep(rootId, target.relative, target.absolute, args, signal);
    this.totalOutput += Buffer.byteLength(result.content);
    if (this.totalOutput > MAX_TOTAL) fail('total tool output limit exceeded');
    return result;
  }

  async verifySnapshots(): Promise<void> {
    for (const value of this.snapshots) {
      const snapshot = value as SerializableSnapshot;
      const target = await this.authorize(snapshot.rootId, snapshot.file);
      const current = snapshot.kind === 'directory'
        ? await this.directoryHash(target.relative, target.absolute, snapshot.recursive === true)
        : await this.fileHash(target.absolute);
      if (current !== snapshot.hash) fail(`${snapshot.kind === 'directory' ? 'directory' : 'source'} changed: ${snapshot.file}`);
    }
  }

  private string(args: Record<string, unknown>, key: string): string {
    const value = args[key];
    if (typeof value !== 'string' || value.length === 0) fail(`${key} must be a non-empty string`);
    return value;
  }

  private integer(args: Record<string, unknown>, key: string, fallback: number, minimum: number): number {
    const value = args[key] ?? fallback;
    if (!Number.isSafeInteger(value) || (value as number) < minimum) fail(`${key} must be an integer >= ${minimum}`);
    return value as number;
  }

  private boolean(args: Record<string, unknown>, key: string): boolean {
    const value = args[key] ?? false;
    if (typeof value !== 'boolean') fail(`${key} must be a boolean`);
    return value;
  }

  private async root(rootId: string): Promise<string> {
    const root = this.roots.get(rootId);
    if (!root) fail(`unknown rootId: ${rootId}`);
    const stat = await lstat(root.path);
    if (stat.isSymbolicLink() || !stat.isDirectory()) fail(`invalid root: ${rootId}`);
    return realpath(root.path);
  }

  private normalize(path: string): string {
    if (isAbsolute(path) || path.includes('\0')) fail('path must be relative');
    const parts = path.replaceAll('\\', '/').split('/');
    if (parts.includes('..')) fail('path traversal is not allowed');
    return parts.filter(part => part && part !== '.').join('/') || '.';
  }

  private async authorize(rootId: string, input: string): Promise<Entry> {
    const root = await this.root(rootId);
    const normalized = this.normalize(input);
    if (normalized !== '.' && this.excluded(normalized)) fail(`path is excluded: ${normalized}`);
    const absolute = resolve(root, normalized);
    const rel = relative(root, absolute);
    if (rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) fail('path escapes root');
    let cursor = root;
    if (normalized !== '.') {
      for (const part of normalized.split('/')) {
        cursor = resolve(cursor, part);
        const stat = await lstat(cursor);
        if (stat.isSymbolicLink()) fail(`symbolic links are not allowed: ${normalized}`);
      }
    }
    const canonical = await realpath(absolute);
    const canonicalRel = relative(root, canonical);
    if (canonicalRel.startsWith(`..${sep}`) || canonicalRel === '..' || isAbsolute(canonicalRel)) fail('path escapes root');
    return { absolute: canonical, relative: normalized };
  }

  private async fileHash(absolute: string): Promise<string> {
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(absolute)) digest.update(chunk as Buffer);
    return digest.digest('hex');
  }

  private async rememberFile(rootId: string, file: string, absolute: string): Promise<string> {
    const digest = await this.fileHash(absolute);
    const previous = this.snapshots.find(value => {
      const item = value as SerializableSnapshot;
      return item.rootId === rootId && item.file === file && item.kind !== 'directory';
    });
    if (previous && previous.hash !== digest) fail(`source changed: ${file}`);
    if (!previous) this.snapshots.push({ rootId, file, hash: digest, kind: 'file' } as SerializableSnapshot);
    return digest;
  }

  private completeLines(lines: string[], maxLines = Number.MAX_SAFE_INTEGER): { content: string; truncated: boolean } {
    const kept: string[] = [];
    let bytes = 0;
    for (const line of lines) {
      const size = Buffer.byteLength(line) + (kept.length ? 1 : 0);
      if (kept.length >= maxLines || bytes + size > MAX_OUTPUT) return { content: kept.join('\n'), truncated: true };
      kept.push(line);
      bytes += size;
    }
    return { content: kept.join('\n'), truncated: false };
  }

  private async command(command: string, args: string[], signal?: AbortSignal): Promise<{ stdout: string; stderr: string; code: number; truncated: boolean }> {
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    return new Promise((resolvePromise, reject) => {
      const child = spawn(command, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let size = 0;
      let settled = false;
      const finish = (error?: unknown, value?: { stdout: string; stderr: string; code: number; truncated: boolean }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error); else resolvePromise(value!);
      };
      const abort = (): void => { child.kill('SIGKILL'); finish(signal?.reason ?? new Error('aborted')); };
      const timer = setTimeout(() => { child.kill('SIGKILL'); finish(new Error(`${command} timed out`)); }, TIMEOUT);
      signal?.addEventListener('abort', abort, { once: true });
      child.stdout.on('data', (chunk: Buffer) => {
        const remaining = MAX_TOTAL - size;
        if (remaining > 0) stdout.push(chunk.subarray(0, remaining));
        size += chunk.length;
      });
      child.stderr.on('data', (chunk: Buffer) => {
        const used = stderr.reduce((sum, item) => sum + item.length, 0);
        if (used < 4096) stderr.push(chunk.subarray(0, 4096 - used));
      });
      child.on('error', finish);
      child.on('close', code => finish(undefined, { stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8').trim(), code: code ?? -1, truncated: size > MAX_TOTAL }));
    });
  }

  private async read(rootId: string, path: string, absolute: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Result> {
    if (!(await lstat(absolute)).isFile()) fail('read path must be a file');
    const offset = this.integer(args, 'offset', 1, 1);
    const limit = this.integer(args, 'limit', MAX_LINES, 1);
    const digest = await this.rememberFile(rootId, path, absolute);
    const selected: string[] = [];
    let carry = '';
    let lineNumber = 0;
    let firstBytes = 0;
    let endedWithNewline = false;
    const accept = (line: string): void => {
      lineNumber++;
      if (lineNumber >= offset && lineNumber < offset + limit && selected.length < MAX_LINES + 1) {
        if (selected.length === 0) firstBytes = Buffer.byteLength(line);
        selected.push(line);
      }
    };
    for await (const value of createReadStream(absolute, { encoding: 'utf8' })) {
      if (signal?.aborted) throw signal.reason ?? new Error('aborted');
      const chunk = carry + value;
      const parts = chunk.split('\n');
      carry = parts.pop() ?? '';
      for (const line of parts) accept(line.endsWith('\r') ? line.slice(0, -1) : line);
      endedWithNewline = chunk.endsWith('\n');
      if (Buffer.byteLength(carry) > MAX_TOTAL) fail(`Line ${lineNumber + 1} exceeds streaming read limit; use grep to narrow the content`);
    }
    if (!endedWithNewline || carry.length > 0) accept(carry);
    if (offset > lineNumber) fail(`Offset ${offset} is beyond end of file (${lineNumber} lines total)`);
    if (firstBytes > MAX_OUTPUT) fail(`Line ${offset} is ${firstBytes} bytes, exceeds 50KB limit; use grep to narrow the content`);
    const limited = this.completeLines(selected, MAX_LINES);
    const shown = limited.content === '' ? 0 : limited.content.split('\n').length;
    const hasMore = offset - 1 + shown < lineNumber;
    const truncated = limited.truncated || hasMore;
    const content = hasMore && shown > 0
      ? `${limited.content}\n\n[${lineNumber - (offset - 1 + shown)} more lines in file. Use offset=${offset + shown} to continue.]`
      : limited.content;
    if (await this.fileHash(absolute) !== digest) fail(`source changed: ${path}`);
    return { content, rootId, path, hash: digest, truncated, ...(hasMore ? { nextLine: offset + shown } : {}) };
  }

  private async ls(rootId: string, path: string, absolute: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Result> {
    if (!(await lstat(absolute)).isDirectory()) fail('ls path must be a directory');
    const limit = this.integer(args, 'limit', 500, 1);
    const output = await this.command('ls', ['-1A', absolute], signal);
    if (output.code !== 0) fail(`ls failed with exit code ${output.code}`);
    if (output.truncated) fail('ls metadata limit exceeded');
    const names: string[] = [];
    for (const name of output.stdout.split('\n').filter(Boolean)) {
      const rel = this.join(path, name);
      if (name.includes('/') || this.excluded(rel)) continue;
      const entry = await lstat(resolve(absolute, name));
      if (!entry.isSymbolicLink()) names.push(`${name}${entry.isDirectory() ? '/' : ''}`);
    }
    names.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
    const limitedByCount = names.length > limit;
    const limited = this.completeLines(names.slice(0, limit));
    await this.rememberDirectory(rootId, path, absolute, false);
    return { content: limited.content || '(empty directory)', rootId, path, hash: hash(names.join('\n')), truncated: limitedByCount || limited.truncated };
  }

  private async find(rootId: string, path: string, absolute: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Result> {
    const pattern = this.string(args, 'pattern');
    const limit = this.integer(args, 'limit', 1_000, 1);
    const normalizedPattern = pattern.replace(/^\.\//, '');
    const matcher = picomatch(normalizedPattern, { dot: true });
    const entries = await this.systemFind(path, absolute, signal);
    const slash = normalizedPattern.includes('/');
    const files = entries.map(entry => relative(absolute, entry.absolute).replaceAll(sep, '/'))
      .filter(file => matcher(slash ? file : basename(file))).sort();
    const limitedByCount = files.length > limit;
    const limited = this.completeLines(files.slice(0, limit));
    await this.rememberDirectory(rootId, path, absolute, true);
    return { content: limited.content || 'No files found matching pattern', rootId, path, hash: hash(files.join('\n')), truncated: limitedByCount || limited.truncated };
  }

  private async grep(rootId: string, path: string, absolute: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Result> {
    const pattern = this.string(args, 'pattern');
    const context = this.integer(args, 'context', 0, 0);
    const limit = this.integer(args, 'limit', 100, 1);
    const ignoreCase = this.boolean(args, 'ignoreCase');
    const literal = this.boolean(args, 'literal');
    const glob = args.glob === undefined ? undefined : this.string(args, 'glob');
    const stat = await lstat(absolute);
    let entries = stat.isFile() ? [{ absolute, relative: path }] : await this.systemFind(path, absolute, signal);
    if (glob) {
      const normalizedGlob = glob.replace(/^\.\//, '');
      const matcher = picomatch(normalizedGlob, { dot: true });
      const slash = normalizedGlob.includes('/');
      entries = entries.filter(entry => {
        const local = stat.isFile() ? basename(entry.relative) : relative(path === '.' ? '' : path, entry.relative).replaceAll(sep, '/');
        return matcher(slash ? local : basename(local));
      });
    }
    const lines: string[] = [];
    const hashes: string[] = [];
    let matches = 0;
    let moreMatches = false;
    for (const entry of entries) {
      const digest = await this.rememberFile(rootId, entry.relative, entry.absolute);
      hashes.push(`${entry.relative}:${digest}`);
      const commandArgs = ['-I', '-n', '-C', String(context), '-m', String(Math.min(limit + 1, Number.MAX_SAFE_INTEGER))];
      if (ignoreCase) commandArgs.push('-i');
      commandArgs.push(literal ? '-F' : '-E');
      commandArgs.push('-e', pattern, '--', entry.absolute);
      const result = await this.command('grep', commandArgs, signal);
      if (result.code !== 0 && result.code !== 1) fail(`grep failed with exit code ${result.code}${result.stderr ? `: ${result.stderr}` : ''}`);
      if (result.truncated) fail('grep intermediate output limit exceeded; narrow the pattern or path');
      if (await this.fileHash(entry.absolute) !== digest) fail(`source changed: ${entry.relative}`);
      const display = stat.isFile() ? basename(entry.relative) : relative(absolute, entry.absolute).replaceAll(sep, '/');
      for (const raw of result.stdout.split('\n')) {
        if (!raw || raw === '--') continue;
        const match = /^(\d+)([:-])(.*)$/.exec(raw);
        if (!match) continue;
        const isMatch = match[2] === ':';
        if (isMatch) {
          if (matches >= limit) { moreMatches = true; break; }
          matches++;
        }
        const text = (match[3] as string).length > GREP_LINE ? `${(match[3] as string).slice(0, GREP_LINE)}... [truncated]` : match[3] as string;
        lines.push(`${display}${isMatch ? ':' : '-'}${match[1]}${isMatch ? ': ' : '- '}${text}`);
      }
      if (moreMatches) break;
    }
    const limited = this.completeLines(lines);
    if (stat.isDirectory()) await this.rememberDirectory(rootId, path, absolute, true);
    return { content: limited.content || 'No matches found', rootId, path, hash: hash(hashes.sort().join('\n')), truncated: moreMatches || limited.truncated };
  }

  private join(parent: string, child: string): string {
    return parent === '.' ? child : `${parent}/${child}`;
  }

  private async systemFind(path: string, absolute: string, signal?: AbortSignal): Promise<Entry[]> {
    if (!(await lstat(absolute)).isDirectory()) fail('path must be a directory');
    const output = await this.command('find', [absolute, '-type', 'f'], signal);
    if (output.code !== 0) fail(`find failed with exit code ${output.code}`);
    if (output.truncated) fail('find metadata limit exceeded');
    const entries: Entry[] = [];
    for (const full of output.stdout.split('\n').filter(Boolean)) {
      const local = relative(absolute, full).replaceAll(sep, '/');
      const rel = this.join(path, local);
      if (!local || local.startsWith('../') || isAbsolute(local) || this.excluded(rel)) continue;
      const stat = await lstat(full);
      if (stat.isFile() && !stat.isSymbolicLink()) entries.push({ absolute: full, relative: rel });
    }
    return entries.sort((a, b) => a.relative.localeCompare(b.relative));
  }

  private async directoryHash(path: string, absolute: string, recursive: boolean): Promise<string> {
    if (recursive) return hash((await this.systemFind(path, absolute)).map(entry => entry.relative).sort().join('\n'));
    const names = (await readdir(absolute, { withFileTypes: true }))
      .filter(entry => !entry.isSymbolicLink() && !this.excluded(this.join(path, entry.name)))
      .map(entry => `${entry.name}:${entry.isDirectory() ? 'd' : 'f'}`).sort();
    return hash(names.join('\n'));
  }

  private async rememberDirectory(rootId: string, path: string, absolute: string, recursive: boolean): Promise<void> {
    const digest = await this.directoryHash(path, absolute, recursive);
    const previous = this.snapshots.find(value => {
      const item = value as SerializableSnapshot;
      return item.rootId === rootId && item.file === path && item.kind === 'directory' && item.recursive === recursive;
    }) as SerializableSnapshot | undefined;
    if (previous && previous.hash !== digest) fail(`directory changed: ${path}`);
    if (!previous) this.snapshots.push({ rootId, file: path, hash: digest, kind: 'directory', recursive } as SerializableSnapshot);
  }
}
