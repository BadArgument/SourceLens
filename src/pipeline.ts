import type { OnProgress, Progress } from './progress.js';
import { fail } from './errors.js';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Ajv } from 'ajv';
import { recall } from './recall.js';
import { runAgent, type AgentClient } from './agent.js';
import { RateLimiter, runBatches } from './scheduler.js';
import { FileTools } from './tools.js';
import { compileTransform } from './compiler.js';
import { reviewPlan } from './review-plan.js';
import { StateStore } from './state-store.js';
import type { BatchResult, Candidate, Json, Task } from './types.js';
import { hash } from './util.js';

async function recallKey(task: Task): Promise<string> {
  const ruleFiles = await Promise.all([...task.recall.rules, ...(task.recall.sources ?? []).flatMap(source => source.rules)].map(async rule => rule.ruleFile ? await readFile(rule.ruleFile, 'utf8') : null));
  return hash(JSON.stringify({ inputs: task.inputs, recall: task.recall, ruleFiles }));
}
async function currentCandidates(task: Task): Promise<Candidate[]> {
  const store = new StateStore(task.stateDirectory);
  const recorded = await store.read<string>('recall-config');
  if (recorded !== await recallKey(task)) fail('Recall configuration changed; run recall again');
  const candidates = await store.read<Candidate[]>('candidates');
  const roots = new Map(task.inputs.roots.map(root => [root.id, root.path]));
  for (const candidate of candidates) {
    const base = roots.get(candidate.rootId);
    if (!base || candidate.file.startsWith('/') || candidate.file.split('/').includes('..')) fail('Invalid candidate path');
    if (hash(await readFile(resolve(base, candidate.file))) !== candidate.sourceHash) fail('Input changed; run recall again');
  }
  if (task.recall.mode === 'all') {
    const fresh = await recall(task);
    if (JSON.stringify(fresh.candidates) !== JSON.stringify(candidates)) fail('Input file inventory changed; run recall again');
  }
  return candidates;
}
export async function recallStage(task: Task, onProgress?: OnProgress): Promise<number> {
  const result = await recall(task, onProgress);
  const store = new StateStore(task.stateDirectory);
  await store.write('candidates', result.candidates);
  await store.write('coverage', result.coverage);
  await store.write('recall-config', await recallKey(task));
  return result.candidates.length;
}
export async function reviewStage(task: Task, options: { client?: AgentClient; cache?: boolean; onProgress?: OnProgress } = {}): Promise<BatchResult[]> {
  const candidates = await currentCandidates(task);
  const store = new StateStore(task.stateDirectory);
  const { batches, key } = reviewPlan(task, candidates);
  const limiter = new RateLimiter(task.scheduler);
  const submitted = new Map<string, { documents: number; items: number }>();
  let progress: Progress = { completed: 0, total: batches.length };
  const report = () => options.onProgress?.({ ...progress, totalDocuments: candidates.length,
    documents: [...submitted.values()].reduce((sum, value) => sum + value.documents, 0),
    items: [...submitted.values()].reduce((sum, value) => sum + value.items, 0) });
  const record = (id: string, documents: number, result: BatchResult) => {
    submitted.set(id, { documents, items: result.items?.length ?? 0 });
    report();
    return result;
  };
  const outcomes = await runBatches(batches, { ...task.scheduler, onProgress: value => { progress = value; report(); } }, async (batch, attempt) => {
    if (options.cache !== false) {
      const cached = await store.readBatch<BatchResult>(batch.id);
      if (cached?.status === 'submitted' && cached.id === batch.id && Array.isArray(cached.items)) {
        const validator = new Ajv({ strict: false }).compile(task.schema);
        if (cached.items.every(item => validator(item))) {
          const tools = new FileTools(task.inputs.roots, task.inputs.exclude);
          tools.snapshots.push(...cached.snapshots);
          try { await tools.verifySnapshots(); return record(batch.id, batch.candidates.length, cached); } catch { /* stale source must be reviewed */ }
        }
      }
    }
    try {
      const response = await runAgent(task, batch.candidates, { client: options.client, limiter });
      const result: BatchResult = { id: batch.id, status: 'submitted', attempts: attempt, ...response };
      await store.writeBatch(batch.id, result);
      return record(batch.id, batch.candidates.length, result);
    } catch (error) {
      const result: BatchResult = { id: batch.id, status: 'failed', attempts: attempt,
        error: error instanceof Error ? error.message : String(error), snapshots: [] };
      await store.writeBatch(batch.id, result);
      throw error;
    }
  });
  const results = outcomes.map((outcome, index): BatchResult => outcome.value ?? {
    id: batches[index].id, status: 'failed', attempts: outcome.attempts, error: outcome.error, snapshots: [],
  });
  await store.write('results', results);
  await store.write('review-key', key);
  return results;
}
export async function exportStage(task: Task, onProgress?: OnProgress): Promise<Json> {
  onProgress?.({ completed: 0 });
  const candidates = await currentCandidates(task);
  const store = new StateStore(task.stateDirectory);
  const plan = reviewPlan(task, candidates);
  if (await store.read<string>('review-key') !== plan.key) fail('Review configuration changed; run review again');
  const results = await store.read<BatchResult[]>('results');
  const expectedIds = plan.batches.map(batch => batch.id);
  if (results.length !== expectedIds.length || results.some((result, index) => result.id !== expectedIds[index] || result.status !== 'submitted' || !Array.isArray(result.items))) fail('Incomplete batches; successful results retained, final output blocked');
  const tools = new FileTools(task.inputs.roots, task.inputs.exclude);
  tools.snapshots.push(...results.flatMap(result => result.snapshots)); await tools.verifySnapshots();
  const hitValidator = new Ajv({ strict: false }).compile(task.schema);
  const items = results.flatMap(result => result.items ?? []);
  if (!items.every(item => hitValidator(item))) fail('Invalid submitted item schema');
  const compiled = await compileTransform(task.postprocess);
  await store.writePostprocess(compiled.javascript);
  let work = { completed: 0, total: 0 };
  const output = await compiled.runAsync(items, progress => { work = { completed: progress.completed, total: progress.total ?? 0 }; onProgress?.({ ...work, total: work.total + 1 }); });
  onProgress?.({ completed: work.completed + 1, total: work.total + 1 });
  return output;
}
