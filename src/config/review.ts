import { modelSchema, modelRequestSchema } from './model.js';
import { Ajv } from 'ajv';
import { fail } from '../errors.js';
import type { Schema, Task } from '../types.js';
import { validateConfig, type ConfigModule } from './common.js';

export const agentSchema = {
      type: 'object', required: ['model', 'prompt', 'shardSize'], additionalProperties: false,
      properties: {
        model: modelSchema, request: modelRequestSchema,
        prompt: { type: 'string', minLength: 1, pattern: '\\S' }, shardSize: { type: 'integer', minimum: 1 },
      },
    };
export const schedulerSchema = {
      type: 'object', required: ['concurrency'], additionalProperties: false,
      properties: { concurrency: { type: 'integer', minimum: 1 }, requestsPerMinute: { type: 'integer', minimum: 1 }, tokensPerMinute: { type: 'integer', minimum: 1 }, maxAttempts: { type: 'integer', minimum: 1 }, retryDelayMs: { type: 'integer', minimum: 0 } },
    };

export function createReviewConfig(modelSchema: Schema = agentSchema.properties.model): ConfigModule<Pick<Task, 'agent' | 'schema' | 'scheduler'>> {
  const schema: Schema = {
    type: 'object', additionalProperties: false, required: ['agent', 'schema', 'scheduler'],
    properties: { agent: { ...agentSchema, properties: { ...agentSchema.properties, model: modelSchema } },
      schema: { type: 'object' }, scheduler: schedulerSchema },
  };
  return { schema, read(input) {
    const raw = validateConfig<Pick<Task, 'agent' | 'schema'> & { scheduler: Partial<Task['scheduler']> }>(schema, input, 'review');
    try { new Ajv({ allErrors: true, strict: true, allowUnionTypes: true }).compile(raw.schema); }
    catch (error) { fail(`Invalid submit schema: ${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
    return { ...raw, scheduler: { concurrency: 4, requestsPerMinute: 20, tokensPerMinute: 120000,
      maxAttempts: 3, retryDelayMs: 1000, ...raw.scheduler } };
  } };
}
export const reviewConfig = createReviewConfig();
