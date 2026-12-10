import type { Model, SimpleStreamOptions } from '@earendil-works/pi-ai';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Schema = Record<string, unknown>;
export interface Root { id: string; path: string }
export interface RecallRule { id: string; language: string; rule?: Schema; ruleFile?: string; include?: string[]; exclude?: string[] }
export interface AstGrepSource { id: string; type: 'ast-grep'; rules: RecallRule[] }
export type ModelSource = Pick<Model<string>, 'api' | 'baseUrl' | 'id'> & Partial<Omit<Model<string>, 'api' | 'baseUrl' | 'id' | 'provider' | 'cost'>> & { apiKey: string };
export type ModelRequest = Pick<SimpleStreamOptions, 'reasoning' | 'temperature' | 'cacheRetention' | 'samplingParams'>;
export interface Task {
  version: 1; id: string;
  inputs: { paths: string[]; roots: Root[]; include: string[]; exclude: string[] };
  recall: { mode?: 'all'; rules: RecallRule[]; sources?: AstGrepSource[] };
  agent: { model: ModelSource; request?: ModelRequest; prompt: string; shardSize: number };
  schema: Schema;
  scheduler: { concurrency: number; requestsPerMinute: number; tokensPerMinute: number; maxAttempts: number; retryDelayMs: number };
  postprocess: Json;
  /** Internal checkpoint location; not accepted in task configuration. */
  stateDirectory: string;
}
export interface Candidate { id: string; rootId: string; file: string; sourceHash: string; matches: { ruleId: string; startLine: number; endLine: number }[] }
export interface Snapshot { rootId: string; file: string; hash: string; kind?: 'file' | 'directory'; recursive?: boolean }
export interface BatchResult { id: string; status: 'submitted' | 'failed'; attempts: number; items?: Json[]; error?: string; snapshots: Snapshot[] }
export interface ToolRequest { name: string; arguments: Record<string, unknown> }
