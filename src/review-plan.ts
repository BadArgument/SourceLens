import type { Candidate, Task } from './types.js';
import { hash } from './util.js';

export interface ReviewBatch { id: string; candidates: Candidate[] }

function configuration(task: Task) {
  return { prompt: task.agent.prompt, agent: task.agent, schema: task.schema, inputs: task.inputs };
}

/** Review and export must share the same batch boundaries and fingerprints. */
export function reviewPlan(task: Task, candidates: Candidate[]): { key: string; batches: ReviewBatch[] } {
  const config = configuration(task);
  const batches: ReviewBatch[] = [];
  for (let offset = 0; offset < candidates.length; offset += task.agent.shardSize) {
    const indexes = candidates.slice(offset, offset + task.agent.shardSize);
    batches.push({ id: hash(JSON.stringify({ indexes, ...config })), candidates: indexes });
  }
  return { key: hash(JSON.stringify({ candidates, ...config })), batches };
}
