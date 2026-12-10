import { ModelInputLimitsSchema, ThinkingLevelMapSchema, ModelPromptCacheSchema } from '@earendil-works/pi-ai/providers/model-schema';
import { OpenAICompletionsCompatSchema, OpenAIResponsesCompatSchema, AnthropicMessagesCompatSchema } from '@earendil-works/pi-ai/providers/compat-schema';
import type { Schema } from '../types.js';

const levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const sampling = { type: 'object', additionalProperties: true };
const compat = {
  'openai-completions': OpenAICompletionsCompatSchema,
  'openai-responses': OpenAIResponsesCompatSchema,
  'anthropic-messages': AnthropicMessagesCompatSchema,
};

/** SDK metadata schemas keep provider-specific capabilities aligned with the adapter. */
export const modelSchema = {
  type: 'object', required: ['api', 'baseUrl', 'id', 'apiKey'], additionalProperties: false,
  properties: {
    api: { type: 'string', minLength: 1 }, baseUrl: { type: 'string', minLength: 1 },
    id: { type: 'string', minLength: 1 }, apiKey: { type: 'string', minLength: 1, pattern: '\\S' },
    name: { type: 'string', minLength: 1 }, type: { const: 'chat' },
    input: { type: 'array', minItems: 1, uniqueItems: true, items: { enum: ['text', 'image'] } },
    contextWindow: { type: 'integer', minimum: 1 }, maxTokens: { type: 'integer', minimum: 1 },
    reasoning: { type: 'boolean' }, headers: { type: 'object', additionalProperties: { type: 'string' } },
    inputLimits: ModelInputLimitsSchema, thinkingLevelMap: ThinkingLevelMapSchema,
    promptCache: ModelPromptCacheSchema, samplingParams: sampling,
    samplingParamsByThinkingLevel: { type: 'object', additionalProperties: false,
      properties: Object.fromEntries(levels.map(level => [level, sampling])) },
    compat: { type: 'object' },
  },
  allOf: Object.entries(compat).map(([api, schema]) => ({
    if: { properties: { api: { const: api } }, required: ['api'] },
    then: { properties: { compat: schema } },
  })),
};
export const modelRequestSchema: Schema = {
  type: 'object', additionalProperties: false,
  properties: {
    reasoning: { enum: levels.slice(1) }, temperature: { type: 'number' },
    cacheRetention: { enum: ['none', 'short', 'long'] }, samplingParams: sampling,
  },
};
