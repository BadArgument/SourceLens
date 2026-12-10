import { fail } from './errors.js';
import { resolve } from 'node:path';
import type { AssistantMessage, Context, JsonObject, ToolCall } from '@earendil-works/pi-ai';
import { FileTools } from './tools.js';
import type { Candidate, Json, Snapshot, Task } from './types.js';
import type { Gate } from './scheduler.js';
import { createAgentClient, type AgentClient } from './model-client.js';
import { agentTools, createSubmitSchema, createValidators, systemPrompt, toolResult, errorResult, validationMessage } from './agent-protocol.js';
import { linkedSignal, completeWithSignal } from './agent-lifecycle.js';
import { MAX_TURNS, MAX_TOOL_CALLS, REQUEST_TOKENS } from './agent-policy.js';

export type { AgentClient, AgentRequestOptions } from './model-client.js';

export interface RunAgentOptions {
  client?: AgentClient;
  limiter?: Gate;
  signal?: AbortSignal;
}

function requestTokens(context: Context, maxTokens: number): number {
  return maxTokens + Math.ceil(Buffer.byteLength(JSON.stringify(context), 'utf8') / 4);
}

function initialUser(task: Task, candidates: Candidate[]): string {
  const roots = new Map(task.inputs.roots.map(root => [root.id, root.path]));
  const indexes = candidates.map(candidate => {
    const root = roots.get(candidate.rootId);
    if (!root) fail(`Unknown input root: ${candidate.rootId}`);
    const ranges = [...new Set(candidate.matches.map(match => `${match.startLine}-${match.endLine}`))];
    return `${resolve(root, candidate.file)}:${ranges.join(', ')}`;
  });
  return `Candidate files and line ranges:\n${indexes.join('\n')}`;
}

export async function runAgent(
  task: Task,
  candidates: Candidate[],
  options: RunAgentOptions = {},
): Promise<{ items: Json[]; snapshots: Snapshot[] }> {
  const prompt = task.agent.prompt;
  const client = options.client ?? await createAgentClient(task);
  const fileTools = new FileTools(task.inputs.roots, task.inputs.exclude);
  const submitSchema = createSubmitSchema(task.schema);
  const validators = createValidators(submitSchema);
  const context: Context = {
    systemPrompt: systemPrompt(prompt),
    tools: agentTools(submitSchema, task),
    messages: [{ role: 'user', content: initialUser(task, candidates), timestamp: Date.now() }],
  };
  const linked = linkedSignal(options.signal);
  let toolCalls = 0;
  try {
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      const release = options.limiter === undefined ? undefined : await options.limiter.acquire(requestTokens(context, task.agent.model.maxTokens ?? REQUEST_TOKENS), linked.signal);
      let reply: AssistantMessage;
      try {
        reply = await completeWithSignal(client, context, linked.signal, task.agent.model.maxTokens ?? REQUEST_TOKENS);
      } catch (error) {
        release?.(0);
        throw error;
      }
      release?.(reply.usage.totalTokens);
      if (reply.stopReason === 'error' || reply.stopReason === 'aborted') fail(reply.errorMessage ?? `model stopped: ${reply.stopReason}`);
      context.messages.push(reply);
      const calls = reply.content.filter((part): part is ToolCall => part.type === 'toolCall');
      toolCalls += calls.length;
      if (toolCalls > MAX_TOOL_CALLS) fail('tool call limit exceeded');
      if (calls.length === 0) fail('model response did not call submit');
      for (const call of calls) {
        const validate = validators.get(call.name);
        if (validate === undefined) {
          context.messages.push(errorResult(call, new Error(`unknown tool: ${call.name}`)));
          continue;
        }
        if (call.argumentsError !== undefined || !validate(call.arguments)) {
          context.messages.push(errorResult(call, new Error(call.argumentsError ?? validationMessage(validate))));
          continue;
        }
        if (call.name === 'submit') {
          const items = (call.arguments as JsonObject).items as Json[];
          try {
            await fileTools.verifySnapshots();
            return { items, snapshots: [...fileTools.snapshots] };
          } catch (error) {
            context.messages.push(errorResult(call, error));
            continue;
          }
        }
        try {
          const value = await fileTools.execute(call.name, call.arguments, linked.signal);
          context.messages.push(toolResult(call, value, false));
        } catch (error) {
          context.messages.push(errorResult(call, error));
        }
      }
    }
    fail('agent turn limit exceeded');
  } finally {
    linked.dispose();
  }
}
