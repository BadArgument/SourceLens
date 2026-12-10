import type { OnProgress } from './progress.js';
import { fail } from './errors.js';
import type { AstGrepSource, Task } from './types.js';
import { recallAstGrep, type RecallResult } from './recall/ast-grep.js';

export type { RecallResult } from './recall/ast-grep.js';
export interface RecallProvider {
  type: string;
  recall(task: Task, source: AstGrepSource, onProgress?: OnProgress): Promise<RecallResult>;
}

const providers: RecallProvider[] = [{
  type: 'ast-grep',
  recall: (task, source, progress) => recallAstGrep({ ...task, recall: { rules: source.rules } }, progress),
}];

/** Aggregate provider results into the same file indexes consumed by review. */
export async function recall(task: Task, onProgress?: OnProgress, registry: readonly RecallProvider[] = providers): Promise<RecallResult> {
  if (!task.recall.sources) return recallAstGrep(task, onProgress);
  const result: RecallResult = { candidates: [], coverage: { files: 0, scanned: 0, skipped: [] } };
  const selected = new Map<string, RecallResult['candidates'][number]>();
  let completed = 0;
  for (const source of task.recall.sources) {
    const provider = registry.find(value => value.type === source.type);
    if (!provider) fail(`Unsupported recall source: ${source.type}`);
    let sourceCompleted = 0;
    const part = await provider.recall(task, source, progress => {
      sourceCompleted = progress.completed;
      onProgress?.({ ...progress, completed: completed + sourceCompleted, total: progress.total === undefined ? undefined : completed + progress.total, documents: selected.size + (progress.documents ?? 0) });
    });
    completed += sourceCompleted;
    result.coverage.files = Math.max(result.coverage.files, part.coverage.files);
    result.coverage.scanned += part.coverage.scanned;
    for (const skipped of part.coverage.skipped) {
      if (!result.coverage.skipped.some(value => JSON.stringify(value) === JSON.stringify(skipped))) result.coverage.skipped.push(skipped);
    }
    for (const candidate of part.candidates) {
      const key = `${candidate.rootId}/${candidate.file}`;
      const matches = candidate.matches.map(match => ({ ...match, ruleId: `${source.id}/${match.ruleId}` }));
      const existing = selected.get(key);
      if (existing) {
        if (existing.sourceHash !== candidate.sourceHash) fail(`Input changed between recall sources: ${key}`);
        existing.matches.push(...matches);
      } else selected.set(key, { ...candidate, matches });
    }
  }
  result.candidates = [...selected.values()].sort((a, b) => `${a.rootId}/${a.file}`.localeCompare(`${b.rootId}/${b.file}`));
  for (const candidate of result.candidates) candidate.matches.sort((a, b) => a.startLine - b.startLine || a.ruleId.localeCompare(b.ruleId));
  onProgress?.({ completed, total: completed, documents: selected.size });
  return result;
}
