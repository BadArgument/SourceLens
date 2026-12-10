import { fail } from './errors.js';
import { createModels, createProvider } from '@earendil-works/pi-ai/models';
import type { AssistantMessage, Context, Model, ProviderStreams } from '@earendil-works/pi-ai';
import type { ModelSource, Task } from './types.js';
import { REQUEST_TOKENS, TIMEOUT_MS } from './agent-policy.js';

const APIS = ['openai-completions', 'openai-responses', 'anthropic-messages'] as const;
type SupportedApi = typeof APIS[number];

export interface AgentRequestOptions {
  signal: AbortSignal;
  maxTokens: number;
}

export interface AgentClient {
  complete(context: Context, options: AgentRequestOptions): Promise<AssistantMessage>;
}

function supportedApi(api: string): api is SupportedApi {
  return APIS.some(value => value === api);
}

async function apiStreams(api: SupportedApi): Promise<ProviderStreams> {
  if (api === 'openai-completions') return import('@earendil-works/pi-ai/api/openai-completions');
  if (api === 'openai-responses') return import('@earendil-works/pi-ai/api/openai-responses');
  return import('@earendil-works/pi-ai/api/anthropic-messages');
}

export function resolveModel(source: ModelSource): Model<SupportedApi> {
  if (!supportedApi(source.api)) fail(`unsupported model API: ${source.api}`);
  const metadata = Object.fromEntries(Object.entries(source).filter(([key]) => key !== 'apiKey')) as Omit<ModelSource, 'apiKey'>;
  return {
    name: source.id, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000, maxTokens: REQUEST_TOKENS, reasoning: false,
    ...metadata, api: source.api, provider: source.api,
  };
}

export async function createAgentClient(task: Task): Promise<AgentClient> {
  const source = task.agent.model;
  if (!supportedApi(source.api)) fail(`unsupported model API: ${source.api}`);
  const apiKey = source.apiKey;
  if (!apiKey.trim()) fail('missing model API key');
  const model = resolveModel(source);
  const provider = createProvider<SupportedApi>({
    id: source.api, baseUrl: source.baseUrl, models: [model], api: await apiStreams(source.api),
    auth: { apiKey: { name: 'task-config', resolve: async () => ({ auth: { apiKey }, source: 'task-config' }) } },
  });
  const models = createModels();
  models.setProvider(provider);
  return {
    complete: (context, options) => models.completeSimple(model, context, {
      ...task.agent.request, apiKey, signal: options.signal, maxTokens: model.maxTokens, toolChoice: 'auto',
      timeoutMs: TIMEOUT_MS, maxRetries: 0,
    }),
  };
}
