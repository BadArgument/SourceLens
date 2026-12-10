import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parse } from 'yaml';
import { fail } from './errors.js';
import type { Task } from './types.js';
import { identifier, validateConfig } from './config/common.js';
import { recallConfig } from './config/recall.js';
import { reviewConfig } from './config/review.js';
import { postprocessConfig } from './config/postprocess.js';

const taskSchema = {
  type: 'object', additionalProperties: false,
  required: ['version', 'id', 'recall', 'review', 'postprocess'],
  properties: { version: { const: 1 }, id: { type: 'string', pattern: identifier },
    recall: recallConfig.schema, review: reviewConfig.schema, postprocess: postprocessConfig.schema },
};
const legacySchema = {
  type: 'object', additionalProperties: false,
  required: ['version', 'id', 'inputs', 'recall', 'agent', 'schema', 'scheduler', 'postprocess'],
  properties: { version: { const: 1 }, id: { type: 'string', pattern: identifier },
    inputs: {}, recall: {}, agent: {}, schema: {}, scheduler: {}, postprocess: {} },
};
interface TaskDocument { version: 1; id: string; recall: unknown; review: unknown; postprocess: unknown }

/** Task parsing composes module schemas; normalization belongs to each module. */
export async function loadTask(path: string): Promise<Task> {
  const file = resolve(path);
  const context = { base: dirname(file) };
  let input: unknown;
  try { input = parse(await readFile(file, 'utf8')); }
  catch (error) { fail(`Invalid YAML: ${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
  if (input !== null && typeof input === 'object' && !Object.hasOwn(input, 'review')) {
    const legacy = validateConfig<{ version: 1; id: string; inputs: unknown; recall: object; agent: unknown; schema: unknown; scheduler: unknown; postprocess: unknown }>(legacySchema, input, 'task');
    input = { version: legacy.version, id: legacy.id, recall: { ...legacy.recall, inputs: legacy.inputs },
      review: { agent: legacy.agent, schema: legacy.schema, scheduler: legacy.scheduler }, postprocess: legacy.postprocess };
  }
  const document = validateConfig<TaskDocument>(taskSchema, input, 'task');
  return { version: document.version, id: document.id,
    ...recallConfig.read(document.recall, context), ...reviewConfig.read(document.review, context),
    postprocess: postprocessConfig.read(document.postprocess, context),
    stateDirectory: resolve(context.base, `.state/${document.id}`) };
}
