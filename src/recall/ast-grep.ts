import type { OnProgress } from '../progress.js';
import { fail } from '../errors.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { lstat, readFile, readdir, realpath, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import picomatch from 'picomatch';
import { stringify } from 'yaml';
import type { Candidate, Task } from '../types.js';
import { hash } from '../util.js';
const exec = promisify(execFile);
const require = createRequire(import.meta.url);
const binary = require.resolve('@ast-grep/cli/ast-grep');
const sensitive = (file: string): boolean => file.split('/').some(part => ['.git', 'node_modules', '.ssh', '.aws'].includes(part)) || /(^|\/)(\.env(?:\..*)?|id_rsa|id_ed25519)$/.test(file);
export interface RecallResult { candidates: Candidate[]; coverage: { files: number; scanned: number; skipped: { rootId: string; file: string; reason: string }[] } }
export async function recallAstGrep(task: Task, onProgress?: OnProgress): Promise<RecallResult> {
  const result: RecallResult = { candidates: [], coverage: { files: 0, scanned: 0, skipped: [] } };
  const temporary = await mkdtemp(join(tmpdir(), 'code-ast-filter-'));
  let completed = 0;
  let total = 0;
  onProgress?.({ completed });
  const selected = new Map<string, Candidate>();
  try {
    for (const root of task.inputs.roots) {
      const base = await realpath(root.path);
      const include = picomatch(task.inputs.include, { dot: true });
      const exclude = task.inputs.exclude.length ? picomatch(task.inputs.exclude, { dot: true }) : () => false;
      const files: string[] = [];
      async function visit(directory: string): Promise<void> {
        for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
          const absolute = join(directory, entry.name); const file = relative(base, absolute).split(sep).join('/');
          if (sensitive(file) || exclude(file) || exclude(`${file}/`)) { result.coverage.skipped.push({ rootId: root.id, file, reason: 'excluded' }); continue; }
          if (entry.isSymbolicLink()) { if (task.recall.mode === 'all') fail(`Full recall cannot inspect symlink: ${root.id}/${file}`); result.coverage.skipped.push({ rootId: root.id, file, reason: 'symlink not followed' }); continue; }
          if (entry.isDirectory()) await visit(absolute);
          else if (entry.isFile()) { result.coverage.files++; if (include(file)) files.push(absolute); }
        }
      }
      await visit(base);
      if (task.recall.mode === 'all') {
        total += files.length;
        for (const absolute of files) {
          const source = await readFile(absolute);
          const file = relative(base, absolute).split(sep).join('/');
          result.coverage.scanned++;
          if (source.includes(0)) result.coverage.skipped.push({ rootId: root.id, file, reason: 'binary (NUL byte)' });
          else {
            const sourceHash = hash(source);
            const text = new TextDecoder('utf-8', { fatal: true }).decode(source);
            selected.set(`${root.id}:${file}`, { id: hash(JSON.stringify([root.id, file, sourceHash])), rootId: root.id, file, sourceHash,
              matches: [{ ruleId: 'all-files', startLine: 1, endLine: Math.max(1, text.split('\n').length) }] });
          }
          completed++;
          onProgress?.({ documents: selected.size, completed, total: task.inputs.roots.length === 1 ? total : undefined });
        }
        continue;
      }
      const scanned = new Set<string>();
      total += task.recall.rules.reduce((count, rule) => {
        const include = rule.include ? picomatch(rule.include, { dot: true }) : () => true;
        const exclude = rule.exclude?.length ? picomatch(rule.exclude, { dot: true }) : () => false;
        return count + files.filter(file => include(relative(base, file)) && !exclude(relative(base, file))).length;
      }, 0);
      onProgress?.({ documents: selected.size, completed, total: task.inputs.roots.length === 1 ? total : undefined });
      for (const rule of task.recall.rules) {
        const localInclude = rule.include ? picomatch(rule.include, { dot: true }) : () => true;
        const localExclude = rule.exclude?.length ? picomatch(rule.exclude, { dot: true }) : () => false;
        const targets = files.filter(file => localInclude(relative(base, file)) && !localExclude(relative(base, file)));
        if (!targets.length) continue;
        for (const file of targets) scanned.add(file);
        let document: unknown = { id: rule.id, language: rule.language, severity: 'hint', rule: rule.rule };
        if (rule.ruleFile) {
          const { parse } = await import('yaml'); document = parse(await readFile(rule.ruleFile, 'utf8'));
          if (!document || typeof document !== 'object' || Array.isArray(document)) fail(`Rule ${rule.id}: expected one ast-grep rule object`);
          document = { ...document, id: rule.id, language: rule.language };
        }
        const yamlFile = join(temporary, `${root.id}-${rule.id}.yml`);
        await writeFile(yamlFile, stringify(document));
        const config = join(temporary, `${root.id}-${rule.id}-config.yml`);
        await writeFile(config, stringify({ ruleDirs: [], languageGlobs: { [rule.language]: ['**/*'] } }));
        for (let offset = 0; offset < targets.length; offset += 100) {
          const batch = targets.slice(offset, offset + 100);
          const { stdout } = await exec(binary, ['scan', '--rule', yamlFile, '--config', config,
            '--json=compact', '--no-ignore', 'vcs', '--no-ignore', 'dot', ...batch], { maxBuffer: 64 * 1024 * 1024, timeout: 120000 });
          completed += batch.length;
          onProgress?.({ completed, total, documents: selected.size });
          const matches: unknown = JSON.parse(stdout);
          if (!Array.isArray(matches)) fail('Invalid ast-grep response');
          for (const value of matches as { file: string; range: { start: { line: number }; end: { line: number } } }[]) {
            const absolute = await realpath(resolve(value.file));
            if (!batch.includes(absolute) || !(await lstat(absolute)).isFile()) fail('ast-grep returned an unauthorized file');
            const file = relative(base, absolute).split(sep).join('/'); const key = `${root.id}:${file}`;
            let candidate = selected.get(key);
            if (!candidate) {
              const sourceHash = hash(await readFile(absolute));
              candidate = { id: hash(JSON.stringify([root.id, file, sourceHash])), rootId: root.id, file, sourceHash, matches: [] };
              selected.set(key, candidate);
              onProgress?.({ completed, total, documents: selected.size });
            }
            const match = { ruleId: rule.id, startLine: value.range.start.line + 1, endLine: value.range.end.line + 1 };
            if (!candidate.matches.some(existing => JSON.stringify(existing) === JSON.stringify(match))) candidate.matches.push(match);
          }
        }
      }
      result.coverage.scanned += scanned.size;
    }
    result.candidates = [...selected.values()].sort((a, b) => `${a.rootId}/${a.file}`.localeCompare(`${b.rootId}/${b.file}`));
    for (const candidate of result.candidates) candidate.matches.sort((a, b) => a.startLine - b.startLine || a.ruleId.localeCompare(b.ruleId));
    onProgress?.({ documents: selected.size, completed, total });
    return result;
  } finally { await rm(temporary, { recursive: true, force: true }); }
}
