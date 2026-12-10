import type { AssistantMessage, Context } from '@earendil-works/pi-ai';
import type { AgentClient } from './model-client.js';
import { REQUEST_TOKENS, TIMEOUT_MS } from './agent-policy.js';

export function linkedSignal(external?: AbortSignal): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('agent timed out')), TIMEOUT_MS);
  const abort = (): void => controller.abort(external?.reason ?? new Error('aborted'));
  external?.addEventListener('abort', abort, { once: true });
  if (external?.aborted) abort();
  return {
    signal: controller.signal,
    dispose: () => { clearTimeout(timer); external?.removeEventListener('abort', abort); },
  };
}

export async function completeWithSignal(client: AgentClient, context: Context, signal: AbortSignal, maxTokens = REQUEST_TOKENS): Promise<AssistantMessage> {
  if (signal.aborted) throw signal.reason ?? new Error('aborted');
  return new Promise((resolve, reject) => {
    const abort = (): void => reject(signal.reason ?? new Error('aborted'));
    signal.addEventListener('abort', abort, { once: true });
    void client.complete(context, { signal, maxTokens }).then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', abort);
    });
  });
}
